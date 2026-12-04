import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeClock, createHttpApp, createRedis, hmacHex, loadConfig, sleep } from '@ph/kernel';
import type { Redis } from '@ph/kernel';
import { simRoutes } from '../../simulators/payment-gateway/routes';
import { GatewaySim } from '../../simulators/payment-gateway/sim';

/**
 * The payment-gateway simulator is part of the proof: scenarios believe its ground truth (/_stats), so it must itself be
 * idempotent, restart-safe and clock-driven. Everything here goes through the real HTTP routes with a real Redis.
 */
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const SECRET = 'sim-test-secret';
const EXAM = 'exam-sim-test';

let redis: Redis;
let clock: FakeClock;
let sim: GatewaySim;
let server: http.Server;
let base: string;
let merchant: Awaited<ReturnType<typeof startMerchant>>;
const prefix = `pgwtest:${Math.random().toString(36).slice(2, 10)}`;

function startMerchant() {
  const received: Array<{ body: string; sig: string; json: any }> = [];
  const state = { status: 200, failNext: 0 };
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      received.push({ body, sig: String(req.headers['x-gateway-signature'] ?? ''), json: JSON.parse(body) });
      if (state.failNext > 0) {
        state.failNext--;
        res.statusCode = 500;
      } else res.statusCode = state.status;
      res.end('ok');
    });
  });
  return new Promise<{ url: string; received: typeof received; state: typeof state; close: () => Promise<void> }>((resolve) =>
    srv.listen(0, () => resolve({ url: `http://localhost:${(srv.address() as AddressInfo).port}/hook`, received, state, close: () => new Promise((r) => srv.close(() => r())) })),
  );
}

const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const createOrder = (receipt: string, key: string | null, extra: Record<string, unknown> = {}) =>
  api('POST', '/v1/orders', { amountPaise: 50_000, currency: 'INR', receipt, examId: EXAM, notifyUrl: merchant.url, ...extra }, key ? { 'idempotency-key': key } : {});
const stats = async () => (await api('GET', '/_stats')).body;
const setControl = (patch: Record<string, unknown>) => api('PUT', '/_control', patch);

