import { serviceUrl } from '@ph/contracts';
import { HttpError, TransientError, callJson } from '@ph/kernel';
import type { GatewayOrder, GatewayStatus } from './domain';

/**
 * What the payments service needs from a payment gateway. Every call returns a typed OUTCOME instead of throwing, because the
 * difference between "the gateway said no" and "we do not know" decides whether money may be treated as failed:
 *   rejected = a definitive 4xx answer (nothing was created / done)
 *   unknown  = timeout, network error, 5xx, open circuit: the request may or may not have been executed
 */
export type Unknown = { kind: 'unknown'; reason: 'timeout' | 'network' | 'http_5xx' | 'circuit_open'; httpStatus?: number };
export type Rejected = { kind: 'rejected'; httpStatus: number; body: unknown };

export type CreateOrderResult = { kind: 'created'; orderId: string; checkoutUrl: string | null; status: string } | Rejected | Unknown;
export type OrderQueryResult = { kind: 'order'; order: GatewayOrder } | { kind: 'not_found' } | Unknown;
export type RefundResult = { kind: 'ok'; refundId: string; status: 'PROCESSED' | 'PENDING' } | Rejected | Unknown;

export interface GatewayClient {
  /** Idempotent on `idempotencyKey` (= the intent id): the same key always yields the same order. */
  createOrder(i: { amountPaise: number; receipt: string; examId: string; notifyUrl: string; idempotencyKey: string }): Promise<CreateOrderResult>;
  getOrder(orderId: string): Promise<OrderQueryResult>;
  /** Idempotent on `refundRef`. */
  refund(orderId: string, i: { amountPaise: number; refundRef: string }): Promise<RefundResult>;
}

function classify(e: unknown): Unknown | Rejected {
  if (e instanceof HttpError) {
    if (e.status >= 500) return { kind: 'unknown', reason: 'http_5xx', httpStatus: e.status };
    // 408/429 mean "try again", not "no"
    if (e.status === 408 || e.status === 429) return { kind: 'unknown', reason: 'http_5xx', httpStatus: e.status };
    return { kind: 'rejected', httpStatus: e.status, body: e.body };
  }
  if (e instanceof TransientError) return { kind: 'unknown', reason: 'circuit_open' };
  const name = (e as { name?: string })?.name;
  return { kind: 'unknown', reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network' };
}

const STATUSES: GatewayStatus[] = ['CREATED', 'PENDING', 'CAPTURED', 'FAILED', 'EXPIRED'];

function toOrder(b: any): GatewayOrder | null {
  if (!b || typeof b.orderId !== 'string' || !STATUSES.includes(b.status)) return null;
  return {
    orderId: b.orderId,
    status: b.status,
    amountPaise: Number(b.amountPaise),
    capturedAmountPaise: Number(b.capturedAmountPaise ?? 0),
    receipt: String(b.receipt ?? ''),
    examId: String(b.examId ?? ''),
    captures: Number(b.captures ?? 0),
  };
}

export class HttpGatewayClient implements GatewayClient {
  constructor(
    private readonly baseUrl: string = serviceUrl('payment-gateway'),
    private readonly timeoutMs = 4_000,
  ) {}

  async createOrder(i: { amountPaise: number; receipt: string; examId: string; notifyUrl: string; idempotencyKey: string }): Promise<CreateOrderResult> {
    try {
      const r = await callJson<{ orderId?: string; status?: string; checkoutUrl?: string }>(this.baseUrl, '/v1/orders', {
        method: 'POST',
        body: { amountPaise: i.amountPaise, currency: 'INR', receipt: i.receipt, examId: i.examId, notifyUrl: i.notifyUrl },
        headers: { 'idempotency-key': i.idempotencyKey },
        timeoutMs: this.timeoutMs,
      });
      if (typeof r.body?.orderId !== 'string') return { kind: 'unknown', reason: 'http_5xx', httpStatus: r.status }; // an answer we cannot read is not an answer
      return { kind: 'created', orderId: r.body.orderId, checkoutUrl: r.body.checkoutUrl ?? null, status: r.body.status ?? 'CREATED' };
    } catch (e) {
      return classify(e);
    }
  }

  async getOrder(orderId: string): Promise<OrderQueryResult> {
    try {
      const r = await callJson(this.baseUrl, `/v1/orders/${encodeURIComponent(orderId)}`, { timeoutMs: this.timeoutMs, ok: [404] });
      if (r.status === 404) return { kind: 'not_found' };
      const order = toOrder(r.body);
      return order ? { kind: 'order', order } : { kind: 'unknown', reason: 'http_5xx', httpStatus: r.status };
    } catch (e) {
      return classify(e) as Unknown;
    }
  }

  async refund(orderId: string, i: { amountPaise: number; refundRef: string }): Promise<RefundResult> {
    try {
      const r = await callJson<{ refundId?: string; status?: string }>(this.baseUrl, `/v1/orders/${encodeURIComponent(orderId)}/refunds`, {
        method: 'POST',
        body: { amountPaise: i.amountPaise, refundRef: i.refundRef },
        timeoutMs: this.timeoutMs,
      });
      if (typeof r.body?.refundId !== 'string') return { kind: 'unknown', reason: 'http_5xx', httpStatus: r.status };
      return { kind: 'ok', refundId: r.body.refundId, status: r.body.status === 'PROCESSED' ? 'PROCESSED' : 'PENDING' };
    } catch (e) {
      return classify(e);
    }
  }
}
