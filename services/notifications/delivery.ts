import { z } from 'zod';
import type { QueueDef } from '@ph/contracts';
import { uuidv5, withTx } from '@ph/kernel';
import type { Clock, Logger, Pool, Queryable } from '@ph/kernel';
import { bucketParams } from './config';
import type { NotifyConfig } from './config';
import { escalationPriority, isVendorChannel, nextChannel } from './ladder';
import type { Channel, VendorChannel } from './ladder';
import { enqueueMany } from './outbox-bulk';
import type { Limiter } from './limiter';
import type { VendorClient, VendorOutcome } from './vendor';

export interface NotifyQueues {
  jobsNotifyPlan: QueueDef;
  jobsNotifySms: QueueDef;
  jobsNotifyWhatsapp: QueueDef;
}

export interface NotifyDeps {
  pool: Pool;
  clock: Clock;
  cfg: NotifyConfig;
  vendors: Record<VendorChannel, VendorClient>;
  limiter: Limiter;
  log: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
  queues: NotifyQueues;
  /**
   * Fault-injection points: production leaves this undefined. The property test throws here to model the process dying
   * right after the reservation (the vendor is never called) or right after the vendor answered (the outcome is never recorded).
   */
  crash?: (point: 'after_reserve' | 'before_record') => void;
}

export const SendJob = z.object({ notificationId: z.string().uuid(), channel: z.enum(['SMS', 'WHATSAPP']), attempt: z.number().int().min(0).default(0) });
export type SendJob = z.infer<typeof SendJob>;

export const clientRefOf = (notificationId: string, channel: Channel): string => `${notificationId}:${channel}`;
export function parseClientRef(ref: string): { notificationId: string; channel: VendorChannel } | null {
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(SMS|WHATSAPP)$/.exec(ref);
  return m ? { notificationId: m[1]!, channel: m[2] as VendorChannel } : null;
}
/** Deterministic job id: enqueueing the same (notification, channel) twice is a no-op while the outbox row exists. */
export const sendJobId = (notificationId: string, channel: Channel, generation = 0): string => uuidv5(`send:${notificationId}:${channel}${generation ? `:g${generation}` : ''}`);

export const laneQueue = (q: NotifyQueues, channel: VendorChannel): QueueDef => (channel === 'SMS' ? q.jobsNotifySms : q.jobsNotifyWhatsapp);

/** Phone numbers are 10-15 digits with an optional leading +; anything else cannot be sent to. */
export function normalisePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/[\s()-]/g, '');
  return /^\+?\d{10,15}$/.test(s) ? s : null;
}

export interface NotificationRef {
  id: string;
  examId: string;
  campaignId: string | null;
  priority: number;
}

/* ------------------------------------------------------------------------------------------ reach + escalation */

/** First reach wins; later receipts on other channels do not change who reached the candidate first. */
export async function markReached(db: Queryable, notificationId: string, channel: Channel, atIso: string): Promise<boolean> {
  const r = await db.query(`update notifications set state = 'REACHED', reached_at = $3::timestamptz, reached_channel = $2 where id = $1 and state = 'PENDING'`, [notificationId, channel, atIso]);
  return (r.rowCount ?? 0) > 0;
}

export interface EscalationItem extends NotificationRef {
  from: Channel;
}

/**
 * Moves notifications one step down the ladder (SMS -> WHATSAPP -> INAPP). Must run in the SAME transaction that moved
 * the previous delivery to FAILED / NO_RECEIPT, so "this channel gave up" and "the next step exists" commit together.
 *  - notifications that are already reached (a late receipt on another channel) are not escalated: no money spent
 *  - WHATSAPP: a send job (deterministic id; the job itself reserves, so two escalations still make one send)
 *  - INAPP: the guaranteed last resort; the delivery row IS the delivery, the notification becomes reached immediately
 */
