import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { TestDb } from '@ph/kernel';
import { failingInvariants } from '../../services/allocation/invariants';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, newExamId, putApplicants, putCentres, runCancel, runFull, runTopup, seatMap, testDb, withdraw } from '../integration/allocation-world';
import type { TestApplicant } from '../integration/allocation-world';

/**
 * Random SEQUENCES of operations against the real implementation and a real database:
 * FULL (with/without replace, different seeds), TOPUP, cancel centre k, withdraw candidate, late applicants,
 * capacity growth, "re-run FULL" and steps that race several operations with Promise.all.
 * After EVERY step the database invariants (the very SQL behind the /invariants route) must hold, and
 * model-level rules are checked: withdrawn people have no seat, cancelled centres are empty, versions never
 * go backwards, a sequential TOPUP moves nobody, a sequential cancellation moves exactly its candidates, and
 * re-running FULL on unchanged data reports UNCHANGED with identical digests.
 */
let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});

type Simple =
  | { t: 'full'; replace: boolean; seed: number }
  | { t: 'topup' }
  | { t: 'cancel'; k: number }
  | { t: 'withdraw'; k: number }
  | { t: 'grow'; k: number; by: number };
type Action = Simple | { t: 'arrive'; n: number } | { t: 'rerun'; seed: number } | { t: 'race'; ops: Simple[] };

const simpleArb: fc.Arbitrary<Simple> = fc.oneof(
  fc.record({ t: fc.constant('full' as const), replace: fc.boolean(), seed: fc.integer({ min: 0, max: 2 }) }),
  fc.record({ t: fc.constant('topup' as const) }),
  fc.record({ t: fc.constant('cancel' as const), k: fc.nat(30) }),
  fc.record({ t: fc.constant('withdraw' as const), k: fc.nat(300) }),
  fc.record({ t: fc.constant('grow' as const), k: fc.nat(30), by: fc.integer({ min: 1, max: 4 }) }),
);
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: simpleArb },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('arrive' as const), n: fc.integer({ min: 1, max: 10 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('rerun' as const), seed: fc.integer({ min: 0, max: 2 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('race' as const), ops: fc.array(simpleArb, { minLength: 2, maxLength: 4 }) }) },
);
const worldArb = fc.record({
  districts: fc.integer({ min: 1, max: 4 }),
  nCentres: fc.integer({ min: 2, max: 6 }),
  seats: fc.integer({ min: 3, max: 12 }),
  ground: fc.integer({ min: 0, max: 3 }),
  scribe: fc.integer({ min: 0, max: 2 }),
  shifts: fc.integer({ min: 1, max: 3 }),
  applicants: fc.integer({ min: 5, max: 70 }),
  needy: fc.integer({ min: 0, max: 25 }), // percent with a need
  rngSeed: fc.integer({ min: 1, max: 1_000_000 }),
});
const RUNS = Number(process.env.FC_DB_RUNS ?? 40);

