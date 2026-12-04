import { counter } from '@ph/kernel';
import type { GatewayClient } from './gateway';

/** Prometheus counters (GET /metrics). Always incremented AFTER the transaction committed. */
export const paymentsMetrics = {
  captured: counter('ph_payments_captured_total', 'Payments captured (payment.captured emitted)', ['purpose']),
  duplicates: counter('ph_payments_duplicate_captures_total', 'Extra captures found and sent back automatically', ['purpose']),
  failed: counter('ph_payments_failed_total', 'Payments the gateway definitively failed', ['reason']),
  disputes: counter('ph_payments_disputes_total', 'Payments parked for finance because callback and status query disagree'),
  refunds: counter('ph_payments_refunds_processed_total', 'Refunds completed (ledger line + payment.refunded)', ['reason']),
  callbacks: counter('ph_payments_callbacks_total', 'Signed gateway callbacks accepted', ['type', 'duplicate']),
  gatewayUnknown: counter('ph_payments_gateway_unknown_total', 'Gateway calls whose outcome is unknown (timeout, 5xx, circuit open)', ['operation', 'reason']),
};

/** Counts every "we do not know what happened" answer of the gateway, per operation. */
export function meterGateway(inner: GatewayClient): GatewayClient {
  const watch = async <T extends { kind: string }>(operation: string, call: Promise<T>): Promise<T> => {
    const r = await call;
    if (r.kind === 'unknown') paymentsMetrics.gatewayUnknown.inc({ operation, reason: (r as unknown as { reason: string }).reason });
    return r;
  };
  return {
    createOrder: (i) => watch('create_order', inner.createOrder(i)),
    getOrder: (id) => watch('get_order', inner.getOrder(id)),
    refund: (id, i) => watch('refund', inner.refund(id, i)),
  };
}