export async function escalateMany(db: Queryable, queues: NotifyQueues, examId: string, items: EscalationItem[], atIso: string): Promise<{ whatsapp: number; inapp: number; skipped: number }> {
  if (items.length === 0) return { whatsapp: 0, inapp: 0, skipped: 0 };
  const pending = new Set<string>((await db.query<{ id: string }>(`select id from notifications where id = any($1::uuid[]) and state = 'PENDING'`, [items.map((i) => i.id)])).rows.map((r) => r.id));
  const toWhatsapp: EscalationItem[] = [];
  const toInapp: EscalationItem[] = [];
  let skipped = 0;
  for (const it of items) {
    const next = nextChannel(it.from);
    if (!pending.has(it.id) || !next) skipped++;
    else if (next === 'WHATSAPP') toWhatsapp.push(it);
    else if (next === 'INAPP') toInapp.push(it);
    else skipped++;
  }
  if (toWhatsapp.length)
    await enqueueMany(
      db,
      queues.jobsNotifyWhatsapp,
      examId,
      toWhatsapp.map((it) => ({ id: sendJobId(it.id, 'WHATSAPP'), payload: { notificationId: it.id, channel: 'WHATSAPP', attempt: 0 }, priority: escalationPriority(it.priority) })),
    );
  if (toInapp.length) {
    await db.query(
      `insert into deliveries (notification_id, channel, exam_id, campaign_id, state, fallback, attempts, reserved_at, sent_at, receipt_at, detail)
       select u.id, 'INAPP', $1, u.campaign_id, 'DELIVERED', true, 1, $2::timestamptz, $2::timestamptz, $2::timestamptz, 'in-app inbox (last resort)'
       from unnest($3::uuid[], $4::uuid[]) as u(id, campaign_id)
       on conflict (notification_id, channel) do nothing`,
      [examId, atIso, toInapp.map((i) => i.id), toInapp.map((i) => i.campaignId)],
    );
    await db.query(
      `update notifications set state = 'REACHED', reached_at = $2::timestamptz, reached_channel = 'INAPP' where id = any($1::uuid[]) and state = 'PENDING'`,
      [toInapp.map((i) => i.id), atIso],
    );
  }
  return { whatsapp: toWhatsapp.length, inapp: toInapp.length, skipped };
}

/* ------------------------------------------------------------------------------------------------- send protocol */

export type SendResult =
  | { status: 'SKIPPED'; reason: 'missing' | 'not_pending' | 'already_attempted' | 'superseded' }
  | { status: 'SENT'; vendorMsgId: string }
  | { status: 'UNKNOWN'; detail: string }
  | { status: 'REQUEUED'; reason: 'no_token' | 'vendor_rejected'; delayMs: number }
  | { status: 'ESCALATED'; reason: 'no_contact' | 'vendor_failed'; to: Channel | null };

export interface SendHooks {
  /** schedule the same job again after delayMs (production: publish to the queue's retry tier; the job keeps its identity) */
  requeue(job: SendJob, delayMs: number, priority: number): Promise<void>;
}

interface SendRow {
  id: string;
  exam_id: string;
  candidate_id: string | null;
  kind: string;
  campaign_id: string | null;
  planned_channel: string;
  priority: number;
  payload: { text?: string; to?: string; version?: number };
  state: string;
  phone: string | null;
  camp_sms_rate: number | null;
  camp_wa_rate: number | null;
  delivery_state: string | null;
  latest_card_version: number | null;
}

/** A requeued job comes back after the vendor's own hint / the lane pause, never later than this (the shared circuit breaker, not a per-message ladder, paces recovery). */
const MAX_REQUEUE_MS = 20_000;
const MIN_REQUEUE_MS = 1_000; // the smallest kernel retry tier

