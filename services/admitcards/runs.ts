import { emit } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import type { Deps } from './config';

/**
 * Run accounting. A run's counters move in the SAME transaction as the card transitions they count:
 *   done      += cards that became ISSUED
 *   failed    += cards parked as permanently failed        (-= when such a card is later replaced)
 *   cancelled += cards invalidated before they were ever issued
 * `done + failed + cancelled = total` (checked by the database) means nothing of the run is pending.
 *
 * Completion is one conditional UPDATE (RUNNING -> COMPLETED): whichever transaction performs the last
 * transition is the one that gets the row back and announces cards.run_completed - exactly once, no matter how
 * many workers finish chunks at the same moment (the row lock serialises them).
 */

export interface RunDelta {
  done?: number;
  failed?: number;
  cancelled?: number;
  /** highest ordinal among the cards issued in this step (the run's frontier) */
  issuedOrdinal?: number;
}

export function addDelta(map: Map<string, RunDelta>, runId: string | null | undefined, d: RunDelta): void {
  if (!runId) return;
  const cur = map.get(runId) ?? {};
  cur.done = (cur.done ?? 0) + (d.done ?? 0);
  cur.failed = (cur.failed ?? 0) + (d.failed ?? 0);
  cur.cancelled = (cur.cancelled ?? 0) + (d.cancelled ?? 0);
  cur.issuedOrdinal = Math.max(cur.issuedOrdinal ?? 0, d.issuedOrdinal ?? 0);
  map.set(runId, cur);
}

/** Apply counter deltas (runs in sorted order: consistent lock order) and let each run complete or report progress. */
export async function settleRuns(tx: Tx, deps: Deps, examId: string, deltas: Map<string, RunDelta>): Promise<void> {
  for (const runId of [...deltas.keys()].sort()) {
    const d = deltas.get(runId)!;
    await tx.query(
      `update card_runs set done = done + $2, failed = failed + $3, cancelled = cancelled + $4,
              max_issued_ordinal = greatest(max_issued_ordinal, $5) where run_id = $1`,
      [runId, d.done ?? 0, d.failed ?? 0, d.cancelled ?? 0, d.issuedOrdinal ?? 0],
    );
    await settleRun(tx, deps, examId, runId);
  }
}

const rate = (x: number): number => Math.round(x * 100) / 100;

/**
 * Complete the run if nothing is pending (exactly once), otherwise emit a throttled cards.run_progress
 * (at most one per `progressEveryMs` per run, decided by the database so replicas never double up).
 */
export async function settleRun(tx: Tx, deps: Deps, examId: string, runId: string, progressEveryMs = deps.tuning.progressEveryMs): Promise<'completed' | 'progress' | 'none'> {
  const fin = await tx.query(
    `update card_runs set state = 'COMPLETED', completed_at = now()
      where run_id = $1 and state = 'RUNNING' and done + failed + cancelled >= total
      returning total, done, failed, cancelled, rate_ewma, (extract(epoch from (now() - created_at)) * 1000)::bigint as duration_ms`,
    [runId],
  );
  if (fin.rowCount) {
    const r = fin.rows[0]!;
    await emit(tx, {
      type: 'cards.run_progress',
      examId,
      payload: { runId, total: r.total - r.cancelled, done: r.done, failed: r.failed, ratePerSec: rate(r.rate_ewma), state: 'COMPLETED' },
    });
    await emit(tx, {
      type: 'cards.run_completed',
      examId,
      payload: { runId, total: r.total - r.cancelled, done: r.done, failed: r.failed, durationMs: Number(r.duration_ms) },
    });
    return 'completed';
  }
  const p = await tx.query(
    `update card_runs set
        rate_ewma = case
          when rate_at is null then 0
          when rate_ewma = 0 then (done - rate_done)::float8 / greatest(extract(epoch from (now() - rate_at)), 0.25)
          else 0.3 * ((done - rate_done)::float8 / greatest(extract(epoch from (now() - rate_at)), 0.25)) + 0.7 * rate_ewma end,
        rate_done = done, rate_at = now(), progress_at = now()
      where run_id = $1 and state in ('PLANNING','RUNNING')
        and (progress_at is null or progress_at <= now() - make_interval(secs => $2))
      returning total, done, failed, cancelled, rate_ewma`,
    [runId, progressEveryMs / 1000],
  );
  if (p.rowCount) {
    const r = p.rows[0]!;
    await emit(tx, {
      type: 'cards.run_progress',
      examId,
      payload: { runId, total: r.total - r.cancelled, done: r.done, failed: r.failed, ratePerSec: rate(r.rate_ewma), state: 'RUNNING' },
    });
    return 'progress';
  }
  return 'none';
}
