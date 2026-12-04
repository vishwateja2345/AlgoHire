import { QUEUES } from '@ph/contracts';
import { emit, enqueue, withTx } from '@ph/kernel';
import type { Pool } from '@ph/kernel';
import type { Deps } from './db';
import { requeuePending } from './rescore';

export interface WatchdogOptions {
  /** a RUNNING run whose heartbeat is older than this is considered to have lost messages (wall clock) */
  stallMs: number;
  /** a run still RUNNING after this long raises ops.alert (wall clock) */
  alertAfterMs: number;
  /** chunk messages re-sent per run per sweep */
  requeueLimit: number;
}

export const watchdogOptions = (): WatchdogOptions => ({
  stallMs: Number(process.env.RESCORE_STALL_MS ?? 30_000),
  alertAfterMs: Number(process.env.RESCORE_STUCK_MINUTES ?? 5) * 60_000,
  requeueLimit: 200,
});

export interface WatchdogResult {
  requeuedChunks: number;
  requeuedNormJobs: number;
  alerts: number;
}

/**
 * The saga's safety net (exclusive loop, every 10 s). Durations here are real elapsed time - they measure whether
 * a run is making progress, they are not business time, so the exam clock (which operators move) is not used.
 *  - a RUNNING re-score run with no finished chunk for `stallMs` lost messages (broker restart, purge): its
 *    PENDING chunks are enqueued again with fresh message ids (a chunk is claimed once, so duplicates are harmless);
 *  - same for a RUNNING normalisation run (the job resumes from its stored state);
 *  - a run still RUNNING after `alertAfterMs` raises ops.alert (at most once per period).
 */
export async function watchdogTick(pool: Pool, deps: Deps, opts: WatchdogOptions = watchdogOptions()): Promise<WatchdogResult> {
  const out: WatchdogResult = { requeuedChunks: 0, requeuedNormJobs: 0, alerts: 0 };

  const stalled = await pool.query(`select run_id, exam_id from rescore_runs where state = 'RUNNING' and heartbeat_at < now() - ($1::int * interval '1 millisecond')`, [opts.stallMs]);
  for (const r of stalled.rows as Array<{ run_id: string; exam_id: string }>) {
    out.requeuedChunks += await withTx(pool, async (tx) => {
      const claimed = await tx.query(`update rescore_runs set heartbeat_at = now() where run_id = $1 and state = 'RUNNING' and heartbeat_at < now() - ($2::int * interval '1 millisecond') returning run_id`, [r.run_id, opts.stallMs]);
      return claimed.rowCount ? requeuePending(tx, r.run_id, r.exam_id, opts.requeueLimit) : 0;
    });
  }

  const stalledNorm = await pool.query(`select norm_run_id, exam_id from norm_runs where state = 'RUNNING' and heartbeat_at < now() - ($1::int * interval '1 millisecond')`, [opts.stallMs]);
  for (const r of stalledNorm.rows as Array<{ norm_run_id: string; exam_id: string }>) {
    out.requeuedNormJobs += await withTx(pool, async (tx) => {
      const claimed = await tx.query(`update norm_runs set heartbeat_at = now() where norm_run_id = $1 and state = 'RUNNING' and heartbeat_at < now() - ($2::int * interval '1 millisecond') returning norm_run_id`, [r.norm_run_id, opts.stallMs]);
      if (!claimed.rowCount) return 0;
      await enqueue(tx, { queue: QUEUES.jobsNormalise, examId: r.exam_id, payload: { normRunId: r.norm_run_id }, key: r.norm_run_id });
      return 1;
    });
  }

  const stuckRescore = await pool.query(
    `select run_id, exam_id, key_version, chunks_done, chunks_total from rescore_runs
      where state = 'RUNNING' and started_real_at < now() - ($1::int * interval '1 millisecond') and (alerted_at is null or alerted_at < now() - ($1::int * interval '1 millisecond'))`,
    [opts.alertAfterMs],
  );
  for (const r of stuckRescore.rows) {
    out.alerts += await withTx(pool, async (tx) => {
      const claimed = await tx.query(`update rescore_runs set alerted_at = now() where run_id = $1 and state = 'RUNNING' and (alerted_at is null or alerted_at < now() - ($2::int * interval '1 millisecond')) returning run_id`, [r.run_id, opts.alertAfterMs]);
      if (!claimed.rowCount) return 0;
      await emit(tx, {
        type: 'ops.alert',
        examId: r.exam_id,
        payload: {
          kind: 'RESCORE_STUCK',
          severity: 'critical',
          service: 'scoring',
          subject: r.run_id,
          message: `re-scoring against key version ${r.key_version} is stuck: ${r.chunks_done}/${r.chunks_total} chunks after ${Math.round(opts.alertAfterMs / 60_000)} min; results cannot be published until it completes`,
          ref: { runId: r.run_id, keyVersion: r.key_version, chunksDone: r.chunks_done, chunksTotal: r.chunks_total },
        },
      });
      return 1;
    });
  }
  const stuckNorm = await pool.query(
    `select norm_run_id, exam_id, key_version, spec_version from norm_runs
      where state = 'RUNNING' and started_real_at < now() - ($1::int * interval '1 millisecond') and (alerted_at is null or alerted_at < now() - ($1::int * interval '1 millisecond'))`,
    [opts.alertAfterMs],
  );
  for (const r of stuckNorm.rows) {
    out.alerts += await withTx(pool, async (tx) => {
      const claimed = await tx.query(`update norm_runs set alerted_at = now() where norm_run_id = $1 and state = 'RUNNING' and (alerted_at is null or alerted_at < now() - ($2::int * interval '1 millisecond')) returning norm_run_id`, [r.norm_run_id, opts.alertAfterMs]);
      if (!claimed.rowCount) return 0;
      await emit(tx, {
        type: 'ops.alert',
        examId: r.exam_id,
        payload: {
          kind: 'NORMALISATION_STUCK',
          severity: 'critical',
          service: 'scoring',
          subject: r.norm_run_id,
          message: `normalisation run ${r.norm_run_id} (key ${r.key_version}, spec ${r.spec_version}) has not finished after ${Math.round(opts.alertAfterMs / 60_000)} min`,
          ref: { normRunId: r.norm_run_id, keyVersion: r.key_version, specVersion: r.spec_version },
        },
      });
      return 1;
    });
  }
  return out;
}
