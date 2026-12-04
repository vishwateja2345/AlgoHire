import { backoff } from './config';
import { FINAL_MONEY_STATUSES, isOpen } from './domain';
import type { Decision } from './domain';
import { adoptExtraOrder, bindOrder, failRejected, markUnknown, settleObservation } from './settle';
import { addSeconds, loadIntent } from './types';
import type { Deps, IntentRow } from './types';

/*
 * Verification = "ask the gateway what really happened, then settle". It is triggered by callbacks, by the reconcile loop,
 * by the candidate's own request (order creation) and by finance. It never moves money on a callback's say-so, never turns a
 * timeout into a failure, and may run any number of times concurrently for the same intent: every effect is a conditional
 * transition behind the slot lock (settle.ts).
 */

export type VerifyOutcome = 'missing' | 'settled' | 'pending' | 'unknown' | 'rejected' | 'noop';
export interface VerifyReport {
  outcome: VerifyOutcome;
  decision?: Decision | { kind: 'missing' };
  intent?: IntentRow | null;
  /** id of the DUPLICATE intent created for an extra order (second capture under the same receipt) */
  adoptedDuplicate?: string | null;
}

type Obtained = { kind: 'bound'; intent: IntentRow } | { kind: 'unknown' } | { kind: 'rejected'; intent: IntentRow | null };

/** The intent has no order yet (creation timed out, or we crashed before storing it): find or create it, idempotently. */
async function obtainOrder(d: Deps, intent: IntentRow, hint: string | null): Promise<Obtained> {
  if (hint) {
    // a callback already told us the order id: check it really is ours before adopting it
    const obs = await d.gateway.getOrder(hint);
    if (obs.kind === 'unknown') return { kind: 'unknown' };
    if (obs.kind === 'order' && obs.order.receipt === intent.id && obs.order.examId === intent.examId && obs.order.amountPaise === intent.amountPaise) {
      const bound = await bindOrder(d, intent.id, { orderId: hint, checkoutUrl: null, gatewayStatus: obs.order.status });
      return { kind: 'bound', intent: bound ?? (await loadIntent(d.pool, intent.id))! };
    }
  }
  // Same Idempotency-Key (= the intent id) as the request that timed out: the gateway returns THE order, never a second one.
  const created = await d.gateway.createOrder({ amountPaise: intent.amountPaise, receipt: intent.id, examId: intent.examId, notifyUrl: d.cfg.notifyUrl, idempotencyKey: intent.id });
  if (created.kind === 'unknown') return { kind: 'unknown' };
  if (created.kind === 'rejected') return { kind: 'rejected', intent: await failRejected(d, intent.id, `HTTP ${created.httpStatus}`) };
  const bound = await bindOrder(d, intent.id, { orderId: created.orderId, checkoutUrl: created.checkoutUrl, gatewayStatus: created.status });
  return { kind: 'bound', intent: bound ?? (await loadIntent(d.pool, intent.id))! };
}

async function markCallback(d: Deps, eventId: string | null | undefined, examId: string | undefined, resolved: boolean): Promise<void> {
  if (!eventId) return;
  const now = d.clock.now(examId);
  if (resolved) await d.pool.query(`update gateway_callbacks set resolved_at = $2, next_verify_at = null where event_id = $1 and resolved_at is null`, [eventId, now]);
  else {
    const { rows } = await d.pool.query<{ verifyAttempts: number }>(`select verify_attempts as "verifyAttempts" from gateway_callbacks where event_id = $1`, [eventId]);
    await d.pool.query(`update gateway_callbacks set verify_attempts = verify_attempts + 1, next_verify_at = $2 where event_id = $1 and resolved_at is null`, [
      eventId,
      addSeconds(now, backoff(d.cfg.verifyBackoffSec, rows[0]?.verifyAttempts ?? 0)),
    ]);
  }
}

export async function verifyIntent(d: Deps, a: { intentId: string; orderHint?: string | null; eventId?: string | null; trigger?: string }): Promise<VerifyReport> {
  let intent = await loadIntent(d.pool, a.intentId);
  if (!intent) {
    await markCallback(d, a.eventId, undefined, true); // nothing to verify any more: close the claim
    return { outcome: 'missing' };
  }
  const examId = intent.examId;
  const hint = a.orderHint ?? null;
  const report: VerifyReport = { outcome: 'noop' };
  let resolved = true;

  // 1. the intent's own order
  if (isOpen(intent.status) && !intent.orderId) {
    const got = await obtainOrder(d, intent, hint);
    if (got.kind === 'unknown') {
      await markUnknown(d, intent.id);
      await markCallback(d, a.eventId, examId, false);
      return { outcome: 'unknown', intent: await loadIntent(d.pool, intent.id) };
    }
    if (got.kind === 'rejected') {
      await markCallback(d, a.eventId, examId, true);
      return { outcome: 'rejected', intent: got.intent };
    }
    intent = got.intent;
  }

  // 2. what does the gateway say about it? (a DISPUTED intent is settled by finance only; final money states cannot change)
  if (intent.orderId && !FINAL_MONEY_STATUSES.includes(intent.status) && intent.status !== 'DISPUTED') {
    const obs = await d.gateway.getOrder(intent.orderId);
    if (obs.kind === 'unknown') {
      if (isOpen(intent.status)) await markUnknown(d, intent.id);
      resolved = false;
      report.outcome = 'unknown';
    } else {
      const wasDead = intent.status === 'FAILED' || intent.status === 'EXPIRED';
      const settled = await settleObservation(d, { intentId: intent.id, observation: obs, source: a.trigger ?? 'verify' });
      report.decision = settled.decision;
      report.intent = settled.intent;
      intent = settled.intent ?? intent;
      report.outcome = settled.decision.kind === 'retry_later' ? 'pending' : settled.decision.kind === 'noop' ? 'noop' : 'settled';
      // a callback about an attempt we had given up on, while the gateway is not (yet) definitive about it: nobody else
      // is going to look at that order (the intent is closed, the sweep skips it), so the claim stays open
      if (wasDead && obs.kind === 'order' && (obs.order.status === 'PENDING' || obs.order.status === 'CREATED')) resolved = false;
    }
  }

  // 3. an order we do not know that carries this receipt: the user paid twice
  if (hint && intent.orderId && hint !== intent.orderId) {
    const obs = await d.gateway.getOrder(hint);
    if (obs.kind === 'unknown') {
      resolved = false;
      report.outcome = 'unknown';
    } else {
      const adopted = await adoptExtraOrder(d, { baseIntentId: intent.id, observation: obs });
      report.adoptedDuplicate = adopted.adopted;
      if (adopted.decision.kind === 'retry_later') resolved = false; // not captured (visible) yet: look again
      if (adopted.adopted) report.outcome = 'settled';
    }
  }

  await markCallback(d, a.eventId, examId, resolved);
  report.intent ??= await loadIntent(d.pool, a.intentId);
  return report;
}