/**
 * One send, with the guarantee "at most one accepted send per (notification, channel)" however many times this job is
 * delivered, retried, interleaved with itself on another replica, or crashes half-way:
 *
 *   0. read: nothing to do if the notification is already reached / superseded or this channel was already attempted
 *   1. token from the shared bucket (no token -> requeue with a delay; the vendor is NOT called)
 *   2. RESERVE FIRST: INSERT deliveries(RESERVED) ON CONFLICT DO NOTHING. If the row exists the message was already
 *      attempted -> never send again on this channel. (Only a REJECTED row - the vendor refused it - may be re-reserved.)
 *   3. call the vendor with clientRef '<notificationId>:<channel>'
 *   4. record the outcome with conditional UPDATEs: 202 -> SENT; 429/503/refused -> REJECTED + requeue (nothing was
 *      accepted, so a later retry cannot duplicate); other 4xx -> FAILED + escalate; ambiguous (timeout/reset/crash after
 *      the call) -> UNKNOWN / left RESERVED and NEVER retried on this channel: the receipt reconciler decides.
 */
export async function runSendJob(deps: NotifyDeps, job: SendJob, hooks: SendHooks): Promise<SendResult> {
  const { pool, clock, cfg } = deps;
  const lane = job.channel;

  const row = (
    await pool.query<SendRow>(
      `select n.id, n.exam_id, n.candidate_id, n.kind, n.campaign_id, n.planned_channel, n.priority, n.payload, n.state,
              c.phone, camp.sms_rate_per_sec as camp_sms_rate, camp.wa_rate_per_sec as camp_wa_rate, d.state as delivery_state,
              cv.latest_version as latest_card_version
         from notifications n
         left join contacts c on c.exam_id = n.exam_id and c.candidate_id = n.candidate_id
         left join campaigns camp on camp.id = n.campaign_id
         left join deliveries d on d.notification_id = n.id and d.channel = $2
         left join card_versions cv on cv.exam_id = n.exam_id and cv.candidate_id = n.candidate_id and n.kind in ('CARD_REISSUED','CARD_READY')
        where n.id = $1`,
      [job.notificationId, lane],
    )
  ).rows[0];
  if (!row) return { status: 'SKIPPED', reason: 'missing' };
  if (row.state !== 'PENDING') return { status: 'SKIPPED', reason: 'not_pending' };
  if (row.delivery_state !== null && row.delivery_state !== 'REJECTED') return { status: 'SKIPPED', reason: 'already_attempted' };
  if (row.latest_card_version !== null && typeof row.payload.version === 'number' && row.latest_card_version > row.payload.version) {
    await pool.query(`update notifications set state = 'SUPPRESSED' where id = $1 and state = 'PENDING'`, [row.id]);
    return { status: 'SKIPPED', reason: 'superseded' };
  }

  const ref: NotificationRef = { id: row.id, examId: row.exam_id, campaignId: row.campaign_id, priority: row.priority };
  const fallback = row.planned_channel !== lane;
  const to = normalisePhone(row.payload.to ?? row.phone);

  if (!to) {
    // no address on this channel: record the attempt as FAILED (one row per channel, as always) and move on
    const at = clock.now(ref.examId).toISOString();
    return withTx(pool, async (tx) => {
      const r = await reserve(tx, ref, lane, fallback, at, 'FAILED', 'no contact number');
      if (!r) return { status: 'SKIPPED', reason: 'already_attempted' } as SendResult;
      const esc = await escalateMany(tx, deps.queues, ref.examId, [{ ...ref, from: lane }], at);
      return { status: 'ESCALATED', reason: 'no_contact', to: esc.whatsapp ? 'WHATSAPP' : esc.inapp ? 'INAPP' : null } as SendResult;
    });
  }

  // 1. token ------------------------------------------------------------------------------------------------
  const cap = (lane === 'SMS' ? row.camp_sms_rate : row.camp_wa_rate) ?? cfg.capPerSec[lane];
  const { rate, burst } = bucketParams(cap, cfg.bucketFactor[lane]);
  const token = await deps.limiter.acquire(lane, { ratePerSec: rate, burst, priority: row.priority, maxWaitMs: cfg.maxTokenWaitMs });
  if (!token.ok) {
    const delayMs = Math.min(Math.max(token.retryAfterMs, MIN_REQUEUE_MS), MAX_REQUEUE_MS);
    await hooks.requeue({ ...job, attempt: job.attempt }, delayMs, row.priority);
    return { status: 'REQUEUED', reason: 'no_token', delayMs };
  }

  // 2. reserve first ----------------------------------------------------------------------------------------
  const attemptAt = clock.now(ref.examId).toISOString(); // the instant the token was granted: what NOTIF-4 measures
  const reserved = await reserve(pool, ref, lane, fallback, attemptAt, 'RESERVED', null);
  if (!reserved) return { status: 'SKIPPED', reason: 'already_attempted' };
  deps.crash?.('after_reserve');

  // 3. the vendor call --------------------------------------------------------------------------------------
  let outcome: VendorOutcome;
  try {
    outcome = await deps.vendors[lane].send({ to, text: row.payload.text ?? '', clientRef: clientRefOf(ref.id, lane), examId: ref.examId });
  } catch (e) {
    outcome = { kind: 'AMBIGUOUS', detail: e instanceof Error ? e.message : 'vendor client threw' };
  }
  deps.crash?.('before_record');

  // 4. record the outcome (all conditional on the row still being in the state we left it in) ------------------
  switch (outcome.kind) {
    case 'ACCEPTED': {
      await recordAccepted(pool, ref.id, lane, outcome.vendorMsgId, attemptAt);
      await deps.limiter.recordSuccess(lane);
      return { status: 'SENT', vendorMsgId: outcome.vendorMsgId };
    }
    case 'AMBIGUOUS': {
      await pool.query(
        `update deliveries set sent_at = coalesce(sent_at, $3::timestamptz), detail = $4,
                               state = case when state = 'RESERVED' then 'UNKNOWN' else state end
          where notification_id = $1 and channel = $2`,
        [ref.id, lane, attemptAt, outcome.detail],
      );
      return { status: 'UNKNOWN', detail: outcome.detail };
    }
    case 'REJECTED': {
      await pool.query(
        `update deliveries set state = 'REJECTED', rejections = rejections + 1, detail = $3 where notification_id = $1 and channel = $2 and state = 'RESERVED'`,
        [ref.id, lane, outcome.detail],
      );
      const pauseMs = await deps.limiter.recordRejection(lane, outcome.reason, outcome.retryAfterMs);
      const delayMs = Math.min(Math.max(outcome.retryAfterMs, pauseMs, MIN_REQUEUE_MS), MAX_REQUEUE_MS);
      await hooks.requeue({ ...job, attempt: job.attempt + 1 }, delayMs, row.priority);
      return { status: 'REQUEUED', reason: 'vendor_rejected', delayMs };
    }
    case 'FAILED': {
      return withTx(pool, async (tx) => {
        const upd = await tx.query(
          `update deliveries set state = 'FAILED', sent_at = coalesce(sent_at, $3::timestamptz), receipt_at = $3::timestamptz, closed_at = $3::timestamptz, detail = $4
            where notification_id = $1 and channel = $2 and state = 'RESERVED'`,
          [ref.id, lane, attemptAt, outcome.detail],
        );
        if ((upd.rowCount ?? 0) === 0) return { status: 'ESCALATED', reason: 'vendor_failed', to: null } as SendResult;
        const esc = await escalateMany(tx, deps.queues, ref.examId, [{ ...ref, from: lane }], attemptAt);
        return { status: 'ESCALATED', reason: 'vendor_failed', to: esc.whatsapp ? 'WHATSAPP' : esc.inapp ? 'INAPP' : null } as SendResult;
      });
    }
  }
}