beforeAll(async () => {
  redis = createRedis(REDIS);
  clock = new FakeClock();
  sim = new GatewaySim({ redis, clock, webhookSecret: SECRET, publicUrl: 'http://bank.test', prefix });
  merchant = await startMerchant();
  const cfg = loadConfig('payment-gateway', 0, { database: false });
  const app = createHttpApp({ cfg, routes: simRoutes(sim), pool: null, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await sim.reset();
  await merchant.close();
  await new Promise((r) => server.close(r));
  redis.disconnect();
});
beforeEach(async () => {
  await sim.reset();
  merchant.received.length = 0;
  merchant.state.status = 200;
  merchant.state.failNext = 0;
});

describe('payment-gateway simulator: orders', () => {
  it('create is idempotent: the same key is the same order, even when 20 requests race', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => createOrder('rcpt-1', 'key-1')));
    const ids = new Set(results.map((r) => r.body.orderId));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    expect((await stats()).orders.total).toBe(1);

    const other = await createOrder('rcpt-2', 'key-2');
    expect(other.body.orderId).not.toBe([...ids][0]);
  });

  it('the same key with different order details is refused, not silently re-used', async () => {
    await createOrder('rcpt-1', 'key-1');
    const clash = await createOrder('rcpt-OTHER', 'key-1');
    expect(clash.status).toBe(422);
    expect(clash.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('createTimeoutCount: the order IS created but the answer comes too late; retrying with the key returns that order', async () => {
    await setControl({ createTimeoutCount: 1, createTimeoutMs: 600 });
    const late = await fetch(`${base}/v1/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'key-t' },
      body: JSON.stringify({ amountPaise: 50_000, receipt: 'rcpt-t', examId: EXAM, notifyUrl: merchant.url }),
      signal: AbortSignal.timeout(150),
    }).then(
      () => 'answered',
      () => 'client timed out',
    );
    expect(late).toBe('client timed out');
    expect((await stats()).orders.total).toBe(1); // created although nobody heard about it
    const retry = await createOrder('rcpt-t', 'key-t');
    expect(retry.status).toBe(200);
    expect(retry.body.idempotentReplay).toBe(true);
    expect((await stats()).orders.total).toBe(1);
    expect((await api('GET', '/_control')).body.createTimeoutCount).toBe(0); // consumed exactly once
  });

  it('createFailCount: 503 and nothing is created', async () => {
    await setControl({ createFailCount: 2 });
    expect((await createOrder('rcpt-f', 'key-f')).status).toBe(503);
    expect((await createOrder('rcpt-f', 'key-f')).status).toBe(503);
    expect((await stats()).orders.total).toBe(0);
    expect((await createOrder('rcpt-f', 'key-f')).status).toBe(201);
    expect((await stats()).orders.total).toBe(1);
  });

  it('unknown orders are 404; unpaid orders expire on the exam clock and can no longer be paid', async () => {
    expect((await api('GET', '/v1/orders/order_nope')).status).toBe(404);
    const o = (await createOrder('rcpt-e', 'key-e')).body.orderId as string;
    expect((await api('GET', `/v1/orders/${o}`)).body.status).toBe('CREATED');
    clock.advance(2 * 86_400_000, EXAM);
    expect((await api('GET', `/v1/orders/${o}`)).body.status).toBe('EXPIRED');
    const pay = await api('POST', `/v1/orders/${o}/pay`, {});
    expect(pay.status).toBe(409);
    expect(pay.body.error.code).toBe('ORDER_NOT_PAYABLE');
    clock.advance(-2 * 86_400_000, EXAM);
  });

  it('validates control updates strictly', async () => {
    expect((await setControl({ callbacksPerCapture: -1 })).status).toBe(400);
    expect((await setControl({ nonsense: 1 })).status).toBe(400);
    const ok = await setControl({ callbacksPerCapture: 2, statusDisagree: 'callback_failed_status_success' });
    expect(ok.body).toMatchObject({ callbacksPerCapture: 2, statusDisagree: 'callback_failed_status_success', duplicateDelaySec: 3600 });
  });

  it('POST /_reset forgets every order, refund and callback and restores the default switches', async () => {
    const o = (await createOrder('rst', 'k-rst')).body.orderId as string;
    await setControl({ callbacksPerCapture: 3, createFailCount: 4 });
    await api('POST', `/v1/orders/${o}/pay`, {});
    expect((await stats()).orders.total).toBe(1);
    expect((await api('POST', '/_reset')).body).toEqual({ reset: true });
    expect((await stats()).orders.total).toBe(0);
    expect((await stats()).callbacks).toMatchObject({ scheduled: 0, pending: 0 });
    expect((await api('GET', '/_control')).body).toMatchObject({ callbacksPerCapture: 1, createFailCount: 0 });
    expect((await api('GET', `/v1/orders/${o}`)).status).toBe(404);
    await sim.tick();
    expect(merchant.received).toHaveLength(0); // the scheduled callback went with it
  });

  it('POST /v1/orders/:id/expire lets an unpaid order lapse; a paid order cannot', async () => {
    const o = (await createOrder('exp', 'k-exp')).body.orderId as string;
    expect((await api('POST', `/v1/orders/${o}/expire`)).body.status).toBe('EXPIRED');
    expect((await api('POST', `/v1/orders/${o}/pay`, {})).status).toBe(409);
    const paid = (await createOrder('exp2', 'k-exp2')).body.orderId as string;
    await api('POST', `/v1/orders/${paid}/pay`, {});
    expect((await api('POST', `/v1/orders/${paid}/expire`)).body.status).toBe('CAPTURED');
    expect((await api('POST', '/v1/orders/order_nope/expire')).status).toBe(404);
  });

  it('serves a hosted checkout page for an order and a 404 for an unknown one', async () => {
    const o = (await createOrder('chk', 'k-chk')).body.orderId as string;
    const page = await fetch(`${base}/checkout/${o}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain(o);
    expect(html).toContain(`/v1/orders/${o}/pay`);
    expect((await fetch(`${base}/checkout/order_nope`)).status).toBe(404);
  });

  it('latencyMs slows every gateway call down', async () => {
    const o = (await createOrder('lat', 'k-lat')).body.orderId as string;
    await setControl({ latencyMs: 250 });
    const t0 = Date.now();
    await api('GET', `/v1/orders/${o}`);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(240);
  });
});

describe('payment-gateway simulator: the customer pays, callbacks follow the exam clock', () => {
  const orderFor = async (receipt: string, key = `k-${receipt}`) => (await createOrder(receipt, key)).body.orderId as string;

  it('a payment captures the order and sends ONE signed callback; the query agrees', async () => {
    const o = await orderFor('r1');
    const pay = await api('POST', `/v1/orders/${o}/pay`, {});
    expect(pay.body).toMatchObject({ outcome: 'success', callbacksScheduled: 1, order: { status: 'CAPTURED', capturedAmountPaise: 50_000, captures: 1 } });
    await sim.tick();
    expect(merchant.received).toHaveLength(1);
    const cb = merchant.received[0]!;
    expect(cb.sig).toBe(`sha256=${hmacHex(SECRET, cb.body)}`);
    expect(cb.json).toMatchObject({ type: 'payment.captured', orderId: o, receipt: 'r1', amountPaise: 50_000, examId: EXAM });
    expect(cb.json.eventId).toMatch(/^evt_/);
    expect((await api('GET', `/v1/orders/${o}`)).body).toMatchObject({ status: 'CAPTURED', capturedAmountPaise: 50_000, receipt: 'r1', examId: EXAM, captures: 1 });
    const s = await stats();
    expect(s.receipts.r1).toMatchObject({ captures: 1, capturedPaise: 50_000 });
    expect(s.callbacks).toMatchObject({ sent: 1, delivered: 1, failed: 0 });
  });

  it('a second pay of a paid order is refused (it is not a free retry)', async () => {
    const o = await orderFor('r1');
    await api('POST', `/v1/orders/${o}/pay`, {});
    const again = await api('POST', `/v1/orders/${o}/pay`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ORDER_ALREADY_CAPTURED');
    expect((await stats()).receipts.r1.captures).toBe(1);
  });

  it('duplicate callback: same eventId, same bytes, same signature; the second copy arrives only when the exam clock has moved an hour', async () => {
    await setControl({ callbacksPerCapture: 2 });
    const o = await orderFor('r2');
    await api('POST', `/v1/orders/${o}/pay`, {});
    await sim.tick();
    expect(merchant.received).toHaveLength(1);

    await sleep(50);
    await sim.tick();
    expect(merchant.received).toHaveLength(1); // still an hour away

    clock.advance(3_600_000, EXAM);
    await sim.tick();
    expect(merchant.received).toHaveLength(2);
    const [a, b] = merchant.received;
    expect(b!.json.eventId).toBe(a!.json.eventId);
    expect(b!.body).toBe(a!.body);
    expect(b!.sig).toBe(a!.sig);
    expect((await stats()).receipts.r2.captures).toBe(1); // two callbacks, ONE capture
    clock.advance(-3_600_000, EXAM);
  });

  it('dropFirstCallback loses the first copy: with one copy nothing is ever delivered, with two only the late one', async () => {
    await setControl({ dropFirstCallback: true });
    const o1 = await orderFor('r3');
    await api('POST', `/v1/orders/${o1}/pay`, {});
    await sim.tick();
    expect(merchant.received).toHaveLength(0);
    expect((await stats()).callbacks).toMatchObject({ dropped: 1, scheduled: 0 });
    expect((await api('GET', `/v1/orders/${o1}`)).body.status).toBe('CAPTURED'); // the money moved regardless

    await setControl({ callbacksPerCapture: 2, duplicateDelaySec: 120 });
    const o2 = await orderFor('r4');
    await api('POST', `/v1/orders/${o2}/pay`, {});
    await sim.tick();
    expect(merchant.received).toHaveLength(0);
    clock.advance(120_000, EXAM);
    await sim.tick();
    expect(merchant.received).toHaveLength(1);
    clock.advance(-120_000, EXAM);
  });

  it('statusLagSec: the query says PENDING while the callback already claims success', async () => {
    await setControl({ statusLagSec: 90 });
    const o = await orderFor('r5');
    await api('POST', `/v1/orders/${o}/pay`, {});
    await sim.tick();
    expect(merchant.received[0]!.json.type).toBe('payment.captured');
    expect((await api('GET', `/v1/orders/${o}`)).body).toMatchObject({ status: 'PENDING', capturedAmountPaise: 0 });
    clock.advance(91_000, EXAM);
    expect((await api('GET', `/v1/orders/${o}`)).body).toMatchObject({ status: 'CAPTURED', capturedAmountPaise: 50_000 });
    clock.advance(-91_000, EXAM);
  });

  it('statusDisagree: callback says success but the order is FAILED (no money), or says failed while the money moved', async () => {
    await setControl({ statusDisagree: 'callback_success_status_failed' });
    const o1 = await orderFor('r6');
    await api('POST', `/v1/orders/${o1}/pay`, {});
    await sim.tick();
    expect(merchant.received[0]!.json.type).toBe('payment.captured');
    expect((await api('GET', `/v1/orders/${o1}`)).body.status).toBe('FAILED');
    expect((await stats()).receipts.r6.captures).toBe(0);

    await setControl({ statusDisagree: 'callback_failed_status_success' });
    const o2 = await orderFor('r7');
    await api('POST', `/v1/orders/${o2}/pay`, {});
    await sim.tick();
    expect(merchant.received[1]!.json.type).toBe('payment.failed');
    expect((await api('GET', `/v1/orders/${o2}`)).body.status).toBe('CAPTURED');
    expect((await stats()).receipts.r7.captures).toBe(1);
  });

  it('a failed payment: FAILED order, payment.failed callback, nothing captured', async () => {
    const o = await orderFor('r8');
    await api('POST', `/v1/orders/${o}/pay`, { outcome: 'fail' });
    await sim.tick();
    expect(merchant.received[0]!.json.type).toBe('payment.failed');
    expect((await api('GET', `/v1/orders/${o}`)).body.status).toBe('FAILED');
    expect((await stats()).totals.captures).toBe(0);
  });

  it('doubleCapture: the user pays twice, the second capture lands on a NEW order of the same receipt', async () => {
    await setControl({ doubleCapture: true });
    const o1 = await orderFor('r9');
    const first = await api('POST', `/v1/orders/${o1}/pay`, {});
    const second = await api('POST', `/v1/orders/${o1}/pay`, {});
    expect(first.body.doubleCapture).toBe(false);
    expect(second.body.doubleCapture).toBe(true);
    expect(second.body.order.orderId).not.toBe(o1);
    expect(second.body.order).toMatchObject({ receipt: 'r9', status: 'CAPTURED' });
    const s = await stats();
    expect(s.receipts.r9).toMatchObject({ captures: 2, capturedPaise: 100_000 });
    expect(s.receipts.r9.orders).toHaveLength(2);
    await sim.tick();
    expect(merchant.received.map((m) => m.json.orderId).sort()).toEqual([o1, second.body.order.orderId].sort());
    expect(new Set(merchant.received.map((m) => m.json.eventId)).size).toBe(2); // two real events, not a duplicate
  });

  it('callbacks the merchant rejects are retried (same eventId) on the exam clock until accepted', async () => {
    merchant.state.failNext = 2;
    const o = await orderFor('r10');
    await api('POST', `/v1/orders/${o}/pay`, {});
    await sim.tick();
    expect(merchant.received).toHaveLength(1);
    clock.advance(5_000, EXAM);
    await sim.tick();
    clock.advance(10_000, EXAM);
    await sim.tick();
    expect(merchant.received).toHaveLength(3);
    expect(new Set(merchant.received.map((m) => m.json.eventId)).size).toBe(1);
    expect((await stats()).callbacks).toMatchObject({ sent: 3, delivered: 1, failed: 2, abandoned: 0 });
    clock.advance(-15_000, EXAM);
  });
});

describe('payment-gateway simulator: refunds', () => {
  const paidOrder = async (receipt: string) => {
    const o = (await createOrder(receipt, `k-${receipt}`)).body.orderId as string;
    await api('POST', `/v1/orders/${o}/pay`, {});
    return o;
  };

  it('a refund is idempotent on refundRef: one refund however often it is asked for', async () => {
    const o = await paidOrder('p1');
    const first = await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'objection:1' });
    const again = await Promise.all(Array.from({ length: 5 }, () => api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'objection:1' })));
    expect(first.body).toMatchObject({ status: 'PROCESSED', refundRef: 'objection:1' });
    expect(new Set(again.map((r) => r.body.refundId))).toEqual(new Set([first.body.refundId]));
    const s = await stats();
    expect(s.refunds['objection:1']).toMatchObject({ amountPaise: 10_000, calls: 6, issued: 1 });
    expect(s.receipts.p1.refundedPaise).toBe(10_000);
    expect(s.totals).toMatchObject({ capturedPaise: 50_000, refundedPaise: 10_000, netPaise: 40_000 });
  });

  it('never refunds more than was captured, and not an order that was never paid', async () => {
    const o = await paidOrder('p2');
    for (let i = 0; i < 5; i++) expect((await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: `r${i}` })).status).toBe(200);
    const over = await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'r-over' });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('REFUND_EXCEEDS_CAPTURE');
    const unpaid = (await createOrder('p3', 'k-p3')).body.orderId as string;
    expect((await api('POST', `/v1/orders/${unpaid}/refunds`, { amountPaise: 100, refundRef: 'x' })).status).toBe(409);
    expect((await api('POST', `/v1/orders/order_missing/refunds`, { amountPaise: 100, refundRef: 'y' })).status).toBe(404);
    expect((await stats()).totals.refundedPaise).toBe(50_000);
  });

  it('refundFailCount answers 503 without refunding; refundTimeoutCount refunds although the client gave up, and a retry sees the same refund', async () => {
    const o = await paidOrder('p4');
    await setControl({ refundFailCount: 1, refundTimeoutCount: 1, createTimeoutMs: 500 });
    expect((await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'rf' })).status).toBe(503);
    expect((await stats()).totals.refundedPaise).toBe(0);
    const gaveUp = await fetch(`${base}/v1/orders/${o}/refunds`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amountPaise: 10_000, refundRef: 'rf' }), signal: AbortSignal.timeout(100) }).then(
      () => 'answered',
      () => 'client timed out',
    );
    expect(gaveUp).toBe('client timed out');
    expect((await stats()).totals.refundedPaise).toBe(10_000);
    const retry = await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'rf' });
    expect(retry.status).toBe(200);
    expect((await stats()).totals.refundedPaise).toBe(10_000);
    // the 503 never reached the refund logic: one call created the refund (answer too late), the retry replayed it
    expect((await stats()).refunds.rf.calls).toBe(2);
  });

  it('refundPendingSec: PENDING until the exam clock passes, then PROCESSED with exactly one refund.processed callback', async () => {
    const o = await paidOrder('p5');
    await sim.tick();
    merchant.received.length = 0;
    await setControl({ refundPendingSec: 300 });
    const r = await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'slow' });
    expect(r.body.status).toBe('PENDING');
    await sim.tick();
    expect(merchant.received).toHaveLength(0);
    clock.advance(301_000, EXAM);
    expect((await api('POST', `/v1/orders/${o}/refunds`, { amountPaise: 10_000, refundRef: 'slow' })).body.status).toBe('PROCESSED');
    await sim.tick();
    expect(merchant.received).toHaveLength(1);
    expect(merchant.received[0]!.json).toMatchObject({ type: 'refund.processed', refundRef: 'slow', refundId: r.body.refundId, orderId: o, amountPaise: 10_000 });
    clock.advance(-301_000, EXAM);
  });
});

