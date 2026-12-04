import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { withTx } from '@ph/kernel';
import { hashJoinsOnly } from '../../services/admitcards/guard';
import { computeInvariants } from '../../services/admitcards/invariants';
import { planRun, startRun } from '../../services/admitcards/planner';
import { STALE_LIVE_CARDS } from '../../services/admitcards/reissue';
import { sweepOnce } from '../../services/admitcards/sweeper';
import { estimatedRows, makeHarness, one, q, seedStaleStatistics } from './admitcards-helpers';

/**
 * Full-scale check of the SQL (opt-in: ADMITCARDS_SCALE=1, takes a few minutes): 9 lakh candidates, 450 centres.
 *   ADMITCARDS_SCALE=1 npx vitest run --project integration tests/integration/admitcards-scale.test.ts --reporter=verbose
 * Prints the planner throughput and the cost of every query that runs periodically or on the hot path.
 * ADMITCARDS_SCALE_STALE=1 runs it the way a freshly seeded database looks: the optimizer's statistics know other exams but NOT this
 * one (autovacuum off, no ANALYZE after the seed), which is when a statement that depends on its plan goes wrong.
 */
const N = Number(process.env.ADMITCARDS_SCALE_N ?? 900_000);
const STALE = Boolean(process.env.ADMITCARDS_SCALE_STALE);

