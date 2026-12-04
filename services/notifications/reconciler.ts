import { emit, uuidv5, withTx } from '@ph/kernel';
import { escalateMany, laneQueue, sendJobId } from './delivery';
import type { EscalationItem, NotifyDeps } from './delivery';
import { escalationPriority } from './ladder';
import type { Channel } from './ladder';
import { campaignsCompleted, escalations } from './metrics';
import { enqueueMany } from './outbox-bulk';

export interface ReconcileOptions {
  /** max deliveries moved per exam per call (a clock jump can make 100k+ due at once; they are drained over several ticks) */
  batch?: number;
  rounds?: number;
  /** also look for escalations whose next step never materialised (defence in depth; run less often) */
  sweep?: boolean;
  /** how long a failed channel may sit without its next step before the sweeper re-creates it (exam clock) */
  stallSec?: number;
}

export interface ReconcileReport {
  examId: string;
  at: string;
  timedOut: number;
  escalatedWhatsapp: number;
  escalatedInapp: number;
  swept: number;
  completed: string[];
}

interface DueRow {
  notification_id: string;
  channel: Channel;
  priority: number;
  campaign_id: string | null;
}

/**
 * The receipt reconciler. Deliveries that are still waiting for a receipt (RESERVED / SENT / UNKNOWN) after the channel's
 * receipt time-out (campaign parameter, else exam setting, else the default: SMS 120 s, WhatsApp 600 s - all on the EXAM
 * clock, so a clock jump makes them due) become NO_RECEIPT and are escalated to the NEXT channel only. SMS silently drops
 * messages: a dropped message never produces a receipt, so this loop is the only thing that ever finds it.
 *
 * Safe with several replicas and with SIGKILL: rows are claimed with FOR UPDATE SKIP LOCKED, the state change and the next
 * step commit in one transaction, and every step is itself idempotent (conditional UPDATE, deterministic job ids,
 * reserve-first sends).
 */
export async function reconcileExam(deps: NotifyDeps, examId: string, o: ReconcileOptions = {}): Promise<ReconcileReport> {
  const { pool, clock, cfg } = deps;
  const at = clock.now(examId).toISOString();
  const batch = o.batch ?? 1000;
  const report: ReconcileReport = { examId, at, timedOut: 0, escalatedWhatsapp: 0, escalatedInapp: 0, swept: 0, completed: [] };

  for (let round = 0; round < (o.rounds ?? 10); round++) {
    const n = await withTx(pool, async (tx) => {
      const due = await tx.query<DueRow>(
        `select d.notification_id, d.channel, n.priority, d.campaign_id
           from deliveries d
           join notifications n on n.id = d.notification_id
           left join campaigns c on c.id = d.campaign_id
           left join exam_settings s on s.exam_id = d.exam_id
          where d.exam_id = $1 and d.state in ('RESERVED','SENT','UNKNOWN')
            and coalesce(d.sent_at, d.reserved_at)
                <= $2::timestamptz - make_interval(secs => case d.channel
                       when 'SMS' then coalesce(c.sms_receipt_timeout_sec, s.sms_receipt_timeout_sec, $3)
                       else coalesce(c.wa_receipt_timeout_sec, s.wa_receipt_timeout_sec, $4) end)
          order by coalesce(d.sent_at, d.reserved_at)
          limit $5
          for update of d skip locked`,
        [examId, at, cfg.receiptTimeoutSec.SMS, cfg.receiptTimeoutSec.WHATSAPP, batch],
      );
      if (due.rows.length === 0) return 0;
      await tx.query(
        `update deliveries d set state = 'NO_RECEIPT', closed_at = $3::timestamptz,
                detail = case when d.detail is null then 'no receipt within the time-out' else d.detail || '; no receipt within the time-out' end
           from unnest($1::uuid[], $2::text[]) as u(nid, ch)
          where d.notification_id = u.nid and d.channel = u.ch and d.state in ('RESERVED','SENT','UNKNOWN')`,
        [due.rows.map((r) => r.notification_id), due.rows.map((r) => r.channel), at],
      );
      const items: EscalationItem[] = due.rows.map((r) => ({ id: r.notification_id, examId, campaignId: r.campaign_id, priority: r.priority, from: r.channel }));
      const esc = await escalateMany(tx, deps.queues, examId, items, at);
      report.escalatedWhatsapp += esc.whatsapp;
      report.escalatedInapp += esc.inapp;
      if (esc.whatsapp) escalations.inc({ to: 'WHATSAPP' }, esc.whatsapp);
      if (esc.inapp) escalations.inc({ to: 'INAPP' }, esc.inapp);
      return due.rows.length;
    });
    report.timedOut += n;
    if (n < batch) break;
  }

  if (o.sweep) report.swept = await sweepStalledEscalations(deps, examId, at, o.stallSec ?? 120);
  report.completed = await completeCampaigns(deps, examId, at);
  return report;
}