describe('payment-gateway simulator: state survives the process', () => {
  it('a fresh simulator instance on the same Redis sees the orders and delivers the callbacks the old one scheduled', async () => {
    const o = (await createOrder('s1', 'k-s1')).body.orderId as string;
    await api('POST', `/v1/orders/${o}/pay`, {});
    const reborn = new GatewaySim({ redis, clock, webhookSecret: SECRET, publicUrl: 'http://bank.test', prefix });
    expect((await reborn.getOrder(o)).status).toBe('CAPTURED');
    await reborn.tick();
    expect(merchant.received).toHaveLength(1);
    await sim.tick();
    expect(merchant.received).toHaveLength(1); // delivered once, not once per replica
  });

  it('two replicas ticking concurrently deliver each callback once', async () => {
    const other = new GatewaySim({ redis, clock, webhookSecret: SECRET, publicUrl: 'http://bank.test', prefix });
    for (let i = 0; i < 12; i++) {
      const o = (await createOrder(`m${i}`, `k-m${i}`)).body.orderId as string;
      await api('POST', `/v1/orders/${o}/pay`, {});
    }
    await Promise.all([sim.tick(), other.tick(), sim.tick(), other.tick()]);
    expect(merchant.received).toHaveLength(12);
    expect(new Set(merchant.received.map((m) => m.json.eventId)).size).toBe(12);
  });

  it('a callback claimed by a replica that died is handed back and delivered', async () => {
    const o = (await createOrder('d1', 'k-d1')).body.orderId as string;
    await api('POST', `/v1/orders/${o}/pay`, {});
    // simulate "claimed, then SIGKILL": move the callback to the in-flight set with an expired deadline
    const queue = `${prefix}:cbq:${EXAM}`;
    const [cbId] = await redis.zrange(queue, 0, -1);
    await redis.zrem(queue, cbId!);
    await redis.zadd(`${prefix}:cbinflight`, Date.now() - 1000, cbId!);
    await sim.tick();
    expect(merchant.received).toHaveLength(1);
  });
});