describe.skipIf(!process.env.ADMITCARDS_SCALE)(`scale: ${N} candidates${STALE ? ' (stale statistics)' : ''}`, () => {
  it('plans in roll order without scanning the table per batch; periodic queries stay cheap', async () => {
    const h = await makeHarness({ planBatch: 1000, chunkSize: 100, progressEveryMs: 2000, heavyStatementMs: 3_600_000 });
    try {
      const say = (m: string) => console.log(`[scale] ${m}`);
      let t = performance.now();
      const lap = (what: string) => {
        const now = performance.now();
        say(`${what}: ${(now - t).toFixed(0)} ms`);
        t = now;
      };

      if (STALE) await seedStaleStatistics(h);
      await h.db.pool.query(`insert into exam_config (exam_id, name, short_name, year, shifts) values ($1, 'Exam', 'EX', 2026, '[{"id":1,"label":"S1","date":"2026-12-12","startTime":"09:00","endTime":"12:00"}]')`, [h.examId]);
      await h.db.pool.query(
        `insert into centres (exam_id, centre_id, name, district, address, status, event_at)
         select $1, 'C-' || lpad(g::text, 3, '0'), 'Centre ' || g, 'D01', 'Addr ' || g, 'ACTIVE', now() from generate_series(1, 450) g`,
        [h.examId],
      );
      await h.db.pool.query(
        `insert into candidates (exam_id, candidate_id, roll_no, name, dob, photo_key, photo_sha256, photo_version, status, completed)
         select $1, gen_random_uuid()::text, 'SG26' || lpad(g::text, 6, '0'), 'Name ' || g, '1999-01-01', 'photos/' || g, md5(g::text), 1, 'ACTIVE', true from generate_series(1, $2::int) g`,
        [h.examId, N],
      );
      await h.db.pool.query(
        `insert into seats (exam_id, candidate_id, roll_no, centre_id, shift, seat_no, ground, scribe, assignment_version)
         select exam_id, candidate_id, roll_no, 'C-' || lpad(((row_number() over (order by roll_no) - 1) % 450 + 1)::text, 3, '0'), 1, (row_number() over (order by roll_no))::int, false, false, 1 from candidates where exam_id = $1`,
        [h.examId],
      );
      if (STALE) say(`statistics are stale on purpose: the optimizer expects ${await estimatedRows(h, 'candidates')} candidates for this exam, there are ${N}`);
      else await h.db.pool.query('analyze');
      lap(`loaded ${N} candidates + seats`);

      // ---- planning
      const { runId } = await startRun(h.deps, h.examId, 'RELEASE', 'scale');
      const first = performance.now();
      const r = await planRun(h.deps, runId, 3_600_000);
      const planMs = performance.now() - first;
      expect(r).toBe('finished');
      say(`planned ${N} cards in ${(planMs / 1000).toFixed(1)} s => ${Math.round((N * 1000) / planMs)} cards/s (${Math.ceil(N / 1000)} batches of 1000, ${Math.round(planMs / Math.ceil(N / 1000))} ms/batch)`);
      expect(await one(h, `select total, state from card_runs where run_id = $1`, [runId])).toEqual({ total: N, state: 'RUNNING' });
      expect((await one(h, `select count(*)::int as n, count(distinct candidate_id)::int as d, max(ordinal)::int as mx from cards where exam_id = $1`, [h.examId]))).toEqual({ n: N, d: N, mx: N });
      lap('verified plan');
      const outbox = await one(h, `select count(*) filter (where exchange = 'ph.jobs')::int as jobs, count(*) filter (where exchange <> 'ph.jobs')::int as events, pg_size_pretty(pg_total_relation_size('outbox')) as size from outbox`);
      say(`outbox after planning: ${outbox.jobs} render jobs, ${outbox.events} events, ${outbox.size}`);

      // ---- half the run done
      await h.db.pool.query(`update cards set status = 'ISSUED', issued_at = now(), issue_stamp = now()::text where exam_id = $1 and ordinal <= $2`, [h.examId, N / 2]);
      await h.db.pool.query(`update card_runs set done = $2, max_issued_ordinal = $2 where run_id = $1`, [runId, N / 2]);
      if (!STALE) await h.db.pool.query('analyze cards');
      lap('marked half of the cards ISSUED');

      const time = async (what: string, fn: () => Promise<unknown>) => {
        const s = performance.now();
        const out = await fn();
        say(`${what}: ${(performance.now() - s).toFixed(0)} ms`);
        return out;
      };
      // lost a few jobs behind the frontier + one urgent card: the periodic sweeper must find them without scanning everything
      await h.db.pool.query(`update outbox set published_at = now() where published_at is null`); // (the relay has published the planner's jobs)
      await h.db.pool.query(`update cards set status = 'QUEUED', issued_at = null, issue_stamp = null, enqueued_at = now() - interval '10 minutes' where exam_id = $1 and ordinal between 1000 and 1010`, [h.examId]);
      await h.db.pool.query(`update card_runs set done = done - 11 where run_id = $1`, [runId]);
      h.deps.signals = { renderQueue: async () => ({ messages: 4000, consumers: 3 }) };
      const sweep = (await time('sweeper iteration (busy queue, 450k waiting, 11 lost behind the frontier)', () => sweepOnce(h.deps))) as { cardsRequeued: number };
      expect(sweep.cardsRequeued).toBe(11);
      h.deps.signals = { renderQueue: async () => ({ messages: 0, consumers: 3 }) };
      await time('sweeper iteration (idle queue: re-queues up to 5000 orphans)', () => sweepOnce(h.deps));

      await time('stale-card scan (the planner\'s final heal check over every live card)', () =>
        withTx(h.db.pool, (tx) => hashJoinsOnly(tx, () => tx.query(`select k.candidate_id from cards k where ${STALE_LIVE_CARDS} limit 500`, [h.examId]))),
      );
      await time('summary counts by status', () => q(h, `select status, count(*)::int from cards where exam_id = $1 group by status`, [h.examId]));
      await time('download lookup (own card, PK)', () => q(h, `select * from cards where exam_id = $1 and candidate_id = (select candidate_id from cards where exam_id = $1 and ordinal = 777) order by version desc limit 1`, [h.examId]));
      const inv = (await time('invariants endpoint (all 8 checks)', () => computeInvariants(h.deps, h.examId))) as { checks: Array<{ id: string; ok: boolean }> };
      say(`invariants: ${inv.checks.map((c) => `${c.id}=${c.ok}`).join(' ')}`);

      // the single most important hot query: the per-batch planner scan deep into the run
      await h.db.pool.query(`update card_runs set state = 'PLANNING', plan_cursor = $2 where run_id = $1`, [runId, `SG26${String(N - 5000).padStart(6, '0')}|`]);
      const explain = await h.db.pool.query(
        `explain (analyze, buffers) select c.candidate_id, c.roll_no from candidates c join seats s on s.exam_id = c.exam_id and s.candidate_id = c.candidate_id left join centres ce on ce.exam_id = s.exam_id and ce.centre_id = s.centre_id
          where c.exam_id = $1 and c.roll_no >= $2 and (c.roll_no, c.candidate_id) > ($2, $3) and c.status = 'ACTIVE' and c.completed and c.photo_key is not null and not s.released and coalesce(ce.status,'ACTIVE') <> 'CANCELLED'
            and not exists (select 1 from cards k where k.exam_id = c.exam_id and k.candidate_id = c.candidate_id and k.status in ('QUEUED','ISSUED')) order by c.roll_no, c.candidate_id limit 1000`,
        [h.examId, `SG26${String(N - 5000).padStart(6, '0')}`, ''],
      );
      say(`planner scan, deep in the run (cursor near the end, everything planned already):\n${explain.rows.map((x) => x['QUERY PLAN']).join('\n')}`);
    } finally {
      await h.close();
    }
  }, 3_600_000);
});
