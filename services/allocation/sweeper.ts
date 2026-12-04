import { randomUUID } from 'node:crypto';
import { QUEUES } from '@ph/contracts';
import { enqueue, withTx } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { lockExam } from './common';
import { runsOpen } from './runs';

/**
 * Safety net for lost jobs. A queued job can die in the broker's dead-letter queue (after 8 failed attempts) or
 * be purged; the run would then sit QUEUED/RUNNING forever. Every 30 s one replica looks for runs that have not
 * been touched for `staleMs` while NO operation holds the exam lock (so nothing is actually executing) and
 * queues a fresh job for them. That is safe by construction: a job for a finished run is a no-op, and the
 * real work is serialised by the exam lock.
 */
export async function sweepStuckRuns({ pool, log }: Pick<ServiceContext, 'pool' | 'log'>, staleMs = 120_000): Promise<number> {
  const stale = await runsOpen(pool, staleMs);
  let requeued = 0;
  for (const r of stale) {
    const queued = await withTx(pool, async (tx) => {
      try {
        await lockExam(tx, r.examId, 'try');
      } catch {
        return false; // an operation is executing right now: not stuck
      }
      const touched = await tx.query(`update runs set touched_at = clock_timestamp() where run_id = $1 and state in ('QUEUED', 'RUNNING') and touched_at < now() - ($2 || ' milliseconds')::interval returning run_id`, [r.runId, String(staleMs)]);
      if (!touched.rowCount) return false;
      await enqueue(tx, { queue: QUEUES.jobsAllocation, examId: r.examId, payload: { runId: r.runId, kind: r.kind }, id: randomUUID(), key: r.runId });
      return true;
    });
    if (queued) {
      requeued++;
      log.warn({ runId: r.runId, examId: r.examId, kind: r.kind }, 'allocation run looked stuck; queued a fresh job for it');
    }
  }
  return requeued;
}
