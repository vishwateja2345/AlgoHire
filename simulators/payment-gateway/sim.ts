import { randomUUID } from 'node:crypto';
import { AppError, hmacHex, sleep } from '@ph/kernel';
import type { Clock, Redis } from '@ph/kernel';
import { CONTROL_DEFAULTS, ControlPatchSchema } from './control';
import type { Control, ControlPatch, CounterKey } from './control';

/* ---------------------------------------------------------------------------------------------
 * The payment gateway as the Board's bank would behave on a bad day. Everything lives in Redis
 * (a restart loses nothing) and every time-dependent behaviour (order expiry, status lag, the
 * delay of duplicate callbacks, pending refunds) is measured on the EXAM clock of the order, so a
 * runner that advances the exam clock by an hour makes "the callback that arrives an hour late"
 * arrive immediately.
 * ------------------------------------------------------------------------------------------- */

export type TruthStatus = 'CREATED' | 'CAPTURED' | 'FAILED' | 'EXPIRED';
export type ReportedStatus = 'CREATED' | 'PENDING' | 'CAPTURED' | 'FAILED' | 'EXPIRED';

export interface OrderRec {
  orderId: string;
  /** what really happened to the money (the status query may lag behind or, in disagree mode, differ) */
  status: TruthStatus;
  amountPaise: number;
  currency: string;
  receipt: string;
  examId: string;
  notifyUrl: string;
  checkoutUrl: string;
  createdAtMs: number;
  capturedAtMs: number;
  visibleAtMs: number;
  captures: number;
  refundedPaise: number;
  /** set on the extra order a double capture creates */
  parentOrderId: string;
}

export interface OrderView {
  orderId: string;
  status: ReportedStatus;
  amountPaise: number;
  capturedAmountPaise: number;
  receipt: string;
  examId: string;
  captures: number;
  currency: string;
  checkoutUrl: string;
  createdAt: string;
}

export interface RefundView {
  refundId: string;
  refundRef: string;
  orderId: string;
  amountPaise: number;
  status: 'PROCESSED' | 'PENDING';
}

export interface SimDeps {
  redis: Redis;
  clock: Clock;
  webhookSecret: string;
  /** where the browser reaches this simulator (checkoutUrl) */
  publicUrl: string;
  /** key prefix; tests use their own so they never touch a running simulator's data */
  prefix?: string;
  fetchImpl?: typeof fetch;
  /** give up delivering a callback after this many attempts */
  maxDeliveryAttempts?: number;
}

type Outcome = 'success' | 'fail';

interface CbEntry {
  cbId: string;
  due: number;
  json: string;
}

const CREATE_LUA = `
-- KEYS: 1 idem key ('' = none), 2 order hash, 3 receipt set, 4 all-orders set
-- ARGV: 1 fingerprint, 2 order id, 3.. field/value pairs of the new order
if KEYS[1] ~= '' then
  local oid = redis.call('HGET', KEYS[1], 'orderId')
  if oid then
    if redis.call('HGET', KEYS[1], 'fp') ~= ARGV[1] then return {'conflict', oid} end
    return {'replay', oid}
  end
  redis.call('HSET', KEYS[1], 'orderId', ARGV[2], 'fp', ARGV[1])
  redis.call('EXPIRE', KEYS[1], 1209600)
end
redis.call('HSET', KEYS[2], unpack(ARGV, 3))
redis.call('SADD', KEYS[3], ARGV[2])
redis.call('SADD', KEYS[4], ARGV[2])
return {'created', ARGV[2]}
`;

// Moves a CREATED order to its end state and schedules its callbacks in ONE atomic step.
const PAY_LUA = `
-- KEYS: 1 order hash, 2 set of exams with callbacks, 3 callback queue of the exam
-- ARGV: 1 nowMs, 2 new status, 3 visibleAtMs, 4 examId, 5 callback key prefix, 6 callback count, then (cbId, due, json) triples
local st = redis.call('HGET', KEYS[1], 'status')
if not st then return {'missing'} end
if st ~= 'CREATED' then return {'state', st} end
if ARGV[2] == 'CAPTURED' then
  redis.call('HSET', KEYS[1], 'status', 'CAPTURED', 'captures', '1', 'capturedAtMs', ARGV[1], 'visibleAtMs', ARGV[3])
else
  redis.call('HSET', KEYS[1], 'status', ARGV[2], 'failedAtMs', ARGV[1])
end
local n = tonumber(ARGV[6])
for i = 0, n - 1 do
  local base = 7 + i * 3
  redis.call('SET', ARGV[5] .. ARGV[base], ARGV[base + 2])
  redis.call('ZADD', KEYS[3], ARGV[base + 1], ARGV[base])
end
if n > 0 then redis.call('SADD', KEYS[2], ARGV[4]) end
return {'ok'}
`;

