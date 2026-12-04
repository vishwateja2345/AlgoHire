import type { VendorChannel } from './ladder';

export interface VendorRequest {
  to: string;
  text: string;
  /** '<notificationId>:<channel>': the vendor's idempotency handle and the key receipts are matched by */
  clientRef: string;
  examId: string;
}

/**
 * What the vendor told us, classified by what we can SAFELY do next:
 *  ACCEPTED   202 with an id                    -> SENT
 *  REJECTED   429 / 503 / connection refused    -> the vendor definitively did NOT accept: safe to send again later
 *  FAILED     other 4xx                         -> definitively not accepted and retrying cannot help: escalate
 *  AMBIGUOUS  timeout / reset / other 5xx       -> the vendor MAY have accepted: sending again could duplicate -> never retried on this channel
 */
export type VendorOutcome =
  | { kind: 'ACCEPTED'; vendorMsgId: string }
  | { kind: 'REJECTED'; status: number; retryAfterMs: number; reason: 'RATE_LIMIT' | 'UNAVAILABLE'; detail: string }
  | { kind: 'FAILED'; status: number; detail: string }
  | { kind: 'AMBIGUOUS'; detail: string };

export interface VendorClient {
  send(req: VendorRequest): Promise<VendorOutcome>;
}

/** Socket errors that prove the request never reached the vendor, so nothing can have been accepted. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

export function classifyStatus(status: number, headers: { get(name: string): string | null }, body: unknown): VendorOutcome {
  if (status === 202 || status === 200 || status === 201) {
    const id = (body as { id?: unknown } | null)?.id;
    // a 2xx without an id cannot be recorded as SENT: treat as ambiguous (the receipt will find it by clientRef)
    return typeof id === 'string' && id.length > 0 ? { kind: 'ACCEPTED', vendorMsgId: id } : { kind: 'AMBIGUOUS', detail: `HTTP ${status} without message id` };
  }
  const retryAfterMs = (() => {
    const ms = Number(headers.get('retry-after-ms'));
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 60_000);
    const s = Number(headers.get('retry-after'));
    return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, 60_000) : 0;
  })();
  if (status === 429) return { kind: 'REJECTED', status, retryAfterMs: retryAfterMs || 1000, reason: 'RATE_LIMIT', detail: 'HTTP 429' };
  if (status === 503) return { kind: 'REJECTED', status, retryAfterMs: retryAfterMs || 2000, reason: 'UNAVAILABLE', detail: 'HTTP 503' };
  if (status >= 400 && status < 500) return { kind: 'FAILED', status, detail: `HTTP ${status}` };
  return { kind: 'AMBIGUOUS', detail: `HTTP ${status}` };
}

export function classifyError(e: unknown): VendorOutcome {
  const err = e as { name?: string; code?: string; cause?: { code?: string; message?: string }; message?: string };
  const code = err?.cause?.code ?? err?.code;
  if (code && NOT_SENT_CODES.has(code)) return { kind: 'REJECTED', status: 0, retryAfterMs: 1000, reason: 'UNAVAILABLE', detail: code };
  // timeouts, resets, aborts, anything else: the request may have been processed
  return { kind: 'AMBIGUOUS', detail: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : (code ?? err?.cause?.message ?? err?.message ?? 'network error') };
}

export class HttpVendorClient implements VendorClient {
  constructor(
    readonly channel: VendorChannel,
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly callbackUrl: string | null = null,
  ) {}

  async send(req: VendorRequest): Promise<VendorOutcome> {
    try {
      const res = await fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ to: req.to, text: req.text, clientRef: req.clientRef, examId: req.examId, ...(this.callbackUrl ? { callbackUrl: this.callbackUrl } : {}) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        /* non-JSON or truncated body: classifyStatus decides from the status alone */
      }
      return classifyStatus(res.status, res.headers, body);
    } catch (e) {
      return classifyError(e);
    }
  }
}
