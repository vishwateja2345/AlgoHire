import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestDb } from '@ph/kernel';
import { assignmentsDigest } from '../../services/allocation/store';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, expectInvariants, newExamId, outboxCount, outboxEvents, putApplicants, putCentres, runCancel, runFull, runTopup, seatMap, testDb, withdraw } from './allocation-world';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});

/** 4 districts x 2 centres, 3 shifts, 20 seats per shift => 480 seats; applicants fill ~90% */
async function seededExam(n = 430, o: { groundRate?: number; scribeRate?: number; skew?: number } = { groundRate: 0.03, scribeRate: 0.02, skew: 1 }) {
  const examId = newExamId();
  await createExam(db.pool, examId);
  await putCentres(db.pool, examId, centres(8, 4, 20, 2, 1));
  await putApplicants(db.pool, examId, applicants(n, 4, mulberry32(11), o));
  return examId;
}

describe('FULL allocation on the database', () => {
  it('seats everybody, keeps every invariant, publishes batched events and a run record with digests', async () => {
    const examId = await seededExam();
    const run = await runFull(db.pool, examId);
    expect(run).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED', kind: 'FULL' });
    expect(run.inputDigest).toHaveLength(64);
    expect(run.stats).toMatchObject({ applicants: 430, assigned: 430, unallocated: 0, capacity: 480 });
    await expectInvariants(db.pool, examId);

    // the stored digest is the digest of what is in the table (kernel-compatible, computed inside Postgres)
    const d = await assignmentsDigest(db.pool, examId);
    expect(d).toEqual({ count: 430, digest: run.outputDigest });

    const batches = await outboxEvents(db.pool, examId, 'seat.assigned');
    expect(batches.length).toBe(1); // 430 <= 500 per event
    const items = batches.flatMap((b) => b.payload.items);
    expect(items).toHaveLength(430);
    expect(new Set(items.map((i: any) => i.candidateId)).size).toBe(430);
    expect(items.every((i: any) => i.previous === null && i.assignmentVersion === 1)).toBe(true);
    expect(batches[0]!.payload).toMatchObject({ runId: run.runId, kind: 'FULL' });
    expect(await outboxCount(db.pool, examId, 'allocation.run_completed')).toBe(1);
    expect(await outboxCount(db.pool, examId, 'ops.alert')).toBe(0);
  });

  it('re-running on unchanged data is a no-op: UNCHANGED, same digests, no assignment writes, no new events', async () => {
    const examId = await seededExam();
    const first = await runFull(db.pool, examId);
    const before = await seatMap(db.pool, examId);
    const eventsBefore = await outboxCount(db.pool, examId);
    const second = await runFull(db.pool, examId);
    expect(second).toMatchObject({ state: 'COMPLETED', outcome: 'UNCHANGED', inputDigest: first.inputDigest, outputDigest: first.outputDigest });
    expect(await seatMap(db.pool, examId)).toEqual(before);
    // nothing was emitted for the run itself (the job row of the second createRun is the only new outbox row)
    const jobs = await db.pool.query(`select count(*)::int n from outbox where body->>'examId' = $1 and exchange = 'ph.jobs'`, [examId]);
    expect((await outboxCount(db.pool, examId)) - jobs.rows[0].n).toBe(eventsBefore - 1); // eventsBefore included the first run's job row
  });

  it('a different seed over the same data gives a different input digest and a valid (but different) layout: refused without replace', async () => {
    const examId = await seededExam();
    const a = await runFull(db.pool, examId, { seed: 'one' });
    const b = await runFull(db.pool, examId, { seed: 'two' });
    expect(b).toMatchObject({ state: 'FAILED', outcome: 'REJECTED' });
    expect(b.error).toMatchObject({ status: 409, code: 'ALLOCATION_WOULD_CHANGE' });
    expect(b.inputDigest).toBeNull();
    expect((await assignmentsDigest(db.pool, examId)).digest).toBe(a.outputDigest); // nothing was touched
    await expectInvariants(db.pool, examId);
  });

  it('with replace only the seats that differ are rewritten: moved candidates get version+1 and a previous seat', async () => {
    const examId = await seededExam();
    await runFull(db.pool, examId, { seed: 'one' });
    const before = await seatMap(db.pool, examId);
    const evBefore = (await outboxEvents(db.pool, examId, 'seat.assigned')).length;
    const r = await runFull(db.pool, examId, { seed: 'two', replace: true });
    expect(r).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    const after = await seatMap(db.pool, examId);
    const moved = [...after.keys()].filter((k) => after.get(k)!.split('/v')[0] !== before.get(k)!.split('/v')[0]);
    expect(moved.length).toBeGreaterThan(0);
    for (const k of after.keys()) {
      if (moved.includes(k)) expect(after.get(k)!.endsWith('/v2')).toBe(true);
      else expect(after.get(k)).toBe(before.get(k)); // untouched rows keep their version
    }
    const ev = (await outboxEvents(db.pool, examId, 'seat.assigned')).slice(evBefore).flatMap((b) => b.payload.items);
    expect(ev.map((i: any) => i.candidateId).sort()).toEqual([...moved].sort());
    expect(ev.every((i: any) => i.previous && i.assignmentVersion === 2)).toBe(true);
    await expectInvariants(db.pool, examId);
  });
});