const CAS_LUA = `
if redis.call('HGET', KEYS[1], 'status') == ARGV[1] then
  redis.call('HSET', KEYS[1], 'status', ARGV[2])
  return 1
end
return 0
`;

const TAKE_LUA = `
local v = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
if v > 0 then
  redis.call('HINCRBY', KEYS[1], ARGV[1], -1)
  return 1
end
return 0
`;

// Idempotent on refundRef; refuses to refund more than was captured.
const REFUND_LUA = `
-- KEYS: 1 refund hash, 2 order hash, 3 refunds set, 4 set of exams with callbacks, 5 callback queue of the exam
-- ARGV: 1 refundRef, 2 refundId, 3 amount, 4 dueMs, 5 examId, 6 callback key prefix, 7 callback count, then (cbId, due, json) triples
if redis.call('HGET', KEYS[1], 'refundId') then
  redis.call('HINCRBY', KEYS[1], 'calls', 1)
  return {'replay'}
end
if redis.call('HGET', KEYS[2], 'status') ~= 'CAPTURED' then return {'not_captured'} end
local captured = tonumber(redis.call('HGET', KEYS[2], 'amountPaise')) * tonumber(redis.call('HGET', KEYS[2], 'captures'))
local refunded = tonumber(redis.call('HGET', KEYS[2], 'refundedPaise') or '0')
local amt = tonumber(ARGV[3])
if refunded + amt > captured then return {'exceeds', tostring(captured - refunded)} end
redis.call('HINCRBY', KEYS[2], 'refundedPaise', amt)
redis.call('HSET', KEYS[1], 'refundId', ARGV[2], 'refundRef', ARGV[1], 'orderId', redis.call('HGET', KEYS[2], 'orderId'), 'amountPaise', ARGV[3], 'dueMs', ARGV[4], 'examId', ARGV[5], 'calls', '1')
redis.call('SADD', KEYS[3], ARGV[1])
local n = tonumber(ARGV[7])
for i = 0, n - 1 do
  local base = 8 + i * 3
  redis.call('SET', ARGV[6] .. ARGV[base], ARGV[base + 2])
  redis.call('ZADD', KEYS[5], ARGV[base + 1], ARGV[base])
end
if n > 0 then redis.call('SADD', KEYS[4], ARGV[5]) end
return {'created'}
`;

const CLAIM_LUA = `
-- KEYS: 1 callback queue of the exam, 2 in-flight set ; ARGV: 1 nowExamMs, 2 limit, 3 real-time deadline of the claim
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
for _, id in ipairs(ids) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZADD', KEYS[2], ARGV[3], id)
end
return ids
`;

