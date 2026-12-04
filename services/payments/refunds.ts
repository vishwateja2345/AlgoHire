import { emit, withTx } from '@ph/kernel';
import { backoff } from './config';
import { paymentsMetrics } from './metrics';
import { refundLedgerRef } from './domain';
import { REFUND_COLS, addSeconds, emitAlert, insertLedger, loadIntent, lockSlot } from './types';
import type { Deps, IntentRow, RefundRow } from './types';

/*
 * Executing a refund. The refund reference is the idempotency key at the gateway, so a retry after a timeout can never
 * refund twice; completing it is ONE transaction (request PROCESSED + ledger REFUND line with a unique ref + payment.refunded
 * event), so the money record, the ledger and the announcement cannot disagree. The database additionally refuses a refund
 * larger than its charge and a PROCESSED request without exactly one REFUND line (migration 0001).
 */

export type RefundOutcome = 'missing' | 'done' | 'processed' | 'pending' | 'waiting_charge' | 'retry' | 'rejected';

export async function loadRefund(q: Deps['pool'], refundRef: string): Promise<RefundRow | null> {
  const { rows } = await q.query<RefundRow>(`select ${REFUND_COLS} from refund_requests where refund_ref = $1`, [refundRef]);
  return rows[0] ?? null;
}

async function findCharge(d: Deps, r: RefundRow): Promise<IntentRow | null> {
  if (r.intentId) return loadIntent(d.pool, r.intentId);
  // objection refunds point at the batch charge, which may not have been captured (or even created) when the decision arrived
  const { rows } = await d.pool.query<{ id: string }>(`select id from intents where exam_id = $1 and candidate_id = $2 and purpose = $3 and ref_id = $4 and status = 'CAPTURED'`, [r.examId, r.candidateId, r.purpose, r.refId]);
  return rows[0] ? loadIntent(d.pool, rows[0].id) : null;
}

async function scheduleRetry(d: Deps, r: RefundRow, error: string | null, extra: { gatewayRefundId?: string; gatewayStatus?: string } = {}): Promise<void> {
  const now = d.clock.now(r.examId);
  await d.pool.query(
    `update refund_requests set attempts = attempts + 1, next_attempt_at = $2, last_error = $3, gateway_refund_id = coalesce($4, gateway_refund_id), gateway_status = coalesce($5, gateway_status)
      where refund_ref = $1 and status = 'PENDING'`,
    [r.refundRef, addSeconds(now, backoff(d.cfg.refundBackoffSec, r.attempts)), error, extra.gatewayRefundId ?? null, extra.gatewayStatus ?? null],
  );
}

export async function executeRefund(d: Deps, refundRef: string): Promise<RefundOutcome> {
  const r = await loadRefund(d.pool, refundRef);
  if (!r) return 'missing';
  if (r.status !== 'PENDING') return 'done';

  const charge = await findCharge(d, r);
  if (!charge || !charge.orderId || (charge.status !== 'CAPTURED' && charge.status !== 'DUPLICATE')) {
    await scheduleRetry(d, r, 'the charge to refund is not captured (yet)');
    return 'waiting_charge';
  }

  const res = await d.gateway.refund(charge.orderId, { amountPaise: r.amountPaise, refundRef: r.refundRef });
  if (res.kind === 'unknown') {
    await scheduleRetry(d, r, `gateway: ${res.reason}`);
    return 'retry';
  }
  if (res.kind === 'rejected') {
    if (r.attempts + 1 >= d.cfg.refundRejectAfterAttempts) {
      await parkRejected(d, r, `gateway rejected the refund (HTTP ${res.httpStatus}): ${JSON.stringify(res.body).slice(0, 300)}`);
      return 'rejected';
    }
    await scheduleRetry(d, r, `gateway rejected the refund (HTTP ${res.httpStatus})`);
    return 'retry';
  }
  if (res.status === 'PENDING') {
    // accepted but not finished: the refund.processed callback (or the next attempt, same key) completes it
    await scheduleRetry(d, r, null, { gatewayRefundId: res.refundId, gatewayStatus: 'PENDING' });
    return 'pending';
  }
  return (await completeRefund(d, r, charge, res.refundId)) ? 'processed' : 'done';
}

/** PROCESSED + REFUND ledger line + payment.refunded in one transaction. False when somebody else already completed it. */
export async function completeRefund(d: Deps, r: RefundRow, charge: IntentRow, gatewayRefundId: string): Promise<boolean> {
  const done = await withTx(d.pool, async (tx) => {
    await lockSlot(tx, charge.obligationId);
    const now = d.clock.now(r.examId);
    const { rowCount } = await tx.query(
      `update refund_requests set status = 'PROCESSED', gateway_refund_id = $2, gateway_status = 'PROCESSED', processed_at = $3, next_attempt_at = null, last_error = null,
              intent_id = coalesce(intent_id, $4), attempts = attempts + 1
        where refund_ref = $1 and status = 'PENDING'`,
      [r.refundRef, gatewayRefundId, now, charge.id],
    );
    if (!rowCount) return false;
    d.failpoint?.('refund:after-update');
    const eventId = await emit(tx, {
      type: 'payment.refunded',
      examId: r.examId,
      key: r.candidateId,
      payload: { refundRef: r.refundRef, candidateId: r.candidateId, refId: r.refId || null, reason: r.reason, amountPaise: r.amountPaise, gatewayRef: gatewayRefundId, refundedAt: now.toISOString() },
    });
    await insertLedger(tx, {
      examId: r.examId,
      candidateId: r.candidateId,
      intentId: charge.id,
      kind: 'REFUND',
      amountPaise: -r.amountPaise,
      ref: refundLedgerRef(r.refundRef),
      purpose: r.purpose,
      refId: r.refId,
      reason: r.reason,
      gatewayRef: gatewayRefundId,
      eventId,
      meta: { objectionId: r.objectionId, keyVersion: r.keyVersion },
      createdAt: now,
    });
    d.failpoint?.('refund:after-ledger');
    return true;
  });
  if (done) paymentsMetrics.refunds.inc({ reason: r.reason });
  return done;
}

async function parkRejected(d: Deps, r: RefundRow, error: string): Promise<void> {
  await withTx(d.pool, async (tx) => {
    const { rowCount } = await tx.query(`update refund_requests set status = 'REJECTED', last_error = $2, attempts = attempts + 1, next_attempt_at = null where refund_ref = $1 and status = 'PENDING'`, [r.refundRef, error]);
    if (!rowCount) return;
    await emitAlert(tx, r.examId, {
      kind: 'payment.refund_rejected',
      severity: 'critical',
      subject: r.refundRef,
      message: `The gateway keeps rejecting refund ${r.refundRef} (${r.amountPaise} paise to candidate ${r.candidateId}); finance must refund manually. ${error}`,
      ref: { refundRef: r.refundRef, candidateId: r.candidateId, amountPaise: r.amountPaise },
    });
  });
}