describe('TOPUP, withdrawals and late data', () => {
  it('topup seats only the newcomers and never moves anybody', async () => {
    const examId = await seededExam(300);
    await runFull(db.pool, examId);
    const before = await seatMap(db.pool, examId);
    await putApplicants(db.pool, examId, applicants(60, 4, mulberry32(5), { offset: 1000 }));
    // a plain FULL would reshuffle, so it is refused; TOPUP is the right tool
    expect((await runFull(db.pool, examId)).outcome).toBe('REJECTED');
    const top = await runTopup(db.pool, examId);
    expect(top).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    const after = await seatMap(db.pool, examId);
    expect(after.size).toBe(360);
    for (const [k, v] of before) expect(after.get(k)).toBe(v);
    const items = (await outboxEvents(db.pool, examId, 'seat.assigned')).filter((b) => b.payload.kind === 'TOPUP').flatMap((b) => b.payload.items);
    expect(items).toHaveLength(60);
    await expectInvariants(db.pool, examId);
    // nothing left: a second topup is a no-op
    expect((await runTopup(db.pool, examId)).outcome).toBe('UNCHANGED');
  });

  it('capacity shortage: the surplus is reported (unallocated rows + critical alert), seats never run over; capacity added later is used by a topup', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, centres(2, 2, 10, 1, 1)); // 2 centres x 3 shifts x 10 = 60 seats
    await putApplicants(db.pool, examId, applicants(80, 2, mulberry32(3)));
    const run = await runFull(db.pool, examId);
    expect(run.stats).toMatchObject({ assigned: 60, unallocated: 20 });
    const unalloc = await db.pool.query(`select count(*)::int n from unallocated where exam_id = $1 and reason = 'CAPACITY'`, [examId]);
    expect(unalloc.rows[0].n).toBe(20);
    const alerts = await outboxEvents(db.pool, examId, 'ops.alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.payload).toMatchObject({ kind: 'CAPACITY_SHORTFALL', severity: 'critical', service: 'allocation' });
    await expectInvariants(db.pool, examId);

    await putCentres(db.pool, examId, [...centres(2, 2, 10, 1, 1), ...centres(1, 2, 8, 1, 1).map((c) => ({ ...c, centreId: 'C-003', district: 'D01' }))]);
    const top = await runTopup(db.pool, examId);
    expect(top.stats).toMatchObject({ assigned: 20, unallocated: 0 }); // 3 shifts x 8 = 24 new seats
    expect((await db.pool.query(`select count(*)::int n from unallocated where exam_id = $1`, [examId])).rows[0].n).toBe(0);
    await expectInvariants(db.pool, examId);
  });

  it('withdrawal frees the seat (seat.released with the version), replays do nothing, and a late "completed" cannot revive the candidate', async () => {
    const examId = await seededExam(200);
    await runFull(db.pool, examId);
    const seats = await seatMap(db.pool, examId);
    const [victim] = [...seats.keys()];
    const roll = 'SG26' + victim!.slice(-6);
    expect(await withdraw(db.pool, examId, victim!, roll)).toEqual({ released: true });
    expect(await withdraw(db.pool, examId, victim!, roll)).toEqual({ released: false }); // replay
    const released = (await outboxEvents(db.pool, examId, 'seat.released')).flatMap((b) => b.payload.items);
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ candidateId: victim, reason: 'WITHDRAWN', assignmentVersion: 1 });
    expect((await seatMap(db.pool, examId)).has(victim!)).toBe(false);
    await expectInvariants(db.pool, examId);

    // the "completed" event of the same candidate shows up late (reordering): the tombstone wins
    await putApplicants(db.pool, examId, [{ candidateId: victim!, rollNo: roll, submittedAt: '2027-01-01T00:00:00Z', prefs: ['D01'] }]);
    const st = await db.pool.query(`select status from applicants where exam_id = $1 and candidate_id = $2`, [examId, victim]);
    expect(st.rows[0].status).toBe('WITHDRAWN');
    // ... and a withdrawal that arrives BEFORE the candidate's completed event leaves a tombstone as well
    await withdraw(db.pool, examId, 'cand-early', 'SG26999999');
    await putApplicants(db.pool, examId, [{ candidateId: 'cand-early', rollNo: 'SG26999999', submittedAt: '2026-11-01T00:00:00Z', prefs: ['D01'] }]);
    expect((await db.pool.query(`select status from applicants where exam_id = $1 and candidate_id = 'cand-early'`, [examId])).rows[0].status).toBe('WITHDRAWN');
    expect((await runTopup(db.pool, examId)).outcome).toBe('UNCHANGED'); // nobody to seat
    await expectInvariants(db.pool, examId);
  });

  it('duplicate and stale application.completed events are ignored; a strictly newer one updates the applicant', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    const a = { candidateId: 'c1', rollNo: 'SG26000001', submittedAt: '2026-11-01T10:00:00.000Z', prefs: ['D01', 'D02'] };
    await putApplicants(db.pool, examId, [a, a, { ...a, prefs: ['D09'], submittedAt: '2026-11-01T09:00:00.000Z' }]); // dup in batch + older version
    await putApplicants(db.pool, examId, [a]);
    let row = (await db.pool.query(`select district_prefs, submitted_at from applicants where exam_id = $1`, [examId])).rows;
    expect(row).toHaveLength(1);
    expect(row[0].district_prefs).toEqual(['D01', 'D02']);
    await putApplicants(db.pool, examId, [{ ...a, prefs: ['D03'], submittedAt: '2026-11-01T11:00:00.000Z', ground: true }]);
    row = (await db.pool.query(`select district_prefs, needs_ground from applicants where exam_id = $1`, [examId])).rows;
    expect(row[0]).toMatchObject({ district_prefs: ['D03'], needs_ground: true });
  });
});

