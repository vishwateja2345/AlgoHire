import { z } from 'zod';
import { hmacHex, safeEqual, withTx } from '@ph/kernel';
import { paymentsMetrics } from './metrics';
import { addSeconds, callbackJobId, emitAlert, enqueueRefund, enqueueVerify } from './types';
import type { Deps } from './types';

/*
 * Webhook ingestion. A callback is a TRIGGER, never evidence: we authenticate it (HMAC over the raw bytes), store it once
 * (primary key = the gateway's eventId, so the same callback delivered twice - one of them an hour late - is one row and one
 * verification), enqueue a verification and answer 200 at once. The status query decides what the money did.
 */

export const CallbackBody = z
  .object({
    eventId: z.string().min(1).max(200),
    type: z.string().min(1).max(100),
    orderId: z.string().max(200).nullish(),
    /** the merchant receipt: the intent id */
    receipt: z.string().max(200).nullish(),
    amountPaise: z.number().int().nullish(),
    occurredAt: z.string().max(100).nullish(),
    /** the gateway echoes the exam id at the top level or in notes */
    examId: z.string().max(200).nullish(),
    notes: z.object({ examId: z.string().max(200).optional() }).passthrough().nullish(),
    refundRef: z.string().max(300).nullish(),
    refundId: z.string().max(200).nullish(),
  })
  .passthrough();
export type CallbackBody = z.infer<typeof CallbackBody>;

/** `x-gateway-signature: sha256=<hex hmac-sha256 of the raw body>`, compared in constant time. */
export function verifySignature(raw: unknown, header: string | undefined, secret: string): boolean {
  if (!Buffer.isBuffer(raw) || raw.length === 0 || !header?.startsWith('sha256=')) return false;
  return safeEqual(header.slice('sha256='.length), hmacHex(secret, raw));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IngestResult {
  duplicate: boolean;
  intentId: string | null;
  examId: string;
}

export async function ingestCallback(d: Deps, cb: CallbackBody): Promise<IngestResult> {
  const result = await ingest(d, cb);
  const known = ['payment.captured', 'payment.failed', 'refund.processed'].includes(cb.type) ? cb.type : 'other';
  paymentsMetrics.callbacks.inc({ type: known, duplicate: String(result.duplicate) });
  return result;
}

async function ingest(d: Deps, cb: CallbackBody): Promise<IngestResult> {
  return withTx(d.pool, async (tx) => {
    let intentId: string | null = null;
    let intentExam: string | null = null;
    if (cb.receipt && UUID.test(cb.receipt)) {
      const r = await tx.query<{ id: string; examId: string }>(`select id, exam_id as "examId" from intents where id = $1`, [cb.receipt.toLowerCase()]);
      if (r.rows[0]) ({ id: intentId, examId: intentExam } = r.rows[0]);
    }
    if (!intentId && cb.orderId) {
      const r = await tx.query<{ id: string; examId: string }>(`select id, exam_id as "examId" from intents where order_id = $1`, [cb.orderId]);
      if (r.rows[0]) ({ id: intentId, examId: intentExam } = r.rows[0]);
    }
    const examId = intentExam ?? cb.examId ?? cb.notes?.examId ?? '_unknown';
    const now = d.clock.now(examId);
    const isCapture = cb.type === 'payment.captured';
    // only a success claim that points at an intent needs follow-up; everything else is resolved on arrival
    const open = isCapture && intentId !== null;

    const ins = await tx.query(
      `insert into gateway_callbacks (event_id, exam_id, type, order_id, receipt, amount_paise, intent_id, refund_ref, occurred_at, received_at, last_delivered_at, resolved_at, next_verify_at, payload)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13) on conflict (event_id) do nothing`,
      [cb.eventId, examId, cb.type, cb.orderId ?? null, cb.receipt ?? null, cb.amountPaise ?? null, intentId, cb.refundRef ?? null, cb.occurredAt ?? null, now, open ? null : now, open ? addSeconds(now, d.cfg.verifyLeaseSec) : null, JSON.stringify(cb)],
    );
    if (!ins.rowCount) {
      await tx.query(`update gateway_callbacks set deliveries = deliveries + 1, last_delivered_at = $2 where event_id = $1`, [cb.eventId, now]);
      return { duplicate: true, intentId, examId };
    }

    if (cb.type === 'payment.captured' || cb.type === 'payment.failed') {
      if (intentId) await enqueueVerify(tx, { intentId, examId, trigger: 'callback', orderHint: cb.orderId ?? null, eventId: cb.eventId, id: callbackJobId('verify', examId, cb.eventId) });
      else if (isCapture) {
        await emitAlert(tx, examId, {
          kind: 'payment.orphan_callback',
          severity: 'warning',
          subject: cb.eventId,
          message: `The gateway reports a capture (order ${cb.orderId}, receipt ${cb.receipt}) that matches no payment of ours.`,
          ref: { eventId: cb.eventId, orderId: cb.orderId ?? null, receipt: cb.receipt ?? null, amountPaise: cb.amountPaise ?? null },
        });
      }
    } else if (cb.type === 'refund.processed') {
      // only confirms: the refund job asks the gateway (idempotent on refundRef) and completes the books
      let ref = cb.refundRef ?? null;
      if (!ref && cb.orderId) {
        const r = await tx.query<{ refundRef: string }>(
          `select r.refund_ref as "refundRef" from refund_requests r join intents i on i.id = r.intent_id where i.order_id = $1 and r.amount_paise = $2 and r.status = 'PENDING'`,
          [cb.orderId, cb.amountPaise ?? -1],
        );
        if (r.rows.length === 1) ref = r.rows[0]!.refundRef;
      }
      if (ref) await enqueueRefund(tx, { refundRef: ref, examId, trigger: 'callback', id: callbackJobId('refund', examId, cb.eventId) });
    }
    return { duplicate: false, intentId, examId };
  });
}
