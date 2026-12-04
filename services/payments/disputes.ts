import { conflict, notFound, unavailable } from '@ph/kernel';
import { rejectDisputed, settleObservation } from './settle';
import { intentView, loadIntent } from './types';
import type { Deps } from './types';

/**
 * Finance resolves a DISPUTED payment. Automatic verification never settles a dispute; a human does, but still only on
 * the gateway's evidence:
 *  - CAPTURE: allowed only if the status query NOW confirms the capture (CAPTURED, exact amount, our receipt)
 *  - FAIL:    the payment is not valid. If the gateway nevertheless holds money for it, that money is charged in the ledger and
 *             refunded (so it can never be silently lost); otherwise the intent fails and the candidate may pay again.
 */
export async function resolveDispute(d: Deps, a: { examId: string; intentId: string; decision: 'CAPTURE' | 'FAIL'; note: string; actor: string }) {
  const intent = await loadIntent(d.pool, a.intentId);
  if (!intent || intent.examId !== a.examId) throw notFound('no such payment in this exam', 'INTENT_NOT_FOUND');
  if (intent.status !== 'DISPUTED') throw conflict(`the payment is ${intent.status}, not DISPUTED`, 'NOT_DISPUTED', { status: intent.status });

  const obs = intent.orderId ? await d.gateway.getOrder(intent.orderId) : ({ kind: 'not_found' } as const);
  if (obs.kind === 'unknown') throw unavailable('the payment gateway could not be asked; try again in a moment', 'GATEWAY_UNAVAILABLE');

  if (a.decision === 'CAPTURE') {
    const r = await settleObservation(d, { intentId: intent.id, observation: obs, mode: 'finance', source: `finance:${a.actor}` });
    if (r.decision.kind !== 'capture' && r.decision.kind !== 'duplicate') {
      // another officer may have resolved it a moment ago: say so rather than blaming the gateway
      const now = await loadIntent(d.pool, intent.id);
      if (now && now.status !== 'DISPUTED') throw conflict(`the payment is ${now.status}, not DISPUTED`, 'NOT_DISPUTED', { status: now.status });
      throw conflict('the gateway status query does not confirm this capture, so it cannot be captured', 'NOT_CONFIRMED', {
        gatewayStatus: obs.kind === 'order' ? obs.order.status : 'NOT_FOUND',
        capturedAmountPaise: obs.kind === 'order' ? obs.order.capturedAmountPaise : null,
        expectedAmountPaise: intent.amountPaise,
      });
    }
    return { result: r.decision.kind === 'capture' ? 'CAPTURED' : 'DUPLICATE_REFUND_REQUESTED', intent: intentView(r.intent!) };
  }

  const r = await rejectDisputed(d, { intentId: intent.id, observation: obs, note: `${a.note} (by ${a.actor})` });
  if (r.outcome === 'missing') throw notFound('no such payment', 'INTENT_NOT_FOUND');
  if (r.outcome === 'not_disputed') throw conflict(`the payment is ${r.status}, not DISPUTED`, 'NOT_DISPUTED', { status: r.status });
  return { result: r.outcome === 'duplicate' ? 'DUPLICATE_REFUND_REQUESTED' : 'FAILED', intent: intentView(r.intent) };
}
