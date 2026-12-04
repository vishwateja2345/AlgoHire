import { allocate, allocInputDigest, allocOutputDigest, reallocate } from '@ph/domain';
import type { AllocApplicant, AllocAssignment, AllocUnallocated } from '@ph/domain';
import type { PayloadInput } from '@ph/contracts';
import { emit } from '@ph/kernel';
import { OpRejected, fault } from './common';
import type { OpDeps, Tx } from './common';
import { emitAlert, emitCentresUpserted, emitRunCompleted, emitSeatAssigned, emitSeatReleased } from './emitters';
import type { RunRecord } from './runs';
import { saveSnapshot } from './snapshot';
import { dbNow, deleteAssignments, insertAssignments, loadApplicants, loadAssignments, loadSlots, syncUnallocated } from './store';
import type { NewSeat } from './store';

/**
 * The three allocation operations. Each runs inside ONE transaction that the caller opened and that already
 * holds the exam lock (see lockExam): reads, the pure computation, bulk writes, outbox events and the run
 * record all commit together or not at all. A SIGKILL anywhere rolls everything back; the redelivered job
 * recomputes from the same data and, the algorithm being deterministic, produces the same result.
 */

export interface OpOutcome {
  outcome: 'APPLIED' | 'UNCHANGED';
  inputDigest: string;
  outputDigest: string;
  stats: Record<string, unknown>;
}

type AssignedItem = PayloadInput<'seat.assigned'>['items'][number];
type Previous = { centreId: string; shift: number; seatNo: number } | null;

const nowMs = (deps: OpDeps): number => (deps.now ?? Date.now)();

const toNewSeat = (a: AllocAssignment, version: number): NewSeat => ({
  candidateId: a.candidateId,
  centreId: a.centreId,
  shift: a.shift,
  seatNo: a.seatNo,
  ground: a.ground,
  scribe: a.scribe,
  needsGround: a.needsGround,
  fallback: a.fallback,
  version,
});

const assignedItem = (a: AllocAssignment, version: number, previous: Previous): AssignedItem => ({
  candidateId: a.candidateId,
  rollNo: a.rollNo,
  centreId: a.centreId,
  shift: a.shift,
  seatNo: a.seatNo,
  ground: a.ground,
  scribe: a.scribe,
  assignmentVersion: version,
  fallback: a.fallback,
  previous,
});

const count = <T>(xs: readonly T[], f: (x: T) => string): Record<string, number> => {
  const o: Record<string, number> = {};
  for (const x of xs) o[f(x)] = (o[f(x)] ?? 0) + 1;
  return o;
};

/** Capacity shortfall and unmet accessibility needs are loud: critical ops alerts, once per operation. */
async function alertUnallocated(tx: Tx, run: RunRecord, unallocated: readonly AllocUnallocated[], context: Record<string, unknown>): Promise<void> {
  const noSeat = unallocated.filter((u) => u.reason === 'CAPACITY');
  const noAccess = unallocated.filter((u) => u.reason === 'NO_ACCESSIBLE_SEAT');
  if (noSeat.length > 0) {
    await emitAlert(tx, run.examId, {
      kind: 'CAPACITY_SHORTFALL',
      severity: 'critical',
      message: `${noSeat.length} applicant(s) have no seat: every usable seat is taken`,
      ref: { runId: run.runId, kind: run.kind, count: noSeat.length, sample: noSeat.slice(0, 10).map((u) => u.rollNo), ...context },
    });
  }
  if (noAccess.length > 0) {
    await emitAlert(tx, run.examId, {
      kind: 'ACCESSIBILITY_SHORTFALL',
      severity: 'critical',
      message: `${noAccess.length} applicant(s) need a ground-floor seat or a scribe that no slot can provide; they were left unseated instead of being given an unusable seat`,
      ref: { runId: run.runId, kind: run.kind, count: noAccess.length, sample: noAccess.slice(0, 10).map((u) => u.rollNo), ...context },
    });
  }
}