/**
 * Defence in depth: a notification whose previous channel failed / timed out long ago but that has no row on the next
 * channel (its escalation job was lost, dead-lettered, or the process died between steps that were not in one
 * transaction) gets its next step re-created. Idempotent: the job reserves before sending.
 */
export async function sweepStalledEscalations(deps: NotifyDeps, examId: string, atIso: string, stallSec: number): Promise<number> {
  const { pool } = deps;
  return withTx(pool, async (tx) => {
    const rows = (
      await tx.query<{ id: string; channel: Channel; priority: number; campaign_id: string | null }>(
        `select n.id, d.channel, n.priority, n.campaign_id
           from deliveries d join notifications n on n.id = d.notification_id
          where d.exam_id = $1 and d.state in ('NO_RECEIPT','FAILED') and d.channel in ('SMS','WHATSAPP') and n.state = 'PENDING'
            and d.closed_at <= $2::timestamptz - make_interval(secs => $3)
            and not exists (select 1 from deliveries x where x.notification_id = d.notification_id
                               and x.channel = case d.channel when 'SMS' then 'WHATSAPP' else 'INAPP' end)
          limit 500`,
        [examId, atIso, stallSec],
      )
    ).rows;
    if (rows.length === 0) return 0;
    const generation = Math.floor(Date.parse(atIso) / 1000 / Math.max(stallSec, 1)); // one re-creation per stall period
    const wa = rows.filter((r) => r.channel === 'SMS');
    if (wa.length)
      await enqueueMany(
        tx,
        deps.queues.jobsNotifyWhatsapp,
        examId,
        wa.map((r) => ({ id: sendJobId(r.id, 'WHATSAPP', generation), payload: { notificationId: r.id, channel: 'WHATSAPP', attempt: 0 }, priority: escalationPriority(r.priority) })),
      );
    const inapp = rows.filter((r) => r.channel === 'WHATSAPP');
    if (inapp.length) await escalateMany(tx, deps.queues, examId, inapp.map((r) => ({ id: r.id, examId, campaignId: r.campaign_id, priority: r.priority, from: 'WHATSAPP' as Channel })), atIso);
    return rows.length;
  });
}

/**
 * Completes campaigns whose every target is reached and emits campaign.completed ONCE.
 * The campaign row lock (FOR NO KEY UPDATE) is the coordination point with the planner and with late result pages:
 * statements after the lock see everything committed before it, and a top-up arriving later simply re-opens the campaign
 * (without a second event: completion_emitted_at is set by the same conditional UPDATE that emits).
 */
