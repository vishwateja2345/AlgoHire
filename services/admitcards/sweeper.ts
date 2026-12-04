import { QUEUES, JOBS_EXCHANGE } from '@ph/contracts';
import { chunk, enqueue, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import type { Deps } from './config';
import { settleRun } from './runs';

/**
 * The sweeper (one replica at a time, every 5 s) is the safety net behind the message broker:
 *  - runs:      completes a run whose last transition somehow did not (belt and braces), emits the throttled progress
 *               heartbeat, and resumes a planner that went silent (its message was lost, its worker died for good)
 *  - cards:     re-enqueues render jobs for QUEUED cards whose job is lost (dead-lettered, purged queue, broker restart
 *               without the message...)
 *
 * It must not turn a healthy 9-lakh backlog into 9 lakh duplicate jobs. A QUEUED card is only swept when it is older
 * than `sweepAgeMs`, has no recent attempt, AND there is evidence its job is gone rather than merely waiting:
 *   - urgent cards      (a replacement must render within seconds; if it did not, re-send it)
 *   - behind the frontier: the run already issued cards `frontierSlack` ordinals beyond it, so FIFO processing has
 *                       passed it by - its chunk was lost mid-run
 *   - the render queue is empty (nothing waiting anywhere, yet cards are QUEUED) - they are orphans
 *   - enqueued more than `orphanAfterMs` ago (last-resort bound, whatever the heuristics say)
 * and never while this service's own outbox still holds unpublished render jobs (the relay is just behind).
 * Duplicates that do slip through are harmless: the conditional UPDATE in the render job issues each card once.
 */

export interface SweepResult {
  runsSettled: number;
  plannersResumed: number;
  cardsRequeued: number;
  jobs: number;
  skipped?: 'outbox-backlog' | 'queue-unknown';
}

interface Picked {
  exam_id: string;
  candidate_id: string;
  version: number;
  run_id: string | null;
  ordinal: number | null;
  urgent: boolean;
}

const BASE_PICK = `
  with pick as (
    select k.exam_id, k.candidate_id, k.version
      from cards k
     where k.status = 'QUEUED' and k.failed_at is null
       and k.enqueued_at < now() - make_interval(secs => $1)
       and (k.attempted_at is null or k.attempted_at < now() - make_interval(secs => $2))
       and ($3::text is null or k.exam_id = $3)
       and /*PRED*/
     order by /*ORDER*/
     limit $4
       for update of k skip locked)
  update cards c set enqueued_at = now()
    from pick p where c.exam_id = p.exam_id and c.candidate_id = p.candidate_id and c.version = p.version
  returning c.exam_id, c.candidate_id, c.version, c.run_id, c.ordinal, c.urgent`;

const pickSql = (pred: string, order: string): string => BASE_PICK.replace('/*PRED*/', pred).replace('/*ORDER*/', order);

export async function sweepOnce(deps: Deps, opts: { examId?: string; force?: boolean } = {}): Promise<SweepResult> {
  const res: SweepResult = { runsSettled: 0, plannersResumed: 0, cardsRequeued: 0, jobs: 0 };
  const exam = opts.examId ?? null;

  // ---- runs: completion safety net, progress heartbeat, stalled planners
  const open = await deps.pool.query(
    `select run_id, exam_id, state from card_runs where state <> 'COMPLETED' and ($1::text is null or exam_id = $1) order by created_at limit 200`,
    [exam],
  );
  for (const r of open.rows) {
    await withTx(deps.pool, async (tx) => {
      if (r.state === 'PLANNING') {
        const stalled = await tx.query(
          `update card_runs set plan_heartbeat_at = now() where run_id = $1 and state = 'PLANNING' and plan_heartbeat_at < now() - make_interval(secs => $2) returning run_id`,
          [r.run_id, deps.tuning.planStallMs / 1000],
        );
        if (stalled.rowCount) {
          await enqueue(tx, { queue: QUEUES.jobsCardsPlan, examId: r.exam_id, payload: { runId: r.run_id }, key: r.run_id });
          res.plannersResumed++;
        }
      }
      // the sweeper's heartbeat is slower than the render path's progress events: it only keeps lookups fresh while nothing renders
      if ((await settleRun(tx, deps, r.exam_id, r.run_id, Math.max(deps.tuning.progressEveryMs, 10_000))) !== 'none') res.runsSettled++;
    });
  }

  // ---- cards whose render job is lost
  if (!opts.force) {
    const backlog = await deps.pool.query(`select 1 from outbox where published_at is null and exchange = $1 and routing_key = $2 limit 1`, [JOBS_EXCHANGE, QUEUES.jobsCardsRender.name]);
    if (backlog.rowCount) return { ...res, skipped: 'outbox-backlog' };
  }
  const q = opts.force ? { messages: 0, consumers: 1 } : await deps.signals?.renderQueue?.().catch(() => null);
  const idle = q != null && q.messages === 0;

  const budget = deps.tuning.sweepMaxChunks * deps.tuning.chunkSize;
  const picked: Picked[] = [];
  // Re-stamping (enqueued_at = now) and queueing the replacement jobs share ONE transaction: a card is never marked
  // "recently enqueued" without its job reaching the outbox.
  const tx = await deps.pool.connect();
  try {
    await tx.query('begin');
    const pick = async (pred: string, order: string, params: unknown[] = []): Promise<void> => {
      const left = budget - picked.length;
      if (left <= 0) return;
      const r = await tx.query<Picked>(pickSql(pred, order), [deps.tuning.sweepAgeMs / 1000, deps.tuning.attemptRecentMs / 1000, exam, left, ...params]);
      picked.push(...r.rows);
    };
    // 1. urgent replacements that did not render quickly
    await pick(`k.urgent`, `k.enqueued_at`);
    // 2. cards the run has already passed by
    const runs = await tx.query(`select run_id, max_issued_ordinal from card_runs where state <> 'COMPLETED' and max_issued_ordinal > $2 and ($1::text is null or exam_id = $1)`, [exam, deps.tuning.frontierSlack]);
    for (const r of runs.rows) {
      await pick(`k.run_id = $5 and k.ordinal < $6`, `k.ordinal`, [r.run_id, (r.max_issued_ordinal as number) - deps.tuning.frontierSlack]);
    }
    // 3. nothing is waiting in the queue, yet cards are QUEUED: orphans.   4. very old, whatever the heuristics say.
    if (idle || opts.force) await pick(`true`, `k.enqueued_at`);
    else await pick(`k.enqueued_at < now() - make_interval(secs => $5)`, `k.enqueued_at`, [deps.tuning.orphanAfterMs / 1000]);

    if (picked.length) await enqueueJobs(tx, picked, deps, res);
    await tx.query('commit');
  } catch (e) {
    await tx.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    tx.release();
  }
  res.cardsRequeued = picked.length;
  return res;
}

async function enqueueJobs(tx: Tx, picked: Picked[], deps: Deps, res: SweepResult): Promise<void> {
  // urgent cards: top priority; bulk run cards in ordinal order: bulk priority. One job per chunk of cards of one exam.
  const groups = new Map<string, Picked[]>();
  for (const p of picked) {
    const key = `${p.exam_id}\u0000${p.urgent ? 'U' : 'B'}`;
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
  }
  for (const [key, rows] of groups) {
    const [examId, kind] = key.split('\u0000') as [string, 'U' | 'B'];
    rows.sort((a, b) => (a.run_id ?? '').localeCompare(b.run_id ?? '') || (a.ordinal ?? 0) - (b.ordinal ?? 0));
    for (const part of chunk(rows, deps.tuning.chunkSize)) {
      await enqueue(tx, {
        queue: QUEUES.jobsCardsRender,
        examId,
        payload: { runId: kind === 'B' ? (part[0]!.run_id ?? null) : null, urgent: kind === 'U', items: part.map((p) => ({ candidateId: p.candidate_id, version: p.version })) },
        priority: kind === 'U' ? 9 : 1,
      });
      res.jobs++;
    }
  }
}