describe('allocation operation sequences (real database)', () => {
  it('invariants hold after every step of any sequence of operations, also under racing operations', { timeout: 600_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(worldArb, fc.array(actionArb, { minLength: 1, maxLength: 10 }), async (w, actions) => {
        const examId = newExamId();
        const shiftIds = Array.from({ length: w.shifts }, (_, i) => i + 1);
        await createExam(db.pool, examId, shiftIds);
        const cs = centres(w.nCentres, w.districts, (i) => Math.max(2, w.seats - (i % 3)), w.ground, w.scribe);
        await putCentres(db.pool, examId, cs);
        const rng = mulberry32(w.rngSeed);
        const everyone: TestApplicant[] = applicants(w.applicants, w.districts + 1, rng, { groundRate: w.needy / 200, scribeRate: w.needy / 300, skew: 1 });
        await putApplicants(db.pool, examId, everyone);
        let offset = 1000;
        const capacities = new Map(cs.map((c) => [c.centreId, c.seatsPerShift]));
        const versions = new Map<string, number>();
        const cancelled = new Set<string>();
        const withdrawn = new Set<string>();
        const people = () => everyone;

        const check = async (label: string) => {
          const bad = await failingInvariants(db.pool, examId);
          expect(bad.join(' || '), `after ${label}`).toBe('');
          const seats = await db.pool.query(`select a.candidate_id, a.centre_id, a.assignment_version from assignments a where a.exam_id = $1`, [examId]);
          for (const r of seats.rows) {
            expect(withdrawn.has(r.candidate_id), `${label}: withdrawn candidate ${r.candidate_id} still seated`).toBe(false);
            expect(cancelled.has(r.centre_id), `${label}: ${r.candidate_id} seated in cancelled ${r.centre_id}`).toBe(false);
            expect(r.assignment_version, `${label}: version of ${r.candidate_id} went backwards`).toBeGreaterThanOrEqual(versions.get(r.candidate_id) ?? 0);
            versions.set(r.candidate_id, r.assignment_version);
          }
          const open = await db.pool.query(`select count(*)::int n from runs where exam_id = $1 and state in ('QUEUED', 'RUNNING')`, [examId]);
          expect(open.rows[0].n, `${label}: a run is left hanging`).toBe(0);
        };

        const exec = async (s: Simple): Promise<void> => {
          const centreIds = cs.map((c) => c.centreId);
          switch (s.t) {
            case 'full':
              await runFull(db.pool, examId, { seed: `s${s.seed}`, replace: s.replace });
              return;
            case 'topup':
              await runTopup(db.pool, examId);
              return;
            case 'cancel': {
              const id = centreIds[s.k % centreIds.length]!;
              await runCancel(db.pool, examId, id);
              cancelled.add(id);
              return;
            }
            case 'withdraw': {
              const p = people()[s.k % people().length]!;
              await withdraw(db.pool, examId, p.candidateId, p.rollNo);
              withdrawn.add(p.candidateId);
              return;
            }
            case 'grow': {
              const c = cs[s.k % cs.length]!;
              if (cancelled.has(c.centreId)) return;
              const next = capacities.get(c.centreId)! + s.by;
              try {
                await putCentres(db.pool, examId, [{ ...c, seatsPerShift: next }]);
                capacities.set(c.centreId, next);
              } catch (e) {
                // a racing cancellation may have closed the centre between our check and the write: the only legal refusal
                expect((e as { code?: string }).code).toBe('CENTRE_CANCELLED');
              }
              return;
            }
          }
        };

        let step = 0;
        for (const a of actions) {
          step++;
          const label = `step ${step} ${JSON.stringify(a)}`;
          if (a.t === 'arrive') {
            const late = applicants(a.n, w.districts + 1, rng, { groundRate: w.needy / 200, scribeRate: w.needy / 300, offset });
            offset += a.n;
            everyone.push(...late);
            await putApplicants(db.pool, examId, late);
          } else if (a.t === 'rerun') {
            const first = await runFull(db.pool, examId, { seed: `s${a.seed}` });
            if (first.outcome === 'APPLIED' || first.outcome === 'UNCHANGED') {
              const before = await seatMap(db.pool, examId);
              const second = await runFull(db.pool, examId, { seed: `s${a.seed}` });
              expect(second.outcome, `${label}: re-running FULL on unchanged data must be a no-op`).toBe('UNCHANGED');
              expect(second.outputDigest).toBe(first.outputDigest);
              expect(second.inputDigest).toBe(first.inputDigest);
              expect(await seatMap(db.pool, examId), label).toEqual(before);
            }
          } else if (a.t === 'race') {
            const results = await Promise.allSettled(a.ops.map(exec));
            for (const r of results) expect(r.status, `${label}: ${JSON.stringify(r)}`).toBe('fulfilled');
          } else if (a.t === 'topup') {
            const before = await seatMap(db.pool, examId);
            await exec(a);
            const after = await seatMap(db.pool, examId);
            for (const [k, v] of before) expect(after.get(k), `${label}: TOPUP moved ${k}`).toBe(v); // nobody moves, nobody loses a seat
          } else if (a.t === 'cancel') {
            const id = cs[a.k % cs.length]!.centreId;
            const before = await seatMap(db.pool, examId);
            const atCentre = new Set((await db.pool.query(`select candidate_id from assignments where exam_id = $1 and centre_id = $2`, [examId, id])).rows.map((r) => r.candidate_id as string));
            await exec(a);
            const after = await seatMap(db.pool, examId);
            for (const [k, v] of before) if (!atCentre.has(k)) expect(after.get(k), `${label}: ${k} was disturbed`).toBe(v);
          } else {
            await exec(a);
          }
          await check(label);
        }

        // whatever happened, the system can always be driven to a clean end state
        await runTopup(db.pool, examId);
        await check('final topup');
        const settle = await runFull(db.pool, examId, { seed: 'final', replace: true });
        expect(settle.state).toBe('COMPLETED');
        await check('final replace');
        expect((await runFull(db.pool, examId, { seed: 'final' })).outcome).toBe('UNCHANGED');
        await check('final rerun');
      }),
      { numRuns: RUNS, interruptAfterTimeLimit: 540_000, ...(process.env.FC_SEED ? { seed: Number(process.env.FC_SEED), path: process.env.FC_PATH } : {}) },
    );
  });
});