const unallocatedMap = (u: readonly AllocUnallocated[]): Map<string, string> => new Map(u.map((x) => [x.candidateId, x.reason]));

async function rollNos(tx: Tx, examId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const { rows } = await tx.query(`select candidate_id, roll_no from applicants where exam_id = $1 and candidate_id = any($2::text[])`, [examId, ids]);
  for (const r of rows) out.set(r.candidate_id, r.roll_no);
  return out;
}

/* ------------------------------------------------------------------------------------------ FULL */

/**
 * FULL: allocate every ACTIVE applicant from scratch.
 *  - nothing seated yet: write the result;
 *  - seats exist and the recomputed output equals them: UNCHANGED, no assignment writes and no events;
 *  - seats exist and the result differs: refuse (409) unless `replace`; with `replace` only the seats that
 *    actually differ are rewritten (moved candidates get assignmentVersion + 1 and a `previous` seat).
 */
export async function runFull(tx: Tx, deps: OpDeps, run: RunRecord): Promise<OpOutcome> {
  const { examId } = run;
  const t0 = nowMs(deps);
  const readAt = await dbNow(tx);
  const slots = await loadSlots(tx, examId);
  const applicants = await loadApplicants(tx, examId, 'active');
  const existing = await loadAssignments(tx, examId);
  const t1 = nowMs(deps);

  const input = { applicants, slots, seed: run.seed };
  const result = allocate(input);
  const inputDigest = allocInputDigest(input);
  const outputDigest = allocOutputDigest(result.assignments);
  const t2 = nowMs(deps);

  const target = new Set<string>();
  const inserts: AllocAssignment[] = [];
  const moves: Array<{ a: AllocAssignment; prev: { centreId: string; shift: number; seatNo: number; version: number } }> = [];
  let same = 0;
  for (const a of result.assignments) {
    target.add(a.candidateId);
    const e = existing.get(a.candidateId);
    if (!e) inserts.push(a);
    else if (e.centreId === a.centreId && e.shift === a.shift && e.seatNo === a.seatNo) same++;
    else moves.push({ a, prev: e });
  }
  const releases = [...existing.values()].filter((e) => !target.has(e.candidateId));
  const changes = inserts.length + moves.length + releases.length;
  const capacity = slots.reduce((n, s) => n + s.capacity, 0);
  const base = {
    ...result.stats,
    readAt,
    capacity,
    demand: applicants.length,
    written: { inserted: inserts.length, moved: moves.length, released: releases.length, unchanged: same },
    unallocatedSample: result.unallocated.slice(0, 20),
  };

  const desiredUnallocated = unallocatedMap(result.unallocated);
  if (changes === 0) {
    await syncUnallocated(tx, examId, run.runId, desiredUnallocated, true);
    return { outcome: 'UNCHANGED', inputDigest, outputDigest, stats: { ...base, timings: { loadMs: t1 - t0, computeMs: t2 - t1, writeMs: 0, totalMs: nowMs(deps) - t0 } } };
  }
  if (existing.size > 0 && !run.replace) {
    throw new OpRejected(409, 'ALLOCATION_WOULD_CHANGE', `seats already exist and a fresh allocation would change ${moves.length + releases.length} of them and add ${inserts.length}; ` + `pass replace:true to apply it, or run TOPUP to seat only the new applicants without moving anyone`, {
      wouldInsert: inserts.length,
      wouldMove: moves.length,
      wouldRelease: releases.length,
      unchanged: same,
      inputDigest,
      outputDigest,
    });
  }

  // apply: delete what moves or disappears first, so permutations of seats never meet the unique constraint
  const gone = await deleteAssignments(tx, examId, [...moves.map((m) => m.a.candidateId), ...releases.map((r) => r.candidateId)]);
  const w1 = nowMs(deps);
  const seatVersion = new Map(applicants.map((a) => [a.candidateId, a.seatVersion]));
  const versions = await insertAssignments(tx, examId, run.runId, [...inserts.map((a) => toNewSeat(a, (seatVersion.get(a.candidateId) ?? 0) + 1)), ...moves.map((m) => toNewSeat(m.a, m.prev.version + 1))]);
  const w2 = nowMs(deps);
  const unalloc = await syncUnallocated(tx, examId, run.runId, desiredUnallocated, true);
  await tx.query(`update exams set seed = $2 where exam_id = $1`, [examId, run.seed]);
  const w3 = nowMs(deps);
  await saveSnapshot(tx, run, input);
  const t3 = nowMs(deps);
  const write = { deleteMs: w1 - t2, insertMs: w2 - w1, unallocatedMs: w3 - w2, snapshotMs: t3 - w3 };

  const items: AssignedItem[] = [
    ...inserts.map((a) => assignedItem(a, versions.get(a.candidateId)!, null)),
    ...moves.map((m) => assignedItem(m.a, versions.get(m.a.candidateId)!, { centreId: m.prev.centreId, shift: m.prev.shift, seatNo: m.prev.seatNo })),
  ];
  const rolls = await rollNos(tx, examId, releases.map((r) => r.candidateId));
  await emitSeatReleased(
    tx,
    examId,
    run.runId,
    releases.map((r) => ({ candidateId: r.candidateId, rollNo: rolls.get(r.candidateId) ?? '', centreId: r.centreId, shift: r.shift, seatNo: r.seatNo, reason: 'REALLOCATION_NO_SEAT', assignmentVersion: gone.get(r.candidateId)?.version ?? r.version })),
  );
  const batches = await emitSeatAssigned(tx, examId, run.runId, 'FULL', items);
  await fault('events-emitted', batches);
  await alertUnallocated(tx, run, result.unallocated, { capacity, demand: applicants.length });
  const durationMs = nowMs(deps) - t0;
  await emitRunCompleted(tx, examId, {
    runId: run.runId,
    kind: 'FULL',
    seed: run.seed,
    inputDigest,
    outputDigest,
    assigned: result.stats.assigned,
    unallocated: result.stats.unallocated,
    fallbackCount: result.stats.fallback,
    moved: moves.length,
    durationMs,
  });
  return {
    outcome: 'APPLIED',
    inputDigest,
    outputDigest,
    stats: { ...base, newlyUnallocated: unalloc.added, events: { seatAssignedBatches: batches }, timings: { loadMs: t1 - t0, computeMs: t2 - t1, writeMs: t3 - t2, ...write, eventsMs: nowMs(deps) - t3, totalMs: durationMs } },
  };
}

