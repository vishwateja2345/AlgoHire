import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { computeInvariants } from '../../services/admitcards/invariants';
import { planRun, startRun } from '../../services/admitcards/planner';
import { assignSeats, estimatedRows, makeHarness, one, q, range, runJobs, seedCandidates, seedCentres, seedExam, seedStaleStatistics } from './admitcards-helpers';

/**
 * Postgres plans from table statistics, and right after a bulk seed they do not know the new exam yet (autovacuum's ANALYZE only
 * comes a minute or more later): the exam is estimated at ONE row and the whole-exam "is any live card stale?" anti-join became a
 * nested loop re-scanning an un-hashed inner join for every card - cubic in the size of the exam. 1,200 cards did not finish in
 * 25 s, and because the plan queue has prefetch 1 that one statement stopped card planning for every exam on the platform.
 *
 * This reproduces that state (other exams analysed, autovacuum off, the new exam inserted after the last ANALYZE) and asserts the
 * release neither stalls nor needs the statistics to catch up.
 */
const N = 1_500;

describe('a release right after a bulk seed, while the table statistics do not know the exam yet', () => {
  it('plans, completes and passes the invariants in seconds: no statement depends on the statistics catching up', async () => {
    const h = await makeHarness({ planBatch: 500, chunkSize: 100, heavyStatementMs: 20_000 });
    try {
      await seedStaleStatistics(h);
      await seedExam(h);
      await seedCentres(h, 3);
      await seedCandidates(h, 1, N);
      await assignSeats(h, range(1, N).map((n) => ({ n })));

      const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'controller-1');
      const t0 = performance.now();
      expect(await planRun(h.deps, runId)).toBe('finished');
      const planMs = performance.now() - t0;
      expect(await one(h, `select total, state from card_runs where run_id = $1`, [runId])).toEqual({ total: N, state: 'RUNNING' });

      // the premise of this test: the optimizer still believes the exam has (almost) no rows, although it has thousands
      for (const table of ['candidates', 'seats', 'cards']) expect(await estimatedRows(h, table), `${table}: statistics must still be stale`).toBeLessThan(50);
      expect((await one(h, `select count(*)::int as n from cards where exam_id = $1`, [h.examId])).n).toBe(N);

      const t1 = performance.now();
      const inv = await computeInvariants(h.deps, h.examId);
      const invariantsMs = performance.now() - t1;
      expect(inv.checks.filter((c) => !c.ok)).toEqual([]);

      // finish the run through the normal path (a few chunks are enough to prove the render/settle statements as well)
      await runJobs(h, { queue: 'render', maxJobs: 3 });
      expect((await q(h, `select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED'`, [h.examId]))[0]).toEqual({ n: 300 });

      // a clean run takes well under a second here; a plan that depends on the statistics took minutes
      expect(planMs, 'planning (including the stale-card safety net)').toBeLessThan(15_000);
      expect(invariantsMs, 'invariants').toBeLessThan(15_000);
    } finally {
      await h.close();
    }
  }, 120_000);
});
