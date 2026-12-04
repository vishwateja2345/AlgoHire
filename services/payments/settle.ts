import { emit, uuidv5, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { backoff } from './config';
import { chargeRef, decideExtraOrder, decideVerification, duplicateRefundRef } from './domain';
import type { Decision, IntentStatus, Observation } from './domain';
import { INTENT_COLS, addSeconds, emitAlert, enqueueRefund, firstJobId, insertLedger, loadIntent, lockSlot, slotFacts } from './types';
import type { Deps, IntentRow } from './types';
import { paymentsMetrics } from './metrics';

/*
 * Settlement: the only place where an intent's status changes after creation. Every transition is ONE transaction:
 *   lock the slot (obligation row) -> re-read the intent -> decide (pure, domain.ts) -> conditional UPDATE ... RETURNING
 *   -> ledger line (unique ref) -> emit event (outbox, same transaction).
 * The conditional UPDATE is the gate: of N concurrent verifications only one transition wins, so "payment.captured" is
 * emitted exactly once per intent and a CHARGE line exists iff the intent was captured (the database also refuses to
 * commit anything else, see migration 0001).
 */

const factsOf = (i: IntentRow, now: Date) => ({ id: i.id, examId: i.examId, status: i.status, amountPaise: i.amountPaise, ageSec: Math.max(0, (now.getTime() - i.createdAt.getTime()) / 1000) });

async function claimedSuccess(tx: Tx, intentId: string): Promise<boolean> {
  const { rows } = await tx.query(`select 1 from gateway_callbacks where intent_id = $1 and type = 'payment.captured' limit 1`, [intentId]);
  return rows.length > 0;
}

export interface SettleResult {
  decision: Decision | { kind: 'missing' };
  intent: IntentRow | null;
}

/** Applies what the gateway's status query said about the intent's OWN order. */
export async function settleObservation(d: Deps, a: { intentId: string; observation: Observation; mode?: 'auto' | 'finance'; source: string }): Promise<SettleResult> {
  return withTx(d.pool, async (tx) => {
    const probe = await loadIntent(tx, a.intentId);
    if (!probe) return { decision: { kind: 'missing' } as SettleResult['decision'], intent: null, changed: false };
    await lockSlot(tx, probe.obligationId);
    const intent = (await loadIntent(tx, a.intentId))!;
    const now = d.clock.now(intent.examId);
    const decision = decideVerification({
      intent: factsOf(intent, now),
      slot: await slotFacts(tx, intent.obligationId, intent.id),
      observation: a.observation,
      claimedSuccess: await claimedSuccess(tx, intent.id),
      unknownOrderHorizonSec: d.cfg.unknownOrderHorizonSec,
      mode: a.mode,
    });
    const updated = await applyDecision(tx, d, intent, decision, a.observation, now, a.source);
    return { decision, intent: updated, changed: updated.status !== intent.status };
  }).then((r) => {
    // counted after COMMIT: a rolled-back transaction must not show up in the metrics
    if (r.changed && r.intent) {
      if (r.intent.status === 'CAPTURED') paymentsMetrics.captured.inc({ purpose: r.intent.purpose });
      else if (r.intent.status === 'DUPLICATE') paymentsMetrics.duplicates.inc({ purpose: r.intent.purpose });
      else if (r.intent.status === 'DISPUTED') paymentsMetrics.disputes.inc();
      else if (r.intent.status === 'FAILED' || r.intent.status === 'EXPIRED') paymentsMetrics.failed.inc({ reason: r.intent.status });
    }
    return { decision: r.decision, intent: r.intent };
  });
}

async function applyDecision(tx: Tx, d: Deps, intent: IntentRow, decision: Decision, obs: Observation, now: Date, source: string): Promise<IntentRow> {
  const order = obs.kind === 'order' ? obs.order : null;
  switch (decision.kind) {
    case 'noop':
      return intent;

    case 'retry_later': {
      const { rows } = await tx.query<IntentRow>(
        `update intents set verify_attempts = verify_attempts + 1, last_verified_at = $2, next_verify_at = $3, gateway_status = $4, updated_at = $2,
                status = case when status = 'CREATED' and order_id is not null then 'PENDING' else status end
          where id = $1 and status in ('CREATED','PENDING') returning ${INTENT_COLS}`,
        [intent.id, now, addSeconds(now, backoff(d.cfg.verifyBackoffSec, intent.verifyAttempts)), order?.status ?? 'NOT_FOUND'],
      );
      return rows[0] ?? intent;
    }

    case 'capture': {
      if (!order) throw new Error('capture without an order');
      // the gate: only one transaction can move the intent into CAPTURED
      const { rows } = await tx.query<IntentRow>(
        `update intents set status = 'CAPTURED', captured_amount_paise = amount_paise, gateway_ref = $2, gateway_status = 'CAPTURED', captured_at = $3, updated_at = $3,
                last_verified_at = $3, next_verify_at = null, dispute_detail = null, order_id = coalesce(order_id, $2)
          where id = $1 and status in ('CREATED','PENDING','DISPUTED','FAILED','EXPIRED') returning ${INTENT_COLS}`,
        [intent.id, order.orderId, now],
      );
      const captured = rows[0];
      if (!captured) return intent;
      d.failpoint?.('capture:after-update');
      const eventId = await emit(tx, {
        type: 'payment.captured',
        examId: intent.examId,
        key: intent.candidateId,
        payload: { intentId: intent.id, purpose: intent.purpose, candidateId: intent.candidateId, refId: intent.refId || null, amountPaise: intent.amountPaise, gatewayRef: order.orderId, capturedAt: now.toISOString() },
      });
      await insertLedger(tx, {
        examId: intent.examId,
        candidateId: intent.candidateId,
        intentId: intent.id,
        kind: 'CHARGE',
        amountPaise: intent.amountPaise,
        ref: chargeRef(intent.id),
        purpose: intent.purpose,
        refId: intent.refId,
        gatewayRef: order.orderId,
        eventId,
        meta: { source, late: decision.late },
        createdAt: now,
      });
      d.failpoint?.('capture:after-ledger');
      return captured;
    }

    case 'duplicate': {
      if (!order) throw new Error('duplicate without an order');
      const { rows } = await tx.query<IntentRow>(
        `update intents set status = 'DUPLICATE', captured_amount_paise = $2, gateway_ref = $3, gateway_status = 'CAPTURED', captured_at = $4, updated_at = $4,
                last_verified_at = $4, next_verify_at = null, fail_reason = $5, order_id = coalesce(order_id, $3)
          where id = $1 and status in ('CREATED','PENDING','DISPUTED','FAILED','EXPIRED') returning ${INTENT_COLS}`,
        [intent.id, order.capturedAmountPaise, order.orderId, now, decision.reason],
      );
      const dup = rows[0];
      if (!dup) return intent;
      await recordDuplicateCharge(tx, d, dup, order.capturedAmountPaise, decision.reason, now);
      return dup;
    }

    case 'fail': {
      const { rows } = await tx.query<IntentRow>(
        `update intents set status = $2, fail_reason = $3, gateway_status = $2, updated_at = $4, last_verified_at = $4, next_verify_at = null
          where id = $1 and status in ('CREATED','PENDING') returning ${INTENT_COLS}`,
        [intent.id, decision.status, decision.reason, now],
      );
      if (!rows[0]) return intent;
      await emit(tx, { type: 'payment.failed', examId: intent.examId, key: intent.candidateId, payload: { intentId: intent.id, candidateId: intent.candidateId, purpose: intent.purpose, reason: decision.reason } });
      return rows[0];
    }

    case 'dispute': {
      const { rows } = await tx.query<IntentRow>(
        `update intents set status = 'DISPUTED', dispute_detail = $2, gateway_status = $3, updated_at = $4, last_verified_at = $4, next_verify_at = null
          where id = $1 and status in ('CREATED','PENDING') returning ${INTENT_COLS}`,
        [intent.id, decision.detail, order?.status ?? 'NOT_FOUND', now],
      );
      if (!rows[0]) return intent;
      await emit(tx, { type: 'payment.disputed', examId: intent.examId, key: intent.candidateId, payload: { intentId: intent.id, candidateId: intent.candidateId, detail: decision.detail } });
      await emitAlert(tx, intent.examId, {
        kind: 'payment.disputed',
        severity: 'critical',
        subject: intent.id,
        message: `Payment ${intent.id} (${intent.purpose}) is disputed: ${decision.detail}. Finance must review before the candidate is charged or cleared.`,
        ref: { intentId: intent.id, candidateId: intent.candidateId, orderId: intent.orderId, purpose: intent.purpose, amountPaise: intent.amountPaise },
      });
      return rows[0];
    }
  }
}

/** A capture that is not "the payment": the money really moved, so it is charged in the ledger and refunded exactly once. */
async function recordDuplicateCharge(tx: Tx, d: Deps, dup: IntentRow, amountPaise: number, reason: string, now: Date): Promise<void> {
  await insertLedger(tx, {
    examId: dup.examId,
    candidateId: dup.candidateId,
    intentId: dup.id,
    kind: 'CHARGE',
    amountPaise,
    ref: chargeRef(dup.id),
    purpose: dup.purpose,
    refId: dup.refId,
    gatewayRef: dup.orderId,
    meta: { duplicate: true, reason },
    createdAt: now,
  });
  const refundRef = duplicateRefundRef(dup.id);
  const ins = await tx.query(
    `insert into refund_requests (refund_ref, exam_id, candidate_id, reason, purpose, ref_id, intent_id, amount_paise, status, requested_at, next_attempt_at)
     values ($1,$2,$3,'DUPLICATE_CHARGE',$4,$5,$6,$7,'PENDING',$8,$9) on conflict (refund_ref) do nothing`,
    [refundRef, dup.examId, dup.candidateId, dup.purpose, dup.refId, dup.id, amountPaise, now, addSeconds(now, d.cfg.verifyLeaseSec)],
  );
  if (ins.rowCount) await enqueueRefund(tx, { refundRef, examId: dup.examId, trigger: 'duplicate', id: firstJobId('refund', dup.examId, refundRef) });
  d.failpoint?.('duplicate:after-ledger');
  await emitAlert(tx, dup.examId, {
    kind: 'payment.duplicate_charge',
    severity: 'warning',
    subject: dup.id,
    message: `A second capture of ${amountPaise} paise (${dup.purpose}) was found for candidate ${dup.candidateId}: ${reason}. It is being refunded automatically (${refundRef}).`,
    ref: { intentId: dup.id, candidateId: dup.candidateId, orderId: dup.orderId, refundRef },
  });
}

/**
 * An order that carries the receipt of an existing intent but is not that intent's order: the user paid twice. If the
 * status query confirms the capture, it becomes its own DUPLICATE intent (deterministic id per order => idempotent).
 */
export async function adoptExtraOrder(d: Deps, a: { baseIntentId: string; observation: Observation }): Promise<{ decision: Decision | { kind: 'missing' }; adopted: string | null }> {
  const r = await withTx(d.pool, async (tx) => {
    const base = await loadIntent(tx, a.baseIntentId);
    if (!base) return { decision: { kind: 'missing' } as Decision | { kind: 'missing' }, adopted: null as string | null, purpose: 'EXAM_FEE' as const };
    await lockSlot(tx, base.obligationId);
    const decision = decideExtraOrder({ id: base.id, examId: base.examId }, a.observation);
    if (decision.kind !== 'duplicate' || a.observation.kind !== 'order') return { decision, adopted: null, purpose: base.purpose };
    const order = a.observation.order;
    const known = await tx.query<{ id: string }>(`select id from intents where order_id = $1`, [order.orderId]);
    if (known.rows[0]) return { decision: { kind: 'noop', reason: 'order already recorded' } as Decision, adopted: known.rows[0].id, purpose: base.purpose, recorded: false };
    const now = d.clock.now(base.examId);
    const id = uuidv5(`payments:extra-order:${order.orderId}`);
    const attempt = (await tx.query<{ n: number }>(`select coalesce(max(attempt), 0) + 1 as n from intents where obligation_id = $1`, [base.obligationId])).rows[0]!.n;
    await tx.query(
      `insert into intents (id, exam_id, candidate_id, purpose, ref_id, obligation_id, attempt, amount_paise, status, order_id, gateway_status, captured_amount_paise, gateway_ref, fail_reason, created_at, updated_at, captured_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'DUPLICATE',$9,'CAPTURED',$10,$9,$11,$12,$12,$12)`,
      [id, base.examId, base.candidateId, base.purpose, base.refId, base.obligationId, attempt, order.amountPaise, order.orderId, order.capturedAmountPaise, decision.reason, now],
    );
    await recordDuplicateCharge(tx, d, (await loadIntent(tx, id))!, order.capturedAmountPaise, decision.reason, now);
    return { decision, adopted: id, purpose: base.purpose, recorded: true };
  });
  if ('recorded' in r && r.recorded) paymentsMetrics.duplicates.inc({ purpose: r.purpose });
  return { decision: r.decision, adopted: r.adopted };
}

/** The gateway created (or already had) the order for this intent: remember it. Null when the intent no longer needs it. */
export async function bindOrder(d: Deps, intentId: string, o: { orderId: string; checkoutUrl: string | null; gatewayStatus: string | null }): Promise<IntentRow | null> {
  const row = await loadIntent(d.pool, intentId);
  if (!row) return null;
  try {
    const { rows } = await d.pool.query<IntentRow>(
      `update intents set order_id = $2, checkout_url = coalesce($3, checkout_url), gateway_status = coalesce($4, gateway_status), updated_at = $5,
              status = case when status = 'CREATED' then 'PENDING' else status end
        where id = $1 and order_id is null and status in ('CREATED','PENDING') returning ${INTENT_COLS}`,
      [intentId, o.orderId, o.checkoutUrl, o.gatewayStatus, d.clock.now(row.examId)],
    );
    return rows[0] ?? null;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return null; // the order is already some other intent's order
    throw e;
  }
}

/** The gateway could not be asked (timeout, 5xx...): the outcome is UNKNOWN. Never FAILED; try again later. */
export async function markUnknown(d: Deps, intentId: string): Promise<IntentRow | null> {
  const row = await loadIntent(d.pool, intentId);
  if (!row) return null;
  const now = d.clock.now(row.examId);
  const { rows } = await d.pool.query<IntentRow>(
    `update intents set verify_attempts = verify_attempts + 1, last_verified_at = $2, next_verify_at = $3, gateway_status = 'UNKNOWN', updated_at = $2,
            status = case when status = 'CREATED' then 'PENDING' else status end
      where id = $1 and status in ('CREATED','PENDING') returning ${INTENT_COLS}`,
    [intentId, now, addSeconds(now, backoff(d.cfg.verifyBackoffSec, row.verifyAttempts))],
  );
  return rows[0] ?? row;
}

/** The gateway definitively refused to create the order (4xx): nothing exists, so the attempt is over. */
export async function failRejected(d: Deps, intentId: string, detail: string): Promise<IntentRow | null> {
  return withTx(d.pool, async (tx) => {
    const probe = await loadIntent(tx, intentId);
    if (!probe) return null;
    await lockSlot(tx, probe.obligationId);
    const now = d.clock.now(probe.examId);
    const { rows } = await tx.query<IntentRow>(
      `update intents set status = 'FAILED', fail_reason = $2, gateway_status = 'REJECTED', updated_at = $3, next_verify_at = null
        where id = $1 and status in ('CREATED','PENDING') and order_id is null returning ${INTENT_COLS}`,
      [intentId, `GATEWAY_REJECTED: ${detail}`.slice(0, 500), now],
    );
    if (!rows[0]) return await loadIntent(tx, intentId);
    await emit(tx, { type: 'payment.failed', examId: probe.examId, key: probe.candidateId, payload: { intentId, candidateId: probe.candidateId, purpose: probe.purpose, reason: rows[0].failReason ?? 'GATEWAY_REJECTED' } });
    return rows[0];
  });
}

export type RejectOutcome = { outcome: 'missing' } | { outcome: 'not_disputed'; status: IntentStatus } | { outcome: 'failed' | 'duplicate'; intent: IntentRow };

/**
 * Finance says "this payment is not valid". If the gateway really holds money for it, the money is charged in the ledger and
 * refunded (DUPLICATE_CHARGE); otherwise the intent simply fails and the candidate may try again.
 */
export async function rejectDisputed(d: Deps, a: { intentId: string; observation: Observation; note: string }): Promise<RejectOutcome> {
  return withTx(d.pool, async (tx) => {
    const probe = await loadIntent(tx, a.intentId);
    if (!probe) return { outcome: 'missing' as const };
    await lockSlot(tx, probe.obligationId);
    const intent = (await loadIntent(tx, a.intentId))!;
    if (intent.status !== 'DISPUTED') return { outcome: 'not_disputed' as const, status: intent.status };
    const now = d.clock.now(intent.examId);
    const reason = `FINANCE_REJECTED: ${a.note}`.slice(0, 500);
    if (a.observation.kind === 'order' && a.observation.order.status === 'CAPTURED' && a.observation.order.capturedAmountPaise > 0) {
      const o = a.observation.order;
      const { rows } = await tx.query<IntentRow>(
        `update intents set status = 'DUPLICATE', captured_amount_paise = $2, gateway_ref = $3, gateway_status = 'CAPTURED', captured_at = $4, updated_at = $4, fail_reason = $5, order_id = coalesce(order_id, $3)
          where id = $1 and status = 'DISPUTED' returning ${INTENT_COLS}`,
        [intent.id, o.capturedAmountPaise, o.orderId, now, reason],
      );
      await recordDuplicateCharge(tx, d, rows[0]!, o.capturedAmountPaise, reason, now);
      return { outcome: 'duplicate' as const, intent: rows[0]! };
    }
    const { rows } = await tx.query<IntentRow>(`update intents set status = 'FAILED', fail_reason = $2, updated_at = $3, next_verify_at = null where id = $1 and status = 'DISPUTED' returning ${INTENT_COLS}`, [intent.id, reason, now]);
    await emit(tx, { type: 'payment.failed', examId: intent.examId, key: intent.candidateId, payload: { intentId: intent.id, candidateId: intent.candidateId, purpose: intent.purpose, reason } });
    return { outcome: 'failed' as const, intent: rows[0]! };
  });
}