/* ------------------------------------------------------------------------------------------ TOPUP */

/** TOPUP: seats only the applicants without a seat, into whatever capacity is left. Nobody is ever moved. */
export async function runTopup(tx: Tx, deps: OpDeps, run: RunRecord): Promise<OpOutcome> {
  const { examId } = run;
  const t0 = nowMs(deps);
  const readAt = await dbNow(tx);
  const unseated = await loadApplicants(tx, examId, 'unseated');
  const slots = await loadSlots(tx, examId, { usage: true });
  const input = { applicants: unseated, slots, seed: run.seed };
  const inputDigest = allocInputDigest(input);
  const result = reallocate(unseated, slots, { seed: run.seed });
  const outputDigest = allocOutputDigest(result.assignments);
  const t1 = nowMs(deps);
  const free = slots.reduce((n, s) => n + s.capacity - (s.usedSeats?.length ?? 0), 0);
  const base = { ...result.stats, readAt, freeSeatsBefore: free, unallocatedSample: result.unallocated.slice(0, 20) };

  const seatVersion = new Map(unseated.map((a) => [a.candidateId, a.seatVersion]));
  const versions = await insertAssignments(tx, examId, run.runId, result.assignments.map((a) => toNewSeat(a, (seatVersion.get(a.candidateId) ?? 0) + 1)));
  const unalloc = await syncUnallocated(tx, examId, run.runId, unallocatedMap(result.unallocated), false);
  const t2 = nowMs(deps);
  const timings = (extra: Record<string, number> = {}) => ({ loadMs: t1 - t0, writeMs: t2 - t1, totalMs: nowMs(deps) - t0, ...extra });

  if (result.assignments.length === 0) {
    if (unalloc.added > 0) await alertUnallocated(tx, run, result.unallocated, { demand: unseated.length, freeSeats: free });
    return { outcome: 'UNCHANGED', inputDigest, outputDigest, stats: { ...base, newlyUnallocated: unalloc.added, timings: timings() } };
  }
  const batches = await emitSeatAssigned(tx, examId, run.runId, 'TOPUP', result.assignments.map((a) => assignedItem(a, versions.get(a.candidateId)!, null)));
  if (unalloc.added > 0) await alertUnallocated(tx, run, result.unallocated, { demand: unseated.length, freeSeats: free });
  const durationMs = nowMs(deps) - t0;
  await emitRunCompleted(tx, examId, {
    runId: run.runId,
    kind: 'TOPUP',
    seed: run.seed,
    inputDigest,
    outputDigest,
    assigned: result.stats.assigned,
    unallocated: result.stats.unallocated,
    fallbackCount: result.stats.fallback,
    moved: 0,
    durationMs,
  });
  return { outcome: 'APPLIED', inputDigest, outputDigest, stats: { ...base, newlyUnallocated: unalloc.added, events: { seatAssignedBatches: batches }, timings: timings({ eventsMs: nowMs(deps) - t2 }) } };
}

