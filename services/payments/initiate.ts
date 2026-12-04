import { AppError, notFound, sleep, uuid, withTx } from '@ph/kernel';
import type { Purpose } from './domain';
import { bindOrder, failRejected } from './settle';
import { INTENT_COLS, OBLIGATION_COLS, addSeconds, enqueueVerify, firstJobId, intentView, loadIntent, lockSlot } from './types';
import type { Deps, IntentRow, IntentView, ObligationRow } from './types';
import { backoff } from './config';

/*
 * POST .../payments/fee and .../objection-fee. "Create or return the live intent":
 *  - the slot (obligation row) is locked while we look for / insert the intent, so any number of concurrent requests
 *    (double clicks, two tabs, retries with other Idempotency-Keys) end up with THE SAME intent;
 *  - the partial unique index (one live intent per candidate/purpose/ref) is the backstop if code ever forgets;
 *  - the gateway is called OUTSIDE the transaction with Idempotency-Key = intent id, so a retried call returns the same order;
 *  - a timeout/5xx is "unknown": the intent stays PENDING, the candidate is told to wait, a verify job finishes the job.
 */

export interface InitiateResult {
  httpStatus: 200 | 201 | 202;
  intent: IntentView;
  message?: string;
}

/** The obligation event may arrive a moment after the candidate acts (different queue): look for a short while before 404. */
async function waitForObligation(d: Deps, a: { examId: string; candidateId: string; purpose: Purpose; refId: string }): Promise<ObligationRow> {
  const deadline = Date.now() + d.cfg.obligationWaitMs;
  for (;;) {
    const { rows } = await d.pool.query<ObligationRow>(`select ${OBLIGATION_COLS} from obligations where exam_id = $1 and candidate_id = $2 and purpose = $3 and ref_id = $4`, [a.examId, a.candidateId, a.purpose, a.refId]);
    if (rows[0]) return rows[0];
    if (Date.now() >= deadline) throw notFound(a.purpose === 'EXAM_FEE' ? 'there is no exam fee to pay for this candidate' : `there is no objection fee to pay for batch ${a.refId}`, 'NO_OBLIGATION');
    await sleep(150);
  }
}

export async function initiatePayment(d: Deps, a: { examId: string; candidateId: string; purpose: Purpose; refId: string }): Promise<InitiateResult> {
  const obligation = await waitForObligation(d, a);

  const { intent, created } = await withTx(d.pool, async (tx) => {
    await lockSlot(tx, obligation.id);
    const live = await tx.query<IntentRow>(`select ${INTENT_COLS} from intents where obligation_id = $1 and status in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED')`, [obligation.id]);
    if (live.rows[0]) return { intent: live.rows[0], created: false };
    const now = d.clock.now(a.examId);
    const attempt = (await tx.query<{ n: number }>(`select coalesce(max(attempt), 0) + 1 as n from intents where obligation_id = $1`, [obligation.id])).rows[0]!.n;
    const ins = await tx.query<IntentRow>(
      `insert into intents (id, exam_id, candidate_id, purpose, ref_id, obligation_id, attempt, amount_paise, status, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'CREATED',$9,$9) returning ${INTENT_COLS}`,
      [uuid(), a.examId, a.candidateId, a.purpose, a.refId, obligation.id, attempt, obligation.amountPaise, now],
    );
    return { intent: ins.rows[0]!, created: true };
  });

  // settled (CAPTURED / WAIVED), under review (DISPUTED): nothing to pay
  if (intent.status !== 'CREATED' && intent.status !== 'PENDING') return { httpStatus: 200, intent: intentView(intent) };
  // the order exists: the candidate just continues at the checkout
  if (intent.orderId) return { httpStatus: created ? 201 : 200, intent: intentView(intent) };

  const res = await d.gateway.createOrder({ amountPaise: intent.amountPaise, receipt: intent.id, examId: intent.examId, notifyUrl: d.cfg.notifyUrl, idempotencyKey: intent.id });

  if (res.kind === 'created') {
    const bound = (await bindOrder(d, intent.id, { orderId: res.orderId, checkoutUrl: res.checkoutUrl, gatewayStatus: res.status })) ?? (await loadIntent(d.pool, intent.id)) ?? intent;
    return { httpStatus: 201, intent: intentView(bound) };
  }

  if (res.kind === 'rejected') {
    // a definitive "no": no order exists, the attempt is over and the candidate may try again
    await failRejected(d, intent.id, `HTTP ${res.httpStatus}`);
    throw new AppError(502, 'GATEWAY_REJECTED', 'the payment gateway refused to start this payment; please try again', { httpStatus: res.httpStatus });
  }

  // UNKNOWN (timeout, network, 5xx): the order may or may not exist. Never mark it failed. Stay PENDING and let a verify job
  // retry the creation with the SAME idempotency key and then ask the gateway for the truth.
  const pending = await withTx(d.pool, async (tx) => {
    const now = d.clock.now(intent.examId);
    const { rows } = await tx.query<IntentRow>(
      `update intents set status = 'PENDING', verify_attempts = verify_attempts + 1, last_verified_at = $2, next_verify_at = $3, gateway_status = 'UNKNOWN', updated_at = $2
        where id = $1 and status in ('CREATED','PENDING') returning ${INTENT_COLS}`,
      [intent.id, now, addSeconds(now, backoff(d.cfg.verifyBackoffSec, intent.verifyAttempts))],
    );
    // deterministic id: twenty simultaneous timeouts enqueue ONE job
    await enqueueVerify(tx, { intentId: intent.id, examId: intent.examId, trigger: `create-${res.reason}`, id: firstJobId('verify', intent.examId, `${intent.id}:create`) });
    return rows[0] ?? (await loadIntent(tx, intent.id)) ?? intent;
  });
  const view = intentView(pending);
  return { httpStatus: 202, intent: view, message: view.message ?? 'payment pending verification – do not pay again' };
}