export async function completeCampaigns(deps: NotifyDeps, examId: string, atIso: string, onlyCampaignId?: string): Promise<string[]> {
  const { pool, cfg } = deps;
  const ids = onlyCampaignId
    ? [onlyCampaignId]
    : (await pool.query<{ id: string }>(`select id from campaigns where exam_id = $1 and state = 'ACTIVE' and planning_done_at is not null`, [examId])).rows.map((r) => r.id);
  const done: string[] = [];
  for (const id of ids) {
    const ok = await withTx(pool, async (tx) => {
      const c = (
        await tx.query<{ kind: string | null; published_at: Date; expected_rows: number | null; rows_seen: number; state: string; planning_done_at: Date | null }>(
          `select kind, published_at, expected_rows, rows_seen, state, planning_done_at from campaigns where id = $1 for no key update`,
          [id],
        )
      ).rows[0];
      if (!c || c.state !== 'ACTIVE' || !c.planning_done_at) return false;
      // pages of the revision that are still on their way (or the grace period has not passed) keep the campaign open
      const graceOver = Date.parse(atIso) >= c.published_at.getTime() + cfg.rowsGraceSec * 1000;
      if (c.expected_rows !== null && c.rows_seen < c.expected_rows && !graceOver) return false;
      if ((await tx.query(`select 1 from campaign_targets where campaign_id = $1 and not planned limit 1`, [id])).rowCount) return false;
      if ((await tx.query(`select 1 from notifications where campaign_id = $1 and state = 'PENDING' limit 1`, [id])).rowCount) return false;
      await tx.query(`update campaigns set state = 'COMPLETE', completed_at = $2::timestamptz where id = $1`, [id, atIso]);
      const first = await tx.query(`update campaigns set completion_emitted_at = $2::timestamptz where id = $1 and completion_emitted_at is null returning id`, [id, atIso]);
      if (first.rowCount) {
        const byChannel: Record<string, number> = {};
        for (const r of (await tx.query<{ ch: string; n: number }>(`select reached_channel as ch, count(*)::int as n from notifications where campaign_id = $1 and state = 'REACHED' group by 1`, [id])).rows) byChannel[r.ch] = r.n;
        const targets = Object.values(byChannel).reduce((a, b) => a + b, 0);
        const fb = (await tx.query<{ n: number }>(`select count(distinct notification_id)::int as n from deliveries where campaign_id = $1 and fallback`, [id])).rows[0]!.n;
        await emit(tx, {
          type: 'campaign.completed',
          examId,
          payload: { campaignId: id, kind: c.kind ?? 'RESULT', targets, byChannel, fallbacks: fb, durationMs: Math.max(0, Date.parse(atIso) - c.published_at.getTime()) },
          key: id,
        });
      }
      return true;
    });
    if (ok) {
      done.push(id);
      campaignsCompleted.inc();
    }
  }
  return done;
}

/** Exams that have anything for the reconciler to look at (stalled escalations only on sweep ticks: they need a wider scan). */
export async function examsWithOpenWork(deps: NotifyDeps, includeStalled = false): Promise<string[]> {
  const r = await deps.pool.query<{ exam_id: string }>(
    `select exam_id from deliveries where state in ('RESERVED','SENT','UNKNOWN') group by exam_id
     union select exam_id from campaigns where state = 'ACTIVE'
     ${includeStalled ? `union select exam_id from deliveries where state in ('NO_RECEIPT','FAILED') and channel <> 'INAPP' group by exam_id` : ''}`,
  );
  return r.rows.map((x) => x.exam_id);
}

export async function reconcileAll(deps: NotifyDeps, o: ReconcileOptions = {}): Promise<ReconcileReport[]> {
  const out: ReconcileReport[] = [];
  for (const examId of await examsWithOpenWork(deps, o.sweep)) out.push(await reconcileExam(deps, examId, o));
  return out;
}

/**
 * Operator repair for a lost send job: re-creates the job of notifications that were planned but never attempted on
 * any channel (no delivery row at all). New job ids (generation), so the outbox does not swallow them; harmless if the
 * original job is still queued because the send reserves before it sends.
 */
export async function requeueUnsent(deps: NotifyDeps, campaignId: string, limit = 5000): Promise<number> {
  const { pool, clock } = deps;
  const c = (await pool.query<{ exam_id: string }>(`select exam_id from campaigns where id = $1`, [campaignId])).rows[0];
  if (!c) return 0;
  const gen = Math.floor(clock.nowMs(c.exam_id) / 1000);
  return withTx(pool, async (tx) => {
    const rows = (
      await tx.query<{ id: string; planned_channel: 'SMS' | 'WHATSAPP'; priority: number }>(
        `select n.id, n.planned_channel, n.priority from notifications n
          where n.campaign_id = $1 and n.state = 'PENDING' and not exists (select 1 from deliveries d where d.notification_id = n.id)
          limit $2`,
        [campaignId, limit],
      )
    ).rows;
    for (const lane of ['SMS', 'WHATSAPP'] as const) {
      const mine = rows.filter((r) => r.planned_channel === lane);
      await enqueueMany(
        tx,
        laneQueue(deps.queues, lane),
        c.exam_id,
        mine.map((r) => ({ id: uuidv5(`send:${r.id}:${lane}:r${gen}`), payload: { notificationId: r.id, channel: lane, attempt: 0 }, priority: r.priority })),
      );
    }
    return rows.length;
  });
}