/* ------------------------------------------------------------------------------------------ CANCEL_MOVE */

/**
 * CANCEL_MOVE: a centre cancels. Its candidates - and only they - are moved: accessibility lane first, then in
 * application order; preferred destination: same shift in another centre of the same district, then the
 * district's other shifts, then the candidate's other preference districts, then the fallback district. Each
 * moved candidate gets assignmentVersion + 1 and a `previous` seat (admit cards are reissued downstream, the old
 * ones invalidated). The centre is marked CANCELLED, which by trigger drops its capacity to 0 forever.
 */
export async function runCancelMove(tx: Tx, deps: OpDeps, run: RunRecord): Promise<OpOutcome> {
  const { examId } = run;
  const centreId = run.centreId!;
  const t0 = nowMs(deps);
  const c = (await tx.query(`select centre_id, name, district, address, status from centres where exam_id = $1 and centre_id = $2 for update`, [examId, centreId])).rows[0];
  if (!c) throw new OpRejected(404, 'CENTRE_NOT_FOUND', `centre ${centreId} does not exist in exam ${examId}`);
  const seed = (await tx.query(`select seed from exams where exam_id = $1`, [examId])).rows[0]?.seed ?? run.seed;

  if (c.status === 'CANCELLED') {
    // cancelled before (this operation's earlier commit cannot be re-run, so this is a manual change): nothing to move
    const d = allocOutputDigest([]);
    return { outcome: 'UNCHANGED', inputDigest: d, outputDigest: d, stats: { affected: 0, moved: 0, unplaced: 0, note: 'centre was already cancelled' } };
  }

  const displacedRows = (
    await tx.query(
      `select a.candidate_id, ap.roll_no, ap.submitted_at, ap.district_prefs, ap.needs_ground, ap.needs_scribe, a.shift, a.seat_no, a.assignment_version
         from assignments a join applicants ap on ap.exam_id = a.exam_id and ap.candidate_id = a.candidate_id
        where a.exam_id = $1 and a.centre_id = $2`,
      [examId, centreId],
    )
  ).rows;
  const people: AllocApplicant[] = displacedRows.map((r) => ({
    candidateId: r.candidate_id,
    rollNo: r.roll_no,
    submittedAt: (r.submitted_at as Date).toISOString(),
    prefs: r.district_prefs,
    groundFloor: r.needs_ground,
    scribe: r.needs_scribe,
  }));
  const origins = new Map(displacedRows.map((r) => [r.candidate_id as string, { district: c.district as string, shift: r.shift as number }]));
  const previous = new Map<string, { centreId: string; shift: number; seatNo: number }>(displacedRows.map((r) => [r.candidate_id as string, { centreId, shift: r.shift, seatNo: r.seat_no }]));

  const slots = await loadSlots(tx, examId, { usage: true, excludeCentre: centreId });
  const inputDigest = allocInputDigest({ applicants: people, slots, seed });
  const result = reallocate(people, slots, { seed, origins });
  const outputDigest = allocOutputDigest(result.assignments);
  const t1 = nowMs(deps);

  // 1. take everybody out of the centre, 2. close it (trigger: capacity 0 for good), 3. seat them elsewhere
  const gone = await deleteAssignments(tx, examId, displacedRows.map((r) => r.candidate_id));
  await tx.query(
    `update centres set status = 'CANCELLED', cancel_reason = $3, cancel_operation_id = $4, cancelled_at = $5, updated_at = $5 where exam_id = $1 and centre_id = $2`,
    [examId, centreId, run.reason ?? '', run.runId, deps.clock.iso(examId)],
  );
  const oldVersion = new Map<string, number>(displacedRows.map((r) => [r.candidate_id as string, r.assignment_version as number]));
  const versions = await insertAssignments(tx, examId, run.runId, result.assignments.map((a) => toNewSeat(a, (oldVersion.get(a.candidateId) ?? 0) + 1)));
  const unalloc = await syncUnallocated(tx, examId, run.runId, unallocatedMap(result.unallocated), false);
  const t2 = nowMs(deps);

  await emit(tx, { type: 'centre.cancelled', examId, key: centreId, payload: { centreId, reason: run.reason ?? '', operationId: run.runId, affected: displacedRows.length } });
  await emitCentresUpserted(tx, examId, [{ centreId, name: c.name, district: c.district, address: c.address, seatsPerShift: 0, groundSeats: 0, scribeSlots: 0, status: 'CANCELLED' }]);
  const batches = await emitSeatAssigned(
    tx,
    examId,
    run.runId,
    'CANCEL_MOVE',
    result.assignments.map((a) => assignedItem(a, versions.get(a.candidateId)!, previous.get(a.candidateId)!)),
  );
  await emitSeatReleased(
    tx,
    examId,
    run.runId,
    result.unallocated.map((u) => {
      const p = previous.get(u.candidateId)!;
      return { candidateId: u.candidateId, rollNo: u.rollNo, centreId: p.centreId, shift: p.shift, seatNo: p.seatNo, reason: 'CENTRE_CANCELLED', assignmentVersion: gone.get(u.candidateId)?.version };
    }),
  );
  await alertUnallocated(tx, run, result.unallocated, { centreId, affected: displacedRows.length });
  const durationMs = nowMs(deps) - t0;
  await emitRunCompleted(tx, examId, {
    runId: run.runId,
    kind: 'CANCEL_MOVE',
    seed,
    inputDigest,
    outputDigest,
    assigned: result.stats.assigned,
    unallocated: result.stats.unallocated,
    fallbackCount: result.stats.fallback,
    moved: result.stats.assigned,
    durationMs,
  });
  const [sameShift, sameDistrict, otherPreference, fallbackRound] = result.stats.rounds;
  return {
    outcome: 'APPLIED',
    inputDigest,
    outputDigest,
    stats: {
      centreId,
      affected: displacedRows.length,
      moved: result.stats.assigned,
      unplaced: result.stats.unallocated,
      sameShift,
      sameDistrict,
      otherPreference,
      fallback: fallbackRound,
      lane: result.stats.lane,
      unplacedReasons: count(result.unallocated, (u) => u.reason),
      newlyUnallocated: unalloc.added,
      unallocatedSample: result.unallocated.slice(0, 20),
      events: { seatAssignedBatches: batches },
      timings: { loadMs: t1 - t0, writeMs: t2 - t1, eventsMs: nowMs(deps) - t2, totalMs: durationMs },
    },
  };
}

