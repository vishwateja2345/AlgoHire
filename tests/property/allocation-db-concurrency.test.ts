import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { TestDb } from '@ph/kernel';
import { computeInvariants } from '../../services/allocation/invariants';
import { applicants, centres, createExam, newExamId, putApplicants, putCentres, testDb } from '../integration/allocation-world';
import { mulberry32 } from '../unit/allocation-helpers';

/**
 * Raw concurrent writers - no allocation code, no advisory lock - race for the seats of two small slots.
 * Whatever commits and whatever rolls back, the database alone must keep: rows <= capacity, counters == rows,
 * unique seat numbers inside 1..capacity, scribe units not oversold, one seat per candidate.
 */
let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});

const writerArb = fc.record({
  shift: fc.integer({ min: 1, max: 2 }),
  rows: fc.array(fc.record({ cand: fc.integer({ min: 1, max: 14 }), seat: fc.integer({ min: 0, max: 6 }), scribe: fc.boolean(), needsGround: fc.boolean() }), { minLength: 1, maxLength: 5 }),
  commit: fc.boolean(),
  startAfterMs: fc.integer({ min: 0, max: 15 }),
});

const CAPACITY = 4;
const GROUND = 1;
const SCRIBE = 1;

describe('database invariants under concurrent raw writers', () => {
  it('capacity, counters, seat uniqueness and scribe limits survive any interleaving of committing and aborting writers', { timeout: 300_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(writerArb, { minLength: 2, maxLength: 6 }), async (writers) => {
        const examId = newExamId();
        await createExam(db.pool, examId, [1, 2]);
        await putCentres(db.pool, examId, centres(1, 1, CAPACITY, GROUND, SCRIBE));
        await putApplicants(db.pool, examId, applicants(14, 1, mulberry32(1)));
        const ids = (await db.pool.query(`select candidate_id from applicants where exam_id = $1 order by candidate_id`, [examId])).rows.map((r) => r.candidate_id as string);

        await Promise.all(
          writers.map(async (w) => {
            await new Promise((r) => setTimeout(r, w.startAfterMs));
            const c = await db.pool.connect();
            try {
              await c.query('begin');
              for (const r of w.rows) {
                await c.query(
                  `insert into assignments (exam_id, candidate_id, centre_id, shift, seat_no, ground, scribe, needs_ground, assignment_version, run_id)
                   values ($1, $2, 'C-001', $3, $4, $5, $6, $7, 1, 'raw')`,
                  [examId, ids[r.cand - 1], w.shift, r.seat, r.seat <= GROUND, r.scribe, r.needsGround && r.seat <= GROUND],
                );
              }
              await c.query(w.commit ? 'commit' : 'rollback');
            } catch {
              await c.query('rollback').catch(() => undefined); // the database refused something: that is the point
            } finally {
              c.release();
            }
          }),
        );

        const rep = await computeInvariants(db.pool, examId);
        const byId = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
        for (const id of ['ALLOC-1', 'ALLOC-3', 'ALLOC-4', 'ALLOC-7']) expect(byId[id]!.ok, `${id}: ${JSON.stringify(byId[id]!.detail)}`).toBe(true);
        const slots = (await db.pool.query(`select s.shift, s.assigned, s.scribe_assigned, (select count(*)::int from assignments a where a.exam_id = s.exam_id and a.shift = s.shift) as n from slots s where s.exam_id = $1`, [examId])).rows;
        for (const s of slots) {
          expect(s.n).toBeLessThanOrEqual(CAPACITY);
          expect(s.assigned).toBe(s.n);
          expect(s.scribe_assigned).toBeLessThanOrEqual(SCRIBE);
        }
      }),
      { numRuns: Number(process.env.FC_DB_RUNS ?? 60) },
    );
  });
});