const isVendorIdViolation = (e: unknown): boolean => (e as { code?: string; constraint?: string })?.code === '23505' && (e as { constraint?: string }).constraint === 'deliveries_vendor_msg_uq';

/**
 * 202 -> SENT. The vendor's message id is stored for traceability but is NOT our identity (the clientRef is): if the vendor
 * answers with an id that another delivery of this channel already holds (a vendor that collapses look-alike messages, a
 * replayed id) the id is stored suffixed with our notification id and the row says so. The send is still recorded - a
 * unique-violation here would otherwise leave the row RESERVED after the vendor accepted. A collapsed message gets no
 * receipt of its own, so the reconciler escalates it like any other silent loss.
 */
async function recordAccepted(db: Pool, notificationId: string, lane: VendorChannel, vendorMsgId: string, attemptAt: string): Promise<void> {
  const sql = `
    with clash as (select exists (select 1 from deliveries x where x.channel = $2 and x.vendor_msg_id = $3 and x.notification_id <> $1::uuid) as yes)
    update deliveries d set
        vendor_msg_id = coalesce(d.vendor_msg_id, case when (select yes from clash) then $3 || '#' || ($1::uuid)::text else $3 end),
        detail = case when (select yes from clash) then 'vendor reused message id ' || $3 else d.detail end,
        sent_at = coalesce(d.sent_at, $4::timestamptz),
        state = case when d.state = 'RESERVED' then 'SENT' else d.state end
      where d.notification_id = $1::uuid and d.channel = $2`;
  try {
    await db.query(sql, [notificationId, lane, vendorMsgId, attemptAt]);
  } catch (e) {
    if (!isVendorIdViolation(e)) throw e;
    // another worker took the id between the check and the write: use the id that is unique by construction
    await db.query(sql, [notificationId, lane, `${vendorMsgId}#${notificationId}`, attemptAt]);
  }
}