describe('centre cancellation', () => {
  it('moves exactly the candidates of the cancelled centre; everybody else keeps a byte-identical seat; events carry previous seat + bumped version', async () => {
    const examId = await seededExam(400);
    await runFull(db.pool, examId);
    const before = await seatMap(db.pool, examId);
    const victim = 'C-003';
    const atVictim = [...(await db.pool.query(`select candidate_id from assignments where exam_id = $1 and centre_id = $2`, [examId, victim])).rows.map((r) => r.candidate_id as string)];
    expect(atVictim.length).toBeGreaterThan(30);
    const untouchedBefore = await assignmentsDigest(db.pool, examId, { excludeCentreId: victim });
    const evBefore = (await outboxEvents(db.pool, examId, 'seat.assigned')).length;

    const op = await runCancel(db.pool, examId, victim);
    expect(op).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED', kind: 'CANCEL_MOVE', centreId: victim });
    expect(op.stats).toMatchObject({ affected: atVictim.length, moved: atVictim.length, unplaced: 0 });

    const after = await seatMap(db.pool, examId);
    expect(after.size).toBe(before.size);
    for (const [k, v] of before) {
      if (atVictim.includes(k)) {
        expect(after.get(k)).not.toBe(v);
        expect(after.get(k)!.startsWith(victim)).toBe(false);
        expect(after.get(k)!.endsWith('/v2')).toBe(true);
      } else expect(after.get(k)).toBe(v); // identical seat AND version
    }
    // proof via the digest endpoint's filters: the digest excluding the centre before == the digest excluding the operation's rows after
    expect(await assignmentsDigest(db.pool, examId, { excludeRunId: op.runId })).toEqual(untouchedBefore);
    expect((await db.pool.query(`select count(*)::int n from assignments where exam_id = $1 and centre_id = $2`, [examId, victim])).rows[0].n).toBe(0);

    const moved = (await outboxEvents(db.pool, examId, 'seat.assigned')).slice(evBefore).flatMap((b) => b.payload.items);
    expect(moved.map((i: any) => i.candidateId).sort()).toEqual([...atVictim].sort());
    expect(moved.every((i: any) => i.previous?.centreId === victim && i.assignmentVersion === 2)).toBe(true);
    expect((await outboxEvents(db.pool, examId, 'centre.cancelled'))[0]!.payload).toMatchObject({ centreId: victim, operationId: op.runId, affected: atVictim.length });
    const up = (await outboxEvents(db.pool, examId, 'centre.upserted')).flatMap((b) => b.payload.items).filter((i: any) => i.status === 'CANCELLED');
    expect(up).toHaveLength(1);
    await expectInvariants(db.pool, examId);

    // cancelling again returns the same operation and changes nothing
    const again = await runCancel(db.pool, examId, victim);
    expect(again.runId).toBe(op.runId);
    expect(await seatMap(db.pool, examId)).toEqual(after);
  });

  it('a cancelled centre can never be refilled: FULL replace and TOPUP leave it empty, capacity changes are refused', async () => {
    const examId = await seededExam(300);
    await runFull(db.pool, examId);
    await runCancel(db.pool, examId, 'C-001');
    await putApplicants(db.pool, examId, applicants(30, 4, mulberry32(9), { offset: 5000 }));
    await runTopup(db.pool, examId);
    await runFull(db.pool, examId, { replace: true });
    expect((await db.pool.query(`select count(*)::int n from assignments where exam_id = $1 and centre_id = 'C-001'`, [examId])).rows[0].n).toBe(0);
    await expect(putCentres(db.pool, examId, centres(1, 4, 99))).rejects.toMatchObject({ status: 409, code: 'CENTRE_CANCELLED' });
    await expectInvariants(db.pool, examId);
  });

  it('candidates who cannot be placed are released and reported when the rest of the board is full', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId, [1]);
    await putCentres(db.pool, examId, centres(2, 1, 10, 1, 1)); // 20 seats in one shift
    await putApplicants(db.pool, examId, applicants(20, 1, mulberry32(2)));
    await runFull(db.pool, examId);
    const op = await runCancel(db.pool, examId, 'C-002');
    expect(op.stats).toMatchObject({ affected: 10, moved: 0, unplaced: 10 });
    const released = (await outboxEvents(db.pool, examId, 'seat.released')).flatMap((b) => b.payload.items);
    expect(released).toHaveLength(10);
    expect(released.every((r: any) => r.reason === 'CENTRE_CANCELLED' && r.assignmentVersion === 1)).toBe(true);
    expect((await outboxEvents(db.pool, examId, 'ops.alert')).map((a) => a.payload.kind)).toContain('CAPACITY_SHORTFALL');
    expect((await db.pool.query(`select count(*)::int n from unallocated where exam_id = $1`, [examId])).rows[0].n).toBe(10);
    await expectInvariants(db.pool, examId);
  });
});

