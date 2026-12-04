/**
 * Scenario 2 - Allocation runs for every applicant.
 *
 * Purpose
 *   "No centre is overfilled, every accessibility need is met, and running it again gives an identical result."
 *   (Invariants 2 and 3.) The whole population is allocated in one FULL run, then the result is judged from the outside.
 *
 * Faults injected
 *   - the allocation worker is SIGKILLed right after it executed the job but before it acknowledged it (the broker redelivers
 *     the job to the restarted worker: the second execution must change nothing, create no second seat for anybody);
 *   - the same FULL run is requested twice concurrently (a double click) and once more with `replace`;
 *   - a run with a DIFFERENT seed is requested without `replace` (a silent reshuffle must be refused);
 *   - the same population is allocated again from scratch in a twin exam (fresh database rows, other candidate ids).
 *
 * What is checked (independently of the service, see scenarios/lib/oracle-allocation.ts)
 *   - every applicant has at most one seat and is seated or reported unseated; nobody sits in a seat that does not exist;
 *   - no (centre, shift) holds more candidates than seats, seat numbers are unique and within 1..capacity;
 *   - every ground-floor need sits on a ground seat, every scribe need has a scribe unit, no slot exceeds its scribe units;
 *   - nobody is unseated while a usable seat exists; preference rank beats application time (no justified envy);
 *   - the general lane is replayed independently (rounds, fallback to the roomiest district) and reproduces every district;
 *   - the published digests equal digests recomputed from the exported assignments;
 *   - a rerun on the same data: outcome UNCHANGED, same digests, the full export identical row by row; `verify` says identical;
 *   - the twin exam (same applicants and centres by roll number) gets the identical result by roll number.
 *   Afterwards the runner checks every service invariant (ALLOC-1..ALLOC-8 and the rest).
 *
 * Scale (applicants / centres / districts): tiny 300 / 8 / 3, small 3,000 / 16 / 5, medium 30,000 / 60 / 10,
 *   large 150,000 / 200 / 20, full 900,000 / 450 / 30 (the brief: ~1.06 x capacity, 200..1,200 seats per centre and shift).
 *   The twin exam runs up to `medium`; at large/full the determinism proof is the rerun + `verify` + digests.
 *   Measured numbers are printed (seating throughput, round counts, fallback share).
 */
import type { Scenario, ScenarioCtx } from '../lib/runner';
import { auditAllocation } from '../lib/oracle-allocation';
import type { OracleApplicant, OracleCentre, OracleSeat } from '../lib/oracle-allocation';
import {
  assignmentsDigest,
  componentHealth,
  componentInstance,
  crashAfterMessages,
  createExam,
  exportApplicants,
  exportAssignments,
  exportCentres,
  examOf,
  generateCentres,
  runAllocation,
  seedApplicants,
  waitComponentUp,
  waitForApplicants,
} from '../lib/world';
import type { ApplicantRecord, AssignmentRecord, CentreRecord } from '../lib/world';

const toApplicant = (a: ApplicantRecord): OracleApplicant => ({ candidateId: a.candidateId, rollNo: a.rollNo, submittedAt: a.submittedAt ?? '', prefs: a.districtPrefs, groundFloor: a.needs.groundFloor, scribe: a.needs.scribe });
const toCentre = (c: CentreRecord): OracleCentre => ({ centreId: c.centreId, district: c.district, status: c.status, seatsPerShift: c.seatsPerShift, groundSeats: c.groundSeats, scribeSlots: c.scribeSlots });
const toSeat = (s: AssignmentRecord): OracleSeat => ({ candidateId: s.candidateId, centreId: s.centreId, shift: s.shift, seatNo: s.seatNo, ground: s.ground, scribe: s.scribe, fallback: s.fallback });
const seatKey = (s: Pick<AssignmentRecord, 'centreId' | 'shift' | 'seatNo' | 'ground' | 'scribe' | 'fallback'>): string => `${s.centreId}|${s.shift}|${s.seatNo}|${s.ground}|${s.scribe}|${s.fallback}`;