/**
 * INSERT ... ON CONFLICT: the unique (notification, channel) row is the "already attempted" marker. Returns the attempt number, or null.
 * sent_at stays null here: it is set only when the vendor was actually called (it is what NOTIF-4 counts); a no-contact FAILED row never was.
 */
async function reserve(db: Queryable, n: NotificationRef, channel: VendorChannel, fallback: boolean, atIso: string, state: 'RESERVED' | 'FAILED', detail: string | null): Promise<number | null> {
  const r = await db.query<{ attempts: number }>(
    `insert into deliveries (notification_id, channel, exam_id, campaign_id, state, attempts, fallback, reserved_at, sent_at, receipt_at, closed_at, detail)
     values ($1, $2, $3, $4, $5::text, 1, $6, $7::timestamptz, null, case when $5::text = 'FAILED' then $7::timestamptz end,
             case when $5::text = 'FAILED' then $7::timestamptz end, $8)
     on conflict (notification_id, channel) do update
        set state = excluded.state, attempts = deliveries.attempts + 1, reserved_at = excluded.reserved_at, sent_at = excluded.sent_at,
            receipt_at = excluded.receipt_at, closed_at = excluded.closed_at, detail = excluded.detail
      where deliveries.state = 'REJECTED'
     returning attempts`,
    [n.id, channel, n.examId, n.campaignId, state, fallback, atIso, detail],
  );
  return r.rows[0]?.attempts ?? null;
}

/* ----------------------------------------------------------------------------------------------------- receipts */

export const ReceiptBody = z.object({
  messageId: z.string().min(1),
  clientRef: z.string().min(1),
  status: z.enum(['DELIVERED', 'FAILED']),
  at: z.string().optional(),
});
export type ReceiptBody = z.infer<typeof ReceiptBody>;
export type ReceiptResult = 'APPLIED' | 'DUPLICATE' | 'IGNORED' | 'UNKNOWN';

/**
 * A vendor delivery receipt. Idempotent and order-tolerant:
 *  - matched by clientRef (or the vendor message id), so a receipt that overtakes the SENT bookkeeping still lands
 *  - DELIVERED: RESERVED/SENT/UNKNOWN/NO_RECEIPT -> DELIVERED (a late receipt still counts: the message DID arrive)
 *  - FAILED: RESERVED/SENT/UNKNOWN -> FAILED and escalates IMMEDIATELY in the same transaction
 *  - duplicates, contradictory late receipts and receipts for unknown references change nothing
 */
