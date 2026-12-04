import { withTx } from '@ph/kernel';
import type { Deps } from './config';
import { lockForDecision } from './locks';
import { startRun } from './planner';
import { reconcile } from './reissue';
import { sweepOnce } from './sweeper';

export interface HealResult {
  /** the new run (kind HEAL) that plans candidates who have no card */
  runId: string;
  alreadyPlanning: boolean;
  /** cards that had permanently failed and were replaced by fresh ones */
  replacedFailed: number;
  /** QUEUED cards whose job may have been lost and were re-queued right away */
  requeued: number;
}

/**
 * Operator heal ("the run looks stuck / has failures"). Safe to repeat, loses nothing:
 *  1. cards parked as permanently failed (bad photo, missing centre data...) are replaced by fresh QUEUED cards - never reset
 *     in place, so run counters and history stay truthful;
 *  2. every QUEUED card whose job may have been lost is re-queued immediately (the sweeper's age/gating rules are skipped);
 *  3. a new HEAL run plans cards for any candidate who is entitled to one and has none.
 */
export async function healRun(deps: Deps, examId: string, healedRunId: string, requestedBy: string | null): Promise<HealResult> {
  const failed = await deps.pool.query(`select candidate_id from cards where exam_id = $1 and status = 'QUEUED' and failed_at is not null order by candidate_id limit 5000`, [examId]);
  for (let i = 0; i < failed.rows.length; i += 500) {
    const ids = failed.rows.slice(i, i + 500).map((r) => r.candidate_id as string);
    await withTx(deps.pool, async (tx) => {
      await lockForDecision(tx, examId, ids);
      await reconcile(tx, deps, examId, ids, { optsFor: () => ({ force: 'REISSUED' }) });
    });
  }
  const swept = await sweepOnce(deps, { examId, force: true });
  const run = await startRun(deps, examId, 'HEAL', requestedBy, healedRunId);
  return { runId: run.runId, alreadyPlanning: !run.created, replacedFailed: failed.rowCount ?? 0, requeued: swept.cardsRequeued };
}