describe('accessibility under failure', () => {
  it('a cancellation that leaves a ground-floor need without any usable seat unseats the candidate loudly; adding ground seats and a TOPUP fixes it', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId, [1]);
    const c = centres(2, 1, 10, 0, 0);
    await putCentres(db.pool, examId, [{ ...c[0]!, groundSeats: 3, scribeSlots: 1 }, c[1]!]); // only C-001 has ground seats
    const people = applicants(6, 1, mulberry32(1)).map((p, i) => ({ ...p, prefs: ['D01'], ground: i < 3 }));
    await putApplicants(db.pool, examId, people);
    await runFull(db.pool, examId);
    const needy = people.filter((p) => p.ground).map((p) => p.candidateId);
    const seats = await db.pool.query(`select candidate_id, centre_id, ground from assignments where exam_id = $1`, [examId]);
    for (const r of seats.rows.filter((x) => needy.includes(x.candidate_id))) expect(r).toMatchObject({ centre_id: 'C-001', ground: true });

    const op = await runCancel(db.pool, examId, 'C-001');
    expect(op.stats).toMatchObject({ affected: expect.any(Number), unplaced: 3, unplacedReasons: { NO_ACCESSIBLE_SEAT: 3 } });
    const un = await db.pool.query(`select candidate_id, reason from unallocated where exam_id = $1 order by candidate_id`, [examId]);
    expect(un.rows.map((r) => r.candidate_id)).toEqual([...needy].sort());
    expect(un.rows.every((r) => r.reason === 'NO_ACCESSIBLE_SEAT')).toBe(true);
    const alerts = (await outboxEvents(db.pool, examId, 'ops.alert')).map((a) => a.payload);
    expect(alerts.map((a) => a.kind)).toEqual(['ACCESSIBILITY_SHORTFALL']);
    expect(alerts[0]).toMatchObject({ severity: 'critical', service: 'allocation' });
    const released = (await outboxEvents(db.pool, examId, 'seat.released')).flatMap((b) => b.payload.items);
    expect(released.map((r: any) => r.candidateId).sort()).toEqual([...needy].sort()); // their old cards must die
    await expectInvariants(db.pool, examId); // nobody holds a seat that fails their need

    // the controller adds a centre with ground seats; a TOPUP seats exactly those candidates there
    await putCentres(db.pool, examId, [{ ...centres(1, 1, 10, 3, 0)[0]!, centreId: 'C-003', district: 'D01' }]);
    const top = await runTopup(db.pool, examId);
    expect(top.stats).toMatchObject({ assigned: 3, unallocated: 0 });
    const after = await db.pool.query(`select candidate_id, centre_id, ground, assignment_version from assignments where exam_id = $1 and candidate_id = any($2)`, [examId, needy]);
    expect(after.rows.every((r) => r.centre_id === 'C-003' && r.ground)).toBe(true);
    expect(after.rows.every((r) => r.assignment_version === 2)).toBe(true); // seat v1 was released by the cancellation; the new seat is strictly newer
    expect((await db.pool.query(`select count(*)::int n from unallocated where exam_id = $1`, [examId])).rows[0].n).toBe(0);
    await expectInvariants(db.pool, examId);
  });
});

