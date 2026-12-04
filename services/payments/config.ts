import { serviceUrl } from '@ph/contracts';

/** Tunables of the payments service. Durations that drive business decisions are EXAM-clock seconds. */
export interface PaymentsConfig {
  /** every gateway call (create order, status query, refund) gives up after this long: "unknown", never "failed" */
  gatewayTimeoutMs: number;
  /** a candidate may act a moment before the obligation event has been consumed: look for this long before 404 */
  obligationWaitMs: number;
  /** the reconcile loop only looks at intents at least this old... */
  staleAfterSec: number;
  /** ...that have no verification in flight (a verification claims the intent for this long) */
  verifyLeaseSec: number;
  /** back-off between verifications of an intent the gateway has not settled yet: tight at first (a lost callback is found
   *  within seconds), then stretching so thousands of unpaid orders are not polled every minute */
  verifyBackoffSec: number[];
  /** an order the gateway has never heard of (and nobody claimed success for) expires after this long */
  unknownOrderHorizonSec: number;
  /** back-off between attempts of a refund the gateway did not complete */
  refundBackoffSec: number[];
  /** a refund the gateway keeps rejecting (4xx) is parked for finance after this many attempts */
  refundRejectAfterAttempts: number;
  /** rows per sweep round and exam, and how many rounds one tick of the loop may run while batches come back full */
  sweepBatch: number;
  sweepRounds: number;
  /** where the gateway posts its callbacks */
  notifyUrl: string;
}

/** `PAYMENTS_WEBHOOK_URL` wins; else `${PAYMENTS_PUBLIC_URL or the payments service URL}/api/v1/webhooks/payment-gateway`. */
export function webhookUrl(): string {
  if (process.env.PAYMENTS_WEBHOOK_URL) return process.env.PAYMENTS_WEBHOOK_URL;
  const base = (process.env.PAYMENTS_PUBLIC_URL ?? serviceUrl('payments')).replace(/\/$/, '');
  return `${base}/api/v1/webhooks/payment-gateway`;
}

export function defaultConfig(over: Partial<PaymentsConfig> = {}): PaymentsConfig {
  return {
    gatewayTimeoutMs: 4_000,
    obligationWaitMs: 3_000,
    staleAfterSec: 20,
    verifyLeaseSec: 30,
    verifyBackoffSec: [5, 10, 20, 40, 60, 60, 120, 300, 600, 1_800],
    unknownOrderHorizonSec: 24 * 3_600,
    refundBackoffSec: [5, 15, 30, 60, 120],
    refundRejectAfterAttempts: 12,
    sweepBatch: Number(process.env.PAYMENTS_SWEEP_BATCH ?? 1_000),
    sweepRounds: 5,
    notifyUrl: webhookUrl(),
    ...over,
  };
}

export const backoff = (steps: number[], attempts: number): number => steps[Math.min(Math.max(attempts, 0), steps.length - 1)]!;
