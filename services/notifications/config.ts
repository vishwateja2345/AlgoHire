import { envFloat, envInt } from '@ph/kernel';
import type { KernelConfig } from '@ph/kernel';
import { serviceUrl } from '@ph/contracts';
import type { VendorChannel } from './ladder';

/** Everything tunable about notification delivery, read once from the environment (12-factor). */
export interface NotifyConfig {
  vendorUrl: Record<VendorChannel, string>;
  /** the vendor's contractual cap per second (SMS 100, WhatsApp 500): what the capacity planner and NOTIF-4 measure against */
  capPerSec: Record<VendorChannel, number>;
  /** the shared token bucket runs at cap x factor with burst = cap - rate, so ANY 1-second window releases <= cap tokens */
  bucketFactor: Record<VendorChannel, number>;
  /** price per accepted message in paise (money is integer paise): SMS 18 (Rs 0.18), WhatsApp 55 (Rs 0.55) */
  pricePaise: Record<VendorChannel, number>;
  vendorTimeoutMs: number;
  /** a job that cannot get a token (rate limit, or a paused lane after a vendor outage) within this long is requeued with a delay; until then it holds its prefetch slot while the backlog stays in the queue */
  maxTokenWaitMs: number;
  /** receipt time-out defaults (exam clock); campaigns may shrink them */
  receiptTimeoutSec: Record<VendorChannel, number>;
  windowSeconds: number;
  /** base of the lookup URLs in message texts: ${publicBaseUrl}/results */
  publicBaseUrl: string;
  planChunk: number;
  /** after publication the campaign waits this long (exam clock) for late result.rows pages before it may complete */
  rowsGraceSec: number;
  onCallPhone: string;
  /** where the vendors post receipts for requests we send (optional: vendors also have their own configured default) */
  callbackBaseUrl: string | null;
  /** max critical alert SMS per 10 exam-clock minutes before further ones stay visible in the control room only */
  alertSmsBudget: number;
}

export function loadNotifyConfig(kernel?: Pick<KernelConfig, 'publicBaseUrl'>): NotifyConfig {
  return {
    vendorUrl: {
      SMS: (process.env.SMS_VENDOR_URL ?? serviceUrl('sms-vendor')).replace(/\/$/, ''),
      WHATSAPP: (process.env.WHATSAPP_VENDOR_URL ?? serviceUrl('whatsapp-vendor')).replace(/\/$/, ''),
    },
    capPerSec: { SMS: envInt('SMS_RATE', 100), WHATSAPP: envInt('WA_RATE', 500) },
    bucketFactor: { SMS: envFloat('SMS_BUCKET_FACTOR', 0.95), WHATSAPP: envFloat('WA_BUCKET_FACTOR', 0.95) },
    pricePaise: { SMS: envInt('SMS_PRICE_PAISE', 18), WHATSAPP: envInt('WA_PRICE_PAISE', 55) },
    vendorTimeoutMs: envInt('VENDOR_TIMEOUT_MS', 5_000),
    maxTokenWaitMs: envInt('MAX_TOKEN_WAIT_MS', 30_000),
    receiptTimeoutSec: { SMS: envInt('SMS_RECEIPT_TIMEOUT_SEC', 120), WHATSAPP: envInt('WA_RECEIPT_TIMEOUT_SEC', 600) },
    windowSeconds: envInt('RESULT_WINDOW_SECONDS', 1800),
    publicBaseUrl: (kernel?.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? 'http://localhost:8080').replace(/\/$/, ''),
    planChunk: envInt('PLAN_CHUNK', 2_000),
    rowsGraceSec: envInt('ROWS_GRACE_SEC', 20),
    onCallPhone: process.env.ONCALL_PHONE ?? '9000000000',
    callbackBaseUrl: process.env.WEBHOOK_CALLBACK_BASE ? process.env.WEBHOOK_CALLBACK_BASE.replace(/\/$/, '') : null,
    alertSmsBudget: envInt('ALERT_SMS_BUDGET', 30),
  };
}

/** Token bucket parameters for a lane: rate = cap x factor, burst = the rest of the cap (so rate + burst == cap). */
export function bucketParams(cap: number, factor: number): { rate: number; burst: number } {
  const rate = Math.max(1, Math.floor(cap * factor));
  return { rate, burst: Math.max(1, cap - rate) };
}