export async function applyReceipt(deps: NotifyDeps, route: VendorChannel, r: ReceiptBody): Promise<ReceiptResult> {
  const { pool, clock } = deps;
  let nid: string;
  const parsed = parseClientRef(r.clientRef);
  if (parsed) {
    if (parsed.channel !== route) return 'IGNORED';
    nid = parsed.notificationId;
  } else {
    const byVendorId = await pool.query<{ notification_id: string }>(`select notification_id from deliveries where channel = $1 and vendor_msg_id = $2`, [route, r.messageId]);
    if (!byVendorId.rows[0]) return 'UNKNOWN';
    nid = byVendorId.rows[0].notification_id;
  }
  const meta = (await pool.query<{ exam_id: string; campaign_id: string | null; priority: number }>(`select exam_id, campaign_id, priority from notifications where id = $1`, [nid])).rows[0];
  if (!meta) return 'UNKNOWN';
  const at = clock.now(meta.exam_id).toISOString();
  const ref: NotificationRef = { id: nid, examId: meta.exam_id, campaignId: meta.campaign_id, priority: meta.priority };

  // The receipt is matched by clientRef; the vendor's message id is only recorded when it is not already another delivery's.
  const apply = (recordVendorId: boolean) =>
    withTx(pool, async (tx) => {
      const cur = (await tx.query<{ state: string }>(`select state from deliveries where notification_id = $1 and channel = $2 for update`, [nid, route])).rows[0];
      if (!cur) return 'UNKNOWN' as ReceiptResult;
      const vendorId = recordVendorId ? r.messageId : null;
      if (r.status === 'DELIVERED') {
        if (cur.state === 'DELIVERED') return 'DUPLICATE' as ReceiptResult;
        if (!['RESERVED', 'SENT', 'UNKNOWN', 'NO_RECEIPT'].includes(cur.state)) return 'IGNORED' as ReceiptResult;
        await tx.query(
          `update deliveries set state = 'DELIVERED', receipt_at = $3::timestamptz, sent_at = coalesce(sent_at, reserved_at, $3::timestamptz),
                  vendor_msg_id = coalesce(vendor_msg_id, case when $4::text is not null and not exists (select 1 from deliveries x where x.channel = $2 and x.vendor_msg_id = $4::text) then $4::text end)
            where notification_id = $1 and channel = $2`,
          [nid, route, at, vendorId],
        );
        await markReached(tx, nid, route, at);
        return 'APPLIED' as ReceiptResult;
      }
      if (cur.state === 'FAILED') return 'DUPLICATE' as ReceiptResult;
      if (!['RESERVED', 'SENT', 'UNKNOWN'].includes(cur.state)) return 'IGNORED' as ReceiptResult;
      await tx.query(
        `update deliveries set state = 'FAILED', receipt_at = $3::timestamptz, closed_at = $3::timestamptz, sent_at = coalesce(sent_at, reserved_at, $3::timestamptz), detail = 'vendor reported failure',
                vendor_msg_id = coalesce(vendor_msg_id, case when $4::text is not null and not exists (select 1 from deliveries x where x.channel = $2 and x.vendor_msg_id = $4::text) then $4::text end)
          where notification_id = $1 and channel = $2`,
        [nid, route, at, vendorId],
      );
      await escalateMany(tx, deps.queues, ref.examId, [{ ...ref, from: route }], at);
      return 'APPLIED' as ReceiptResult;
    });

  try {
    return await apply(true);
  } catch (e) {
    if (!isVendorIdViolation(e)) throw e;
    return apply(false); // two receipts raced for the same vendor id: the clientRef still settles THIS delivery
  }
}

export { isVendorChannel };