describe('input normalisation', () => {
  it('district names are mapped to codes, unparseable submission times fall back to the event time, replays stay harmless', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId, [1]);
    await putCentres(db.pool, examId, [{ ...centres(1, 1, 5)[0]!, district: 'Tirupati' }, { ...centres(2, 2, 5)[1]!, district: 'd02' }]);
    expect((await db.pool.query(`select district from centres where exam_id = $1 order by centre_id`, [examId])).rows.map((r) => r.district)).toEqual(['D01', 'D02']);
    await putApplicants(db.pool, examId, [{ candidateId: 'x1', rollNo: 'SG26000001', submittedAt: 'garbage', prefs: ['Chittoor', 'tirupati', ' D03 '] }]);
    const row = (await db.pool.query(`select district_prefs, submitted_at from applicants where exam_id = $1`, [examId])).rows[0];
    expect(row.district_prefs).toEqual(['D02', 'D01', 'D03']);
    expect(Number.isNaN((row.submitted_at as Date).getTime())).toBe(false);
    const run = await runFull(db.pool, examId);
    expect(run.stats).toMatchObject({ assigned: 1, unallocated: 0 });
    expect((await db.pool.query(`select centre_id from assignments where exam_id = $1`, [examId])).rows[0].centre_id).toBe('C-002'); // 1st preference was Chittoor = D02
  });
});

describe('centres upsert rules', () => {
  it('capacity may grow but never drop below what is assigned (409); identical requests emit nothing', async () => {
    const examId = await seededExam(430);
    await runFull(db.pool, examId);
    const ev = await outboxCount(db.pool, examId, 'centre.upserted');
    await putCentres(db.pool, examId, centres(8, 4, 20, 2, 1)); // identical: no events
    expect(await outboxCount(db.pool, examId, 'centre.upserted')).toBe(ev);
    await expect(putCentres(db.pool, examId, [{ ...centres(1, 4, 20, 2, 1)[0]!, seatsPerShift: 10 }])).rejects.toMatchObject({ status: 409, code: 'CAPACITY_BELOW_ASSIGNED' });
    await expect(putCentres(db.pool, examId, [{ ...centres(1, 4, 20, 2, 1)[0]!, district: 'D04' }])).rejects.toMatchObject({ status: 409, code: 'DISTRICT_CHANGE_WITH_SEATED_CANDIDATES' });
    await putCentres(db.pool, examId, [{ ...centres(1, 4, 20, 2, 1)[0]!, seatsPerShift: 30, name: 'Renamed' }]);
    expect((await db.pool.query(`select capacity from slots where exam_id = $1 and centre_id = 'C-001' order by shift`, [examId])).rows.map((r) => r.capacity)).toEqual([30, 30, 30]);
    expect(await outboxCount(db.pool, examId, 'centre.upserted')).toBe(ev + 1);
    await expectInvariants(db.pool, examId);
  });
});