async function unseatedIds(ctx: ScenarioCtx): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await ctx.stack.admin.get(`/api/v1/exams/${ctx.examId}/allocation/unallocated`, { query: { limit: 5000, cursor } });
    out.push(...(r.body.items as Array<{ candidateId: string }>).map((i) => i.candidateId));
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor as string;
  }
  return out;
}

export const scenario02: Scenario = {
  id: 2,
  slug: 'allocation',
  title: 'Allocation for every applicant: nobody overfilled, every accessibility need met, an identical rerun',
  invariants: [2, 3],
  level: 'minimum',
  async run(ctx) {
    const n = ctx.pick({ tiny: 300, small: 3000, medium: 30_000, large: 150_000, full: 900_000 });
    const needsRate = 0.05;
    const popSeed = `pop${ctx.rng.int(0, 2 ** 30)}`;
    const centreSeed = `ctr${ctx.rng.int(0, 2 ** 30)}`;

    const world = await ctx.step(`build the world: ${n} applicants, centres sized for them`, async () => {
      const exam = await createExam(ctx);
      const pop = await seedApplicants(ctx, n, { seed: popSeed, needsRate });
      const centres = await generateCentres(ctx, { seed: centreSeed, targetCandidates: n });
      return { exam, pop, centres };
    });
    ctx.check('capacity is tight like the real exam (1.00 - 1.20 x applicants)', world.centres.totalCapacity >= n && world.centres.totalCapacity <= n * 1.2, { capacity: world.centres.totalCapacity, applicants: n });

    const shifts = examOf(ctx).shiftIds;

    /* ------------------------------------------------------------------ first run, with the worker killed after it did the work */
    const first = await ctx.step('FULL allocation; the worker is SIGKILLed after executing the job and before acknowledging it', async () => {
      await waitForApplicants(ctx, n);
      const before = await componentInstance(ctx, 'allocation-worker');
      await crashAfterMessages(ctx, 'allocation-worker', 1, 'after-handler');
      const run = await runAllocation(ctx, { expectApplicants: n, seed: 'ssrb' });
      await waitComponentUp(ctx, 'allocation-worker');
      const after = await componentInstance(ctx, 'allocation-worker');
      return { run, before, after };
    });
    ctx.check('the allocation worker really was killed and replaced (new process instance)', Boolean(first.before) && first.before !== first.after, { before: first.before, after: first.after });
    ctx.check('the run completed after the redelivery', first.run.state === 'COMPLETED' && (first.run.outcome === 'APPLIED' || first.run.outcome === 'UNCHANGED'), first.run.raw);
    ctx.log(`FULL run: ${first.run.stats.assigned}/${n} seated, rounds ${JSON.stringify(first.run.stats.rounds)}, fallback ${first.run.stats.fallback}, lane ${JSON.stringify(first.run.stats.lane)}, ${first.run.durationMs} ms (${Math.round((n / Math.max(1, first.run.durationMs ?? 1)) * 1000)} applicants/s), attempts ${first.run.raw.attempts}`);

    /* ------------------------------------------------------------------ judge the result from the outside */
    const published = await ctx.step('export applicants, centres and assignments', async () => {
      const [applicants, centres, assignments, unseated] = await Promise.all([exportApplicants(ctx), exportCentres(ctx), exportAssignments(ctx), unseatedIds(ctx)]);
      return { applicants, centres, assignments, unseated };
    });
    ctx.eq('every applicant was exported', published.applicants.length, n);

    const audit = await ctx.step('oracle audit: capacity, one seat each, accessibility, maximality, preference fairness, independent replay', async () =>
      auditAllocation({ applicants: published.applicants.map(toApplicant), centres: published.centres.map(toCentre), shifts, seats: published.assignments.map(toSeat), reportedUnseated: published.unseated }),
    );
    const broken = (prefix: string): number => audit.violations.filter((x) => x.rule.startsWith(prefix)).reduce((s, x) => s + x.count, 0);
    const sample = (prefix: string) => audit.violations.filter((x) => x.rule.startsWith(prefix)).map((x) => ({ rule: x.rule, count: x.count, samples: x.samples }));
    ctx.check('each candidate holds exactly one seat (nobody twice, nobody unknown)', broken('ONE_SEAT_EACH') + broken('SEATED_STRANGER') + broken('UNKNOWN_') === 0, sample('ONE_SEAT_EACH'));
    ctx.check('no centre and shift holds more candidates than seats; seat numbers unique and in range', broken('CAPACITY') + broken('SEAT_NUMBER') === 0, [...sample('CAPACITY'), ...sample('SEAT_NUMBER')]);
    ctx.check(`every ground-floor need (${audit.facts.groundNeedMet}) sits on a ground-floor seat`, broken('GROUND_NEED') === 0, sample('GROUND_NEED'));
    ctx.check(`every scribe need (${audit.facts.scribeNeedMet}) has a scribe unit and no slot exceeds its units`, broken('SCRIBE') === 0, sample('SCRIBE'));
    ctx.check('nobody is left unseated while a usable seat exists; accessibility needs are only unmet when supply is short', broken('MAXIMALITY') + broken('ACCESSIBILITY_UNMET') === 0, [...sample('MAXIMALITY'), ...sample('ACCESSIBILITY_UNMET')]);
    ctx.check('unseated candidates are exactly those reported by the service', broken('UNSEATED') === 0, sample('UNSEATED'));
    ctx.check('preference beats application time: nobody was passed over for a district they ranked better', broken('PREFERENCE') + broken('FALLBACK_FLAG') === 0, [...sample('PREFERENCE'), ...sample('FALLBACK_FLAG')]);
    ctx.check(`independent replay of the general lane reproduces the district of all ${audit.facts.replayedGeneral} general candidates`, broken('REPLAY') === 0, sample('REPLAY'));
    ctx.check('no violation of any kind found by the oracle', audit.ok, audit.violations);
    const spreadLimit = ctx.pick({ tiny: 40, small: 15, medium: 6, large: 4, full: 4 });
    ctx.check(`shift populations are comparable (spread ${audit.facts.maxShiftSpreadPct}% of the mean, limit ${spreadLimit}%)`, audit.facts.maxShiftSpreadPct <= spreadLimit, audit.facts.perShift);
    ctx.log(`oracle facts: ${JSON.stringify(audit.facts)}`);

    /* ------------------------------------------------------------------ the service's own numbers agree with the exported truth */
    const digest = assignmentsDigest(published.assignments);
    const reported = (await ctx.stack.admin.get(`/api/v1/exams/${ctx.examId}/allocation/assignments/digest`)).body as { count: number; digest: string };
    ctx.eq('assignments/digest counts every seat', reported.count, published.assignments.length);
    ctx.eq('digest recomputed from the exported assignments equals the service digest', digest, reported.digest);
    ctx.eq('the run reports the same output digest', first.run.outputDigest, digest);
    ctx.eq('seated + unseated = applicants', published.assignments.length + published.unseated.length, n);
    ctx.eq('the run counted the same seats', first.run.stats.assigned, published.assignments.length);

    /* ------------------------------------------------------------------ running it again gives an identical result */
    const again = await ctx.step('rerun FULL on the same data (twice at once: a double click) -> identical result, nothing written', async () => {
      const [a, b] = await Promise.all([runAllocation(ctx, { expectApplicants: n, seed: 'ssrb' }), runAllocation(ctx, { expectApplicants: n, seed: 'ssrb' })]);
      return [a, b];
    });
    for (const [i, r] of again.entries()) {
      ctx.eq(`rerun ${i + 1}: outcome UNCHANGED`, r.outcome, 'UNCHANGED');
      ctx.eq(`rerun ${i + 1}: same input digest`, r.inputDigest, first.run.inputDigest);
      ctx.eq(`rerun ${i + 1}: same output digest`, r.outputDigest, first.run.outputDigest);
    }
    const replaced = await runAllocation(ctx, { expectApplicants: n, seed: 'ssrb', replace: true });
    ctx.eq('rerun with replace on identical data: still UNCHANGED, same digest', [replaced.outcome, replaced.outputDigest], ['UNCHANGED', first.run.outputDigest]);

    const verify = (await ctx.stack.admin.post(`/api/v1/exams/${ctx.examId}/allocation/runs/${first.run.runId}/verify`, {}, { timeoutMs: 600_000 })).body;
    ctx.check('verify: the stored run input reproduces its digests', verify.identical === true, verify);

    const exportAgain = await exportAssignments(ctx);
    const rowsA = new Map(published.assignments.map((s) => [s.candidateId, seatKey(s)]));
    const rowsB = new Map(exportAgain.map((s) => [s.candidateId, seatKey(s)]));
    let differing = 0;
    for (const [id, k] of rowsA) if (rowsB.get(id) !== k) differing++;
    ctx.check('the full assignment export after the reruns is identical, row by row', differing === 0 && rowsA.size === rowsB.size, { differing, before: rowsA.size, after: rowsB.size });

    /* ------------------------------------------------------------------ a different seed must not reshuffle silently */
    const other = await runAllocation(ctx, { expectApplicants: n, seed: 'a-different-seed', allowFailure: true });
    const afterOther = (await ctx.stack.admin.get(`/api/v1/exams/${ctx.examId}/allocation/assignments/digest`)).body as { digest: string };
    ctx.check(`a run with another seed is ${other.outcome === 'UNCHANGED' ? 'a no-op (the data does not depend on it)' : `refused (${typeof other.error === 'string' ? other.error : JSON.stringify(other.error)})`} and the seats do not move`, afterOther.digest === digest && (other.outcome === 'UNCHANGED' || other.state === 'FAILED' || other.outcome === 'REJECTED'), other.raw);

    /* ------------------------------------------------------------------ the same data in a fresh exam gives the same result */
    if (ctx.pick({ tiny: 1, small: 1, medium: 1, large: 0, full: 0 }) === 1) {
      await ctx.step('twin exam: same applicants and centres from scratch -> the identical allocation by roll number', async () => {
        const twinCtx = { ...ctx, examId: `${ctx.examId}-b` } as ScenarioCtx;
        await createExam(twinCtx, { window: { opensAt: world.exam.opensAt, closesAt: world.exam.closesAt }, examDate: world.exam.examDate });
        await seedApplicants(twinCtx, n, { seed: popSeed, needsRate });
        await generateCentres(twinCtx, { seed: centreSeed, targetCandidates: n });
        const run = await runAllocation(twinCtx, { expectApplicants: n, seed: 'ssrb' });
        const rows = await exportAssignments(twinCtx);
        const rollOfA = new Map(published.applicants.map((a) => [a.candidateId, a.rollNo]));
        const rollOfB = new Map((await exportApplicants(twinCtx)).map((a) => [a.candidateId, a.rollNo]));
        const byRollA = new Map(published.assignments.map((s) => [rollOfA.get(s.candidateId)!, seatKey(s)]));
        const byRollB = new Map(rows.map((s) => [rollOfB.get(s.candidateId)!, seatKey(s)]));
        let diff = 0;
        for (const [roll, k] of byRollA) if (byRollB.get(roll) !== k) diff++;
        ctx.check(`twin exam: all ${byRollA.size} seats identical by roll number (centre, shift, seat, flags)`, diff === 0 && byRollA.size === byRollB.size, { differing: diff, a: byRollA.size, b: byRollB.size });
        ctx.eq('twin exam: same number of seats and unseated', [run.stats.assigned, run.stats.unallocated ?? 0], [first.run.stats.assigned, first.run.stats.unallocated ?? 0]);
        const inv = await ctx.stack.invariants(twinCtx.examId);
        ctx.check('twin exam: every service invariant holds', inv.ok, { failed: inv.failed, unreachable: inv.unreachable });
      });
    }

    const health = await componentHealth(ctx);
    ctx.check('the allocation service and its worker are healthy again after the injected kill', health.filter((c) => c.name.startsWith('allocation')).every((c) => c.ok), health.filter((c) => !c.ok));
  },
};