const newOrderId = (): string => `order_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

function parseOrder(h: Record<string, string>): OrderRec | null {
  if (!h.orderId) return null;
  const n = (k: string): number => Number(h[k] ?? 0);
  return {
    orderId: h.orderId,
    status: h.status as TruthStatus,
    amountPaise: n('amountPaise'),
    currency: h.currency ?? 'INR',
    receipt: h.receipt ?? '',
    examId: h.examId ?? '',
    notifyUrl: h.notifyUrl ?? '',
    checkoutUrl: h.checkoutUrl ?? '',
    createdAtMs: n('createdAtMs'),
    capturedAtMs: n('capturedAtMs'),
    visibleAtMs: n('visibleAtMs'),
    captures: n('captures'),
    refundedPaise: n('refundedPaise'),
    parentOrderId: h.parentOrderId ?? '',
  };
}

export class GatewaySim {
  readonly prefix: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxAttempts: number;

  constructor(private readonly d: SimDeps) {
    this.prefix = d.prefix ?? 'pgw';
    this.fetchImpl = d.fetchImpl ?? fetch;
    this.maxAttempts = d.maxDeliveryAttempts ?? 10;
  }

  private k(s: string): string {
    return `${this.prefix}:${s}`;
  }

  /* ------------------------------------------------------------------ control & stats */

  async control(): Promise<Control> {
    const h = await this.d.redis.hgetall(this.k('control'));
    const out: Record<string, unknown> = { ...CONTROL_DEFAULTS };
    for (const [key, def] of Object.entries(CONTROL_DEFAULTS)) {
      const v = h[key];
      if (v === undefined) continue;
      out[key] = typeof def === 'number' ? Number(v) : typeof def === 'boolean' ? v === 'true' : v;
    }
    return out as unknown as Control;
  }

  async setControl(patch: ControlPatch): Promise<Control> {
    const clean = ControlPatchSchema.parse(patch);
    const entries = Object.entries(clean).filter(([, v]) => v !== undefined);
    if (entries.length) await this.d.redis.hset(this.k('control'), Object.fromEntries(entries.map(([key, v]) => [key, String(v)])));
    return this.control();
  }

  /**
   * Forget everything. Deletes through the simulator's own registries (orders, refunds, callback queues), never by scanning the
   * keyspace: Redis is shared with every other service and a SCAN would be linear in ALL their keys.
   */
  async reset(): Promise<void> {
    const r = this.d.redis;
    const keys = new Set<string>([this.k('control'), this.k('stats'), this.k('orders'), this.k('refunds'), this.k('cbexams'), this.k('cbinflight')]);
    const orderIds = await r.smembers(this.k('orders'));
    for (let i = 0; i < orderIds.length; i += 500) {
      const chunk = orderIds.slice(i, i + 500);
      const rows = await Promise.all(chunk.map((id) => r.hmget(this.k(`order:${id}`), 'receipt', 'idemKey')));
      chunk.forEach((id, n) => {
        keys.add(this.k(`order:${id}`));
        const [receipt, idemKey] = rows[n]!;
        if (receipt) keys.add(this.k(`receipt:${receipt}`));
        if (idemKey) keys.add(this.k(`idem:${idemKey}`));
      });
    }
    for (const ref of await r.smembers(this.k('refunds'))) keys.add(this.k(`refund:${ref}`));
    const cbIds = new Set<string>(await r.zrange(this.k('cbinflight'), 0, -1));
    for (const examId of await r.smembers(this.k('cbexams'))) {
      keys.add(this.k(`cbq:${examId}`));
      for (const id of await r.zrange(this.k(`cbq:${examId}`), 0, -1)) cbIds.add(id);
    }
    for (const id of cbIds) keys.add(this.k(`cb:${id}`));
    const all = [...keys];
    for (let i = 0; i < all.length; i += 500) await r.del(...all.slice(i, i + 500));
  }

  private async take(key: CounterKey): Promise<boolean> {
    return (await this.d.redis.eval(TAKE_LUA, 1, this.k('control'), key)) === 1;
  }

  private async incr(stat: string, by = 1): Promise<void> {
    await this.d.redis.hincrby(this.k('stats'), stat, by);
  }

  private async slow(ctl: Control): Promise<void> {
    if (ctl.latencyMs > 0) await sleep(ctl.latencyMs);
  }

  /** Ground truth for scenario oracles: what the gateway REALLY did, independent of what it told anybody. */
  async stats(): Promise<Record<string, unknown>> {
    const r = this.d.redis;
    const [orderIds, refundRefs, rawStats] = await Promise.all([r.smembers(this.k('orders')), r.smembers(this.k('refunds')), r.hgetall(this.k('stats'))]);
    // pipelined: the simulator is shared by every scenario, so the order set only grows and one round trip per order would not scale
    const hashes = async (keys: string[]): Promise<Array<Record<string, string>>> => {
      const out: Array<Record<string, string>> = [];
      for (let i = 0; i < keys.length; i += 500) {
        const pipe = r.pipeline();
        for (const key of keys.slice(i, i + 500)) pipe.hgetall(key);
        for (const [err, h] of (await pipe.exec()) ?? []) {
          if (err) throw err;
          out.push(h as Record<string, string>);
        }
      }
      return out;
    };
    const orders: OrderRec[] = [];
    for (const h of await hashes(orderIds.map((id) => this.k(`order:${id}`)))) {
      const o = parseOrder(h);
      if (o) orders.push(o);
    }
    const receipts: Record<string, { orders: string[]; captures: number; capturedPaise: number; refundedPaise: number }> = {};
    const byStatus: Record<string, number> = {};
    for (const o of orders) {
      byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
      const e = (receipts[o.receipt] ??= { orders: [], captures: 0, capturedPaise: 0, refundedPaise: 0 });
      e.orders.push(o.orderId);
      e.captures += o.captures;
      e.capturedPaise += o.captures * o.amountPaise;
      e.refundedPaise += o.refundedPaise;
    }
    const refunds: Record<string, unknown> = {};
    let refundedIssued = 0;
    const refundHashes = await hashes(refundRefs.map((ref) => this.k(`refund:${ref}`)));
    for (const [n, ref] of refundRefs.entries()) {
      const h = refundHashes[n]!;
      if (!h.refundId) continue;
      const now = this.d.clock.nowMs(h.examId);
      const processed = now >= Number(h.dueMs);
      if (processed) refundedIssued += Number(h.amountPaise);
      refunds[ref] = { refundId: h.refundId, orderId: h.orderId, amountPaise: Number(h.amountPaise), status: processed ? 'PROCESSED' : 'PENDING', calls: Number(h.calls), issued: processed ? 1 : 0 };
    }
    const cbPending = await Promise.all((await r.smembers(this.k('cbexams'))).map((e) => r.zcard(this.k(`cbq:${e}`))));
    const capturedPaise = Object.values(receipts).reduce((s, e) => s + e.capturedPaise, 0);
    const num = (k: string): number => Number(rawStats[k] ?? 0);
    return {
      orders: { total: orders.length, byStatus, createCalls: num('createCalls') },
      receipts,
      refunds,
      totals: {
        captures: Object.values(receipts).reduce((s, e) => s + e.captures, 0),
        capturedPaise,
        refundedPaise: orders.reduce((s, o) => s + o.refundedPaise, 0),
        refundsProcessedPaise: refundedIssued,
        netPaise: capturedPaise - orders.reduce((s, o) => s + o.refundedPaise, 0),
      },
      callbacks: { scheduled: num('cbScheduled'), sent: num('cbSent'), delivered: num('cbDelivered'), failed: num('cbFailed'), dropped: num('cbDropped'), abandoned: num('cbAbandoned'), pending: cbPending.reduce((s, n) => s + n, 0) },
    };
  }

  /* ------------------------------------------------------------------ orders */

  private async readOrder(orderId: string): Promise<OrderRec | null> {
    return parseOrder(await this.d.redis.hgetall(this.k(`order:${orderId}`)));
  }

  private view(o: OrderRec, nowMs: number): OrderView {
    const lagging = o.status === 'CAPTURED' && nowMs < o.visibleAtMs;
    const status: ReportedStatus = lagging ? 'PENDING' : o.status;
    const captured = status === 'CAPTURED';
    return {
      orderId: o.orderId,
      status,
      amountPaise: o.amountPaise,
      capturedAmountPaise: captured ? o.amountPaise * o.captures : 0,
      receipt: o.receipt,
      examId: o.examId,
      captures: captured ? o.captures : 0,
      currency: o.currency,
      checkoutUrl: o.checkoutUrl,
      createdAt: new Date(o.createdAtMs).toISOString(),
    };
  }

  private async expireIfDue(o: OrderRec, nowMs: number, ctl: Control): Promise<OrderRec> {
    if (o.status !== 'CREATED' || nowMs < o.createdAtMs + ctl.orderTtlSec * 1000) return o;
    await this.d.redis.eval(CAS_LUA, 1, this.k(`order:${o.orderId}`), 'CREATED', 'EXPIRED');
    return (await this.readOrder(o.orderId)) ?? o;
  }

  private async insertOrder(input: { amountPaise: number; currency: string; receipt: string; examId: string; notifyUrl: string; parentOrderId?: string }, idemKey: string | null): Promise<{ replay: boolean; orderId: string }> {
    const orderId = newOrderId();
    const now = this.d.clock.nowMs(input.examId);
    const fields: Array<[string, string]> = [
      ['orderId', orderId],
      ['status', 'CREATED'],
      ['amountPaise', String(input.amountPaise)],
      ['currency', input.currency],
      ['receipt', input.receipt],
      ['examId', input.examId],
      ['notifyUrl', input.notifyUrl],
      ['checkoutUrl', `${this.d.publicUrl}/checkout/${orderId}`],
      ['createdAtMs', String(now)],
      ['capturedAtMs', '0'],
      ['visibleAtMs', '0'],
      ['captures', '0'],
      ['refundedPaise', '0'],
      ['parentOrderId', input.parentOrderId ?? ''],
      ['idemKey', idemKey ?? ''],
    ];
    const fp = `${input.amountPaise}|${input.currency}|${input.receipt}|${input.examId}`;
    const res = (await this.d.redis.eval(
      CREATE_LUA,
      4,
      idemKey ? this.k(`idem:${idemKey}`) : '',
      this.k(`order:${orderId}`),
      this.k(`receipt:${input.receipt}`),
      this.k('orders'),
      fp,
      orderId,
      ...fields.flat(),
    )) as [string, string];
    if (res[0] === 'conflict') throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with different order details');
    return { replay: res[0] === 'replay', orderId: res[1] };
  }

  async createOrder(input: { amountPaise: number; currency: string; receipt: string; examId: string; notifyUrl: string }, idemKey: string | null): Promise<{ replay: boolean; order: OrderView }> {
    const ctl = await this.control();
    await this.slow(ctl);
    await this.incr('createCalls');
    if (await this.take('createFailCount')) throw new AppError(503, 'GATEWAY_UNAVAILABLE', 'payment gateway is unavailable');
    const lateAnswer = await this.take('createTimeoutCount');
    const { replay, orderId } = await this.insertOrder(input, idemKey);
    const rec = (await this.readOrder(orderId))!;
    // the order exists; the client simply never hears about it in time
    if (lateAnswer) await sleep(ctl.createTimeoutMs);
    return { replay, order: this.view(rec, this.d.clock.nowMs(rec.examId)) };
  }

  async getOrder(orderId: string): Promise<OrderView> {
    const ctl = await this.control();
    await this.slow(ctl);
    const rec = await this.readOrder(orderId);
    if (!rec) throw new AppError(404, 'ORDER_NOT_FOUND', `unknown order ${orderId}`);
    const now = this.d.clock.nowMs(rec.examId);
    return this.view(await this.expireIfDue(rec, now, ctl), now);
  }

  /** The order's validity window elapsed (what orderTtlSec does lazily, on demand). */
  async expire(orderId: string): Promise<OrderView> {
    const rec = await this.readOrder(orderId);
    if (!rec) throw new AppError(404, 'ORDER_NOT_FOUND', `unknown order ${orderId}`);
    await this.d.redis.eval(CAS_LUA, 1, this.k(`order:${orderId}`), 'CREATED', 'EXPIRED');
    return this.view((await this.readOrder(orderId))!, this.d.clock.nowMs(rec.examId));
  }

  /* ------------------------------------------------------------------ the customer at the bank */

  private buildCallbacks(ctl: Control, now: number, o: { type: string; orderId: string; receipt: string; amountPaise: number; examId: string; notifyUrl: string; extra?: Record<string, unknown> }, firstDue = now): { entries: CbEntry[]; dropped: number } {
    if (!o.notifyUrl || ctl.callbacksPerCapture === 0) return { entries: [], dropped: 0 };
    const eventId = `evt_${randomUUID()}`;
    // one body, sent N times: duplicates carry the same eventId, the same bytes and the same signature
    const body = JSON.stringify({ eventId, type: o.type, orderId: o.orderId, receipt: o.receipt, amountPaise: o.amountPaise, occurredAt: new Date(now).toISOString(), examId: o.examId, notes: { examId: o.examId }, ...(o.extra ?? {}) });
    const entries: CbEntry[] = [];
    let dropped = 0;
    for (let i = 0; i < ctl.callbacksPerCapture; i++) {
      if (i === 0 && ctl.dropFirstCallback) {
        dropped++;
        continue;
      }
      const cbId = `${eventId}#${i}`;
      entries.push({ cbId, due: firstDue + i * ctl.duplicateDelaySec * 1000, json: JSON.stringify({ cbId, examId: o.examId, eventId, type: o.type, orderId: o.orderId, notifyUrl: o.notifyUrl, attempt: 0, body }) });
    }
    return { entries, dropped };
  }

  /** What "the candidate pays at the bank" means. Returns the order that carries the capture (a NEW one on a double capture). */
  async pay(orderId: string, outcome: Outcome): Promise<{ order: OrderView; outcome: Outcome; callbacksScheduled: number; doubleCapture: boolean }> {
    const ctl = await this.control();
    await this.slow(ctl);
    let rec = await this.readOrder(orderId);
    if (!rec) throw new AppError(404, 'ORDER_NOT_FOUND', `unknown order ${orderId}`);
    const now = this.d.clock.nowMs(rec.examId);
    rec = await this.expireIfDue(rec, now, ctl);

    let doubleCapture = false;
    if (rec.status === 'CAPTURED') {
      if (!ctl.doubleCapture || outcome === 'fail') throw new AppError(409, 'ORDER_ALREADY_CAPTURED', `order ${orderId} is already paid`, this.view(rec, now));
      // the user pays again: the bank takes the money a second time, under a new order of the same receipt
      const extra = await this.insertOrder({ amountPaise: rec.amountPaise, currency: rec.currency, receipt: rec.receipt, examId: rec.examId, notifyUrl: rec.notifyUrl, parentOrderId: rec.orderId }, null);
      rec = (await this.readOrder(extra.orderId))!;
      doubleCapture = true;
    } else if (rec.status !== 'CREATED') {
      throw new AppError(409, 'ORDER_NOT_PAYABLE', `order ${orderId} is ${rec.status}`, this.view(rec, now));
    }

    // truth (what happened to the money) and the callback (what the gateway tells the merchant) can differ
    const success = outcome === 'success';
    const truth: TruthStatus = success && ctl.statusDisagree !== 'callback_success_status_failed' ? 'CAPTURED' : 'FAILED';
    const callbackType = success ? (ctl.statusDisagree === 'callback_failed_status_success' ? 'payment.failed' : 'payment.captured') : 'payment.failed';
    const { entries, dropped } = this.buildCallbacks(ctl, now, { type: callbackType, orderId: rec.orderId, receipt: rec.receipt, amountPaise: rec.amountPaise, examId: rec.examId, notifyUrl: rec.notifyUrl });

    const res = (await this.d.redis.eval(
      PAY_LUA,
      3,
      this.k(`order:${rec.orderId}`),
      this.k('cbexams'),
      this.k(`cbq:${rec.examId}`),
      String(now),
      truth,
      String(now + ctl.statusLagSec * 1000),
      rec.examId,
      this.k('cb:'),
      String(entries.length),
      ...entries.flatMap((e) => [e.cbId, String(e.due), e.json]),
    )) as string[];
    if (res[0] === 'state') throw new AppError(409, 'ORDER_NOT_PAYABLE', `order ${rec.orderId} is ${res[1]}`);
    if (res[0] !== 'ok') throw new AppError(404, 'ORDER_NOT_FOUND', `unknown order ${rec.orderId}`);
    await this.incr('cbScheduled', entries.length);
    if (dropped) await this.incr('cbDropped', dropped);
    return { order: this.view((await this.readOrder(rec.orderId))!, now), outcome, callbacksScheduled: entries.length, doubleCapture };
  }

  /* ------------------------------------------------------------------ refunds */

  async refund(orderId: string, input: { amountPaise: number; refundRef: string }): Promise<RefundView> {
    const ctl = await this.control();
    await this.slow(ctl);
    if (await this.take('refundFailCount')) throw new AppError(503, 'GATEWAY_UNAVAILABLE', 'payment gateway is unavailable');
    const lateAnswer = await this.take('refundTimeoutCount');
    const rec = await this.readOrder(orderId);
    if (!rec) throw new AppError(404, 'ORDER_NOT_FOUND', `unknown order ${orderId}`);
    const now = this.d.clock.nowMs(rec.examId);
    const refundId = `rfnd_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const dueMs = now + ctl.refundPendingSec * 1000;
    const { entries } = this.buildCallbacks(ctl, now, { type: 'refund.processed', orderId, receipt: rec.receipt, amountPaise: input.amountPaise, examId: rec.examId, notifyUrl: rec.notifyUrl, extra: { refundRef: input.refundRef, refundId } }, dueMs);
    const res = (await this.d.redis.eval(
      REFUND_LUA,
      5,
      this.k(`refund:${input.refundRef}`),
      this.k(`order:${orderId}`),
      this.k('refunds'),
      this.k('cbexams'),
      this.k(`cbq:${rec.examId}`),
      input.refundRef,
      refundId,
      String(input.amountPaise),
      String(dueMs),
      rec.examId,
      this.k('cb:'),
      String(entries.length),
      ...entries.flatMap((e) => [e.cbId, String(e.due), e.json]),
    )) as string[];
    if (res[0] === 'not_captured') throw new AppError(409, 'ORDER_NOT_CAPTURED', `order ${orderId} has no captured money to refund`);
    if (res[0] === 'exceeds') throw new AppError(422, 'REFUND_EXCEEDS_CAPTURE', `refund exceeds the refundable amount (${res[1]} paise left)`);
    if (res[0] === 'created') await this.incr('cbScheduled', entries.length);
    const h = await this.d.redis.hgetall(this.k(`refund:${input.refundRef}`));
    if (lateAnswer) await sleep(ctl.createTimeoutMs);
    return { refundId: h.refundId!, refundRef: input.refundRef, orderId: h.orderId!, amountPaise: Number(h.amountPaise), status: this.d.clock.nowMs(h.examId) >= Number(h.dueMs) ? 'PROCESSED' : 'PENDING' };
  }

  /* ------------------------------------------------------------------ callback delivery */

  /** One pass of the scheduler: deliver every callback whose (exam-clock) time has come. Safe to run on several replicas. */
  async tick(): Promise<{ delivered: number; failed: number }> {
    const r = this.d.redis;
    await this.recoverInflight();
    let delivered = 0;
    let failed = 0;
    for (const examId of await r.smembers(this.k('cbexams'))) {
      const now = this.d.clock.nowMs(examId);
      const ids = (await r.eval(CLAIM_LUA, 2, this.k(`cbq:${examId}`), this.k('cbinflight'), String(now), '50', String(Date.now() + 30_000))) as string[];
      const results = await Promise.all(ids.map((id) => this.deliver(id, examId, now)));
      for (const ok of results) ok ? delivered++ : failed++;
    }
    return { delivered, failed };
  }

  // A replica that died between claiming and finishing leaves the callback in "in flight": give it back.
  private async recoverInflight(): Promise<void> {
    const r = this.d.redis;
    const stale = await r.zrangebyscore(this.k('cbinflight'), '-inf', Date.now(), 'LIMIT', 0, 50);
    for (const id of stale) {
      const raw = await r.get(this.k(`cb:${id}`));
      if (raw) await r.zadd(this.k(`cbq:${(JSON.parse(raw) as { examId: string }).examId}`), 0, id);
      await r.zrem(this.k('cbinflight'), id);
    }
  }

  private async deliver(cbId: string, examId: string, now: number): Promise<boolean> {
    const r = this.d.redis;
    const raw = await r.get(this.k(`cb:${cbId}`));
    if (!raw) {
      await r.zrem(this.k('cbinflight'), cbId);
      return true;
    }
    const rec = JSON.parse(raw) as { notifyUrl: string; body: string; attempt: number; eventId: string };
    await this.incr('cbSent');
    let ok = false;
    try {
      const res = await this.fetchImpl(rec.notifyUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-signature': `sha256=${hmacHex(this.d.webhookSecret, rec.body)}`,
          'x-gateway-event-id': rec.eventId,
          'x-gateway-attempt': String(rec.attempt + 1),
        },
        body: rec.body,
        signal: AbortSignal.timeout(5_000),
      });
      await res.arrayBuffer().catch(() => undefined);
      ok = res.status >= 200 && res.status < 300;
    } catch {
      ok = false;
    }
    if (ok) {
      await this.incr('cbDelivered');
      await r.del(this.k(`cb:${cbId}`));
      await r.zrem(this.k('cbinflight'), cbId);
      return true;
    }
    await this.incr('cbFailed');
    const attempt = rec.attempt + 1;
    if (attempt >= this.maxAttempts) {
      await this.incr('cbAbandoned');
      await r.del(this.k(`cb:${cbId}`));
    } else {
      await r.set(this.k(`cb:${cbId}`), JSON.stringify({ ...JSON.parse(raw), attempt }));
      await r.zadd(this.k(`cbq:${examId}`), now + Math.min(60, 2 ** attempt) * 1000, cbId);
    }
    await r.zrem(this.k('cbinflight'), cbId);
    return false;
  }
}
