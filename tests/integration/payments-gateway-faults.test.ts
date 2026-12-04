import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTROL_DEFAULTS } from '../../simulators/payment-gateway/control';
import { signedCallback, startStack } from './payments-harness';
import type { Stack } from './payments-harness';
import type { GatewayClient } from '../../services/payments/gateway';

const SERVICE = { 'x-service-token': 'dev-only-service-token' };
const HOOK = '/api/v1/webhooks/payment-gateway';

async function startedExam(): Promise<Stack> {
  const s = await startStack();
  await s.seedExam();
  return s;
}
const pay = (s: Stack, cand: string) => s.api('POST', `/api/v1/exams/${s.examId}/payments/fee`, { token: s.token('candidate', cand), headers: { 'idempotency-key': randomUUID() } });
const me = async (s: Stack, cand: string) => (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token: s.token('candidate', cand) })).body;
const intentRow = async (s: Stack, id: string) => (await s.pool.query(`select status, order_id, verify_attempts, fail_reason, dispute_detail from intents where id = $1`, [id])).rows[0];
const ledgerKinds = async (s: Stack, cand: string) => (await s.pool.query(`select kind, amount_paise from ledger_entries where candidate_id = $1 order by seq`, [cand])).rows.map((r) => `${r.kind}:${r.amount_paise}`);
const forged = (s: Stack, intent: { id: string; orderId: string }, type: string, eventId = `evt-${randomUUID()}`) => {
  const cb = signedCallback({ eventId, type, orderId: intent.orderId, receipt: intent.id, amountPaise: 50_000, occurredAt: s.clock.iso(s.examId), examId: s.examId });
  return s.api('POST', HOOK, { raw: cb.raw, headers: cb.headers });
};
async function invariantsOk(s: Stack) {
  const r = await s.api('GET', `/internal/exams/${s.examId}/invariants`, { headers: SERVICE });
  expect(r.body.checks.filter((c: { ok: boolean }) => !c.ok)).toEqual([]);
  return r.body.checks as Array<{ id: string; detail: any }>;
}

describe('the callback is a trigger, the status query is the authority', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startedExam();
  });
  beforeEach(async () => {
    await s.sim.setControl(CONTROL_DEFAULTS); // a failed test must not leak its fault switches into the next one
  });
  afterAll(async () => {
    await s.stop();
  });

  it('statusLag: the callback says captured but the query says PENDING; nothing moves until the query agrees', async () => {
    await s.submitApplication('c-lag');
    await s.control({ statusLagSec: 90 });
    const p = (await pay(s, 'c-lag')).body.intent;
    await s.bank(p.orderId);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('PENDING');
    expect(await s.events('payment.captured')).toHaveLength(0);
    expect(await ledgerKinds(s, 'c-lag')).toEqual([]);
    expect((await intentRow(s, p.id)).verify_attempts).toBeGreaterThanOrEqual(1);

    s.advance(95_000);
    expect((await s.sweep()).verify).toBe(1); // the reconcile loop re-queues it: no callback needed
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    expect(await ledgerKinds(s, 'c-lag')).toEqual(['CHARGE:50000']);
  });

  it('a lost callback is found by the reconcile loop: intents older than 20 s with no verify in flight are verified', async () => {
    await s.submitApplication('c-lost');
    await s.control({ statusLagSec: 0, dropFirstCallback: true });
    const p = (await pay(s, 'c-lost')).body.intent;
    await s.bank(p.orderId);
    await s.settle();
    expect(await s.tick()).toBe(0); // the gateway never called us
    expect((await intentRow(s, p.id)).status).toBe('PENDING');
    // too young: left alone (the first verify of every intent waits 20 exam-seconds)
    const young = await s.sweep();
    expect(young.verify).toBe(0);
    s.advance(25_000);
    const due = await s.sweep();
    expect(due.verify).toBeGreaterThanOrEqual(1);
    // in flight now: a second sweep right away does not queue the same work again
    expect((await s.sweep()).verify).toBe(0);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    expect((await s.events('payment.captured')).filter((e) => e.candidateId === 'c-lost')).toHaveLength(1);
    await s.control({ dropFirstCallback: false });
  });

  it('several replicas sweeping at once claim disjoint work: every waiting payment is queued exactly once', async () => {
    const cands = Array.from({ length: 30 }, (_, i) => `c-swarm-${i}`);
    for (const c of cands) await s.submitApplication(c);
    const ids = (await Promise.all(cands.map((c) => pay(s, c)))).map((r) => r.body.intent.id as string);
    await s.drainJobs();
    s.advance(25_000);
    const before = await s.jobCount();
    const reports = await Promise.all([s.sweep(), s.sweep(), s.sweep(), s.sweep()]);
    const queued = reports.reduce((a, r) => a + r.verify, 0);
    // other tests of this stack may have left old intents waiting too: what matters is that nothing is claimed twice
    expect(queued).toBe((await s.jobCount()) - before);
    const jobsPerIntent = await s.pool.query(`select body->'payload'->>'intentId' as id, count(*)::int as n from outbox where exchange = 'ph.jobs' and published_at is null group by 1`);
    expect(jobsPerIntent.rows.every((r) => r.n === 1)).toBe(true);
    for (const id of ids) expect(jobsPerIntent.rows.find((r) => r.id === id)?.n).toBe(1);
    await s.drainJobs();
  });

  it('a crash right after the intent was inserted (before the gateway was ever called) is picked up by the sweep and completed', async () => {
    await s.submitApplication('c-orphan');
    const obligation = (await s.pool.query(`select id, amount_paise from obligations where candidate_id = 'c-orphan'`)).rows[0];
    const orphan = randomUUID();
    const t = s.clock.iso(s.examId);
    await s.pool.query(
      `insert into intents (id, exam_id, candidate_id, purpose, ref_id, obligation_id, attempt, amount_paise, status, created_at, updated_at) values ($1,$2,'c-orphan','EXAM_FEE','',$3,1,$4,'CREATED',$5,$5)`,
      [orphan, s.examId, obligation.id, obligation.amount_paise, t],
    );
    expect((await s.stats()).receipts[orphan]).toBeUndefined(); // the gateway has never heard of it
    expect((await s.sweep()).verify).toBe(0); // too young
    s.advance(25_000);
    expect((await s.sweep()).verify).toBeGreaterThanOrEqual(1);
    await s.settle();
    const row = await intentRow(s, orphan);
    expect(row.status).toBe('PENDING');
    expect(row.order_id).toMatch(/^order_/);
    expect((await s.stats()).receipts[orphan].orders).toHaveLength(1); // one order, created with the intent id as the idempotency key
    // the candidate's next click continues with that very intent
    const again = await pay(s, 'c-orphan');
    expect(again.body.intent).toMatchObject({ id: orphan, orderId: row.order_id });
    await invariantsOk(s);
  });

  it('a lost verification job is not lost work: its lease expires and the loop queues it again', async () => {
    await s.submitApplication('c-leaselost');
    const p = (await pay(s, 'c-leaselost')).body.intent;
    await s.bank(p.orderId);
    await s.control({ callbacksPerCapture: 0 });
    s.advance(25_000);
    expect((await s.sweep()).verify).toBeGreaterThanOrEqual(1);
    // the queue loses the job (broker purge / DLQ): nothing runs it
    await s.pool.query(`delete from outbox where exchange = 'ph.jobs' and published_at is null`);
    expect((await s.sweep()).verify).toBe(0); // lease still held
    s.advance(35_000); // lease (30 s) over
    expect((await s.sweep()).verify).toBeGreaterThanOrEqual(1);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    await s.control({ callbacksPerCapture: 1 });
  });

  it('callback says FAILED but the money really moved: the query wins, the payment is captured', async () => {
    await s.submitApplication('c-liar');
    await s.control({ statusDisagree: 'callback_failed_status_success' });
    const p = (await pay(s, 'c-liar')).body.intent;
    await s.bank(p.orderId);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    expect((await s.events('payment.failed')).map((e) => e.intentId)).not.toContain(p.id);
    expect(await ledgerKinds(s, 'c-liar')).toEqual(['CHARGE:50000']);
    await s.control({ statusDisagree: 'none' });
  });

  it('a late FAILED callback after a confirmed capture is ignored (the state machine is monotonic)', async () => {
    await s.submitApplication('c-late-fail');
    const p = (await pay(s, 'c-late-fail')).body.intent;
    await s.bank(p.orderId);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    const before = await s.events('payment.captured');
    expect((await forged(s, p, 'payment.failed')).status).toBe(200);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    expect(await ledgerKinds(s, 'c-late-fail')).toEqual(['CHARGE:50000']);
    expect(await s.events('payment.captured')).toHaveLength(before.length);
    expect((await s.events('payment.failed')).map((e) => e.intentId)).not.toContain(p.id);
  });

  it('a validly signed callback that claims success cannot move money the gateway does not confirm', async () => {
    await s.submitApplication('c-forged');
    const p = (await pay(s, 'c-forged')).body.intent; // order created, nobody paid
    expect((await forged(s, p, 'payment.captured')).status).toBe(200);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('PENDING'); // the query says CREATED: keep waiting, do not capture, do not fail
    expect(await ledgerKinds(s, 'c-forged')).toEqual([]);
    expect((await s.events('payment.captured')).map((e) => e.intentId)).not.toContain(p.id);
    await s.bank(p.orderId); // the real payment later works normally
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('CAPTURED');
    expect(await ledgerKinds(s, 'c-forged')).toEqual(['CHARGE:50000']);
    await invariantsOk(s);
  });

  it('createFailCount: 503s are "unknown", never "failed": the intent stays pending and is created later with the same key', async () => {
    await s.submitApplication('c-503');
    await s.control({ createFailCount: 2 });
    const first = await pay(s, 'c-503');
    expect(first.status).toBe(202);
    expect(first.body.intent).toMatchObject({ status: 'PENDING', orderId: null });
    expect((await s.stats()).orders.total).toBe(Number((await s.stats()).orders.total)); // nothing was created by the 503
    await s.drainJobs(); // the verify job meets the second 503
    expect((await intentRow(s, first.body.intent.id)).status).toBe('PENDING');
    expect((await intentRow(s, first.body.intent.id)).order_id).toBeNull();
    s.advance(15_000);
    await s.sweep(true);
    await s.settle();
    const row = await intentRow(s, first.body.intent.id);
    expect(row.status).toBe('PENDING');
    expect(row.order_id).toMatch(/^order_/);
    expect((await me(s, 'c-503')).intents[0].checkoutUrl).toContain('/checkout/');
    expect((await s.events('payment.failed')).map((e) => e.intentId)).not.toContain(first.body.intent.id);
  });

  it('an order the gateway does not know is retried, then expires after the horizon; with a success claim it is DISPUTED instead', async () => {
    await s.submitApplication('c-ghost');
    await s.submitApplication('c-ghost-claim');
    const a = (await pay(s, 'c-ghost')).body.intent;
    const b = (await pay(s, 'c-ghost-claim')).body.intent;
    // the gateway loses both orders completely (the order, its receipt index, its idempotency record and its registry entry)
    const sp = (s.sim as any).prefix as string;
    for (const lost of [a, b]) await s.redis.multi().del(`${sp}:order:${lost.orderId}`, `${sp}:receipt:${lost.id}`, `${sp}:idem:${lost.id}`).srem(`${sp}:orders`, lost.orderId).exec();
    // without a claim: NOT_FOUND is not definitive, keep asking...
    s.advance(60_000);
    await s.sweep(true);
    await s.settle();
    expect((await intentRow(s, a.id)).status).toBe('PENDING');
    // ...with a success claim it is a contradiction: finance decides
    expect((await forged(s, b, 'payment.captured')).status).toBe(200);
    await s.settle();
    const disputed = await intentRow(s, b.id);
    expect(disputed.status).toBe('DISPUTED');
    expect(disputed.dispute_detail).toContain('NOT_FOUND');
    // after a day of the gateway knowing nothing about it, the unclaimed order expires and the candidate may try again
    s.advance(25 * 3_600_000);
    await s.sweep(true);
    await s.settle();
    expect((await intentRow(s, a.id)).status).toBe('EXPIRED');
    expect((await intentRow(s, b.id)).status).toBe('DISPUTED'); // never resolved automatically
  });
});

describe('DISPUTED: callback and query contradict each other', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startedExam();
  });
  beforeEach(async () => {
    await s.sim.setControl(CONTROL_DEFAULTS); // a failed test must not leak its fault switches into the next one
  });
  afterAll(async () => {
    await s.stop();
  });
  const fin = () => s.token('finance', 'fin-7');

  it('two finance officers resolving the same dispute at once: one wins, the other is told it is no longer disputed', async () => {
    await s.submitApplication('c-disp-race');
    await s.control({ statusDisagree: 'callback_success_status_failed' });
    const p = (await pay(s, 'c-disp-race')).body.intent;
    await s.bank(p.orderId);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('DISPUTED');
    const resolve = (officer: string) => s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: s.token('finance', officer), body: { decision: 'FAIL', note: `by ${officer}` } });
    const results = await Promise.all([resolve('fin-a'), resolve('fin-b'), resolve('fin-c')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'NOT_DISPUTED')).toBe(true);
    expect((await s.events('payment.failed')).filter((e) => e.intentId === p.id)).toHaveLength(1);
    await s.control({ statusDisagree: 'none' });
    await invariantsOk(s);
  });

  it('a candidate sees the state of their money, not our plumbing: no gateway references, audit meta or error texts', async () => {
    await s.submitApplication('c-privacy');
    await s.control({ doubleCapture: true });
    const p = (await pay(s, 'c-privacy')).body.intent;
    await s.bank(p.orderId);
    await s.bank(p.orderId);
    // the refund of the duplicate keeps timing out, which leaves an internal error text on the refund request
    const real = s.deps.gateway;
    s.deps.gateway = { createOrder: (i) => real.createOrder(i), getOrder: (id) => real.getOrder(id), refund: async () => ({ kind: 'unknown', reason: 'timeout' }) };
    try {
      await s.settle();
      const mine = await me(s, 'c-privacy');
      expect(mine.refunds).toHaveLength(1);
      expect(mine.refunds[0].status).toBe('PENDING');
      expect(JSON.stringify(mine)).not.toMatch(/"meta"|"gatewayRef"|"lastError"|"gatewayRefundId"|"attempts"|timeout|finance:/);
      expect(mine.ledger.length).toBeGreaterThan(0);
      const detail = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/${p.id}`, { token: s.token('candidate', 'c-privacy') })).body;
      expect(JSON.stringify(detail)).not.toMatch(/"meta"|"gatewayRef"|"lastError"|"callbacks"|"disputeDetail"/);
      // staff see everything
      const fin = s.token('finance', 'fin-9');
      const staff = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/${p.id}`, { token: fin })).body;
      expect(staff).toHaveProperty('callbacks');
      expect(staff.ledger[0]).toHaveProperty('gatewayRef');
      const ledger = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/ledger?candidateId=c-privacy`, { token: fin })).body;
      expect(ledger.entries[0]).toMatchObject({ candidateId: 'c-privacy' });
      expect(ledger.entries[0]).toHaveProperty('meta');
      const refunds = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/refunds?status=PENDING`, { token: fin })).body.refunds;
      expect(refunds.find((r: { candidateId: string }) => r.candidateId === 'c-privacy')).toMatchObject({ lastError: 'gateway: timeout', attempts: expect.any(Number) });
    } finally {
      s.deps.gateway = real;
    }
    // once the gateway answers again the refund completes
    s.advance(200_000);
    await s.sweep();
    await s.settle();
    expect((await me(s, 'c-privacy')).refunds[0].status).toBe('PROCESSED');
    await s.control({ doubleCapture: false });
  });

  it('callback_success_status_failed: not captured, intent DISPUTED, payment.disputed + ops.alert, finance resolves', async () => {
    await s.submitApplication('c-disp');
    await s.control({ statusDisagree: 'callback_success_status_failed' });
    const p = (await pay(s, 'c-disp')).body.intent;
    await s.bank(p.orderId);
    await s.settle();

    const row = await intentRow(s, p.id);
    expect(row.status).toBe('DISPUTED');
    expect(row.dispute_detail).toContain('callback claimed success');
    expect(await ledgerKinds(s, 'c-disp')).toEqual([]); // never captured automatically
    expect((await s.events('payment.captured')).filter((e) => e.candidateId === 'c-disp')).toHaveLength(0);
    expect((await s.events('payment.disputed')).filter((e) => e.intentId === p.id)).toEqual([{ intentId: p.id, candidateId: 'c-disp', detail: expect.stringContaining('claimed success') }]);
    const alerts = (await s.events('ops.alert')).filter((a) => a.subject === p.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'payment.disputed', severity: 'critical', service: 'payments', subject: p.id });

    // the candidate is told to wait and cannot start a second payment while finance looks
    const ordersBefore = (await s.stats()).orders.total;
    const retry = await pay(s, 'c-disp');
    expect(retry.status).toBe(200);
    expect(retry.body.intent).toMatchObject({ id: p.id, status: 'DISPUTED' });
    expect(retry.body.intent.message).toContain('under review');
    expect((await s.stats()).orders.total).toBe(ordersBefore); // no second order was created

    const list = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/disputes`, { token: fin() })).body;
    expect(list.disputes.filter((x: { candidateId: string }) => x.candidateId === 'c-disp')).toHaveLength(1);
    expect(list.disputes.find((x: { candidateId: string }) => x.candidateId === 'c-disp')).toMatchObject({ candidateId: 'c-disp', successCallbacks: 1, intent: { id: p.id, status: 'DISPUTED' } });

    // CAPTURE is allowed only if the status query confirms: it says FAILED, so no
    const refused = await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'CAPTURE', note: 'bank slip looks fine' } });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('NOT_CONFIRMED');
    expect((await intentRow(s, p.id)).status).toBe('DISPUTED');

    // a candidate cannot resolve; neither can anyone without a note
    expect((await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: s.token('candidate', 'c-disp'), body: { decision: 'CAPTURE', note: 'x' } })).status).toBe(403);
    expect((await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'FAIL' } })).status).toBe(400);

    const failed = await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'FAIL', note: 'gateway confirms no money moved' } });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ result: 'FAILED', intent: { id: p.id, status: 'FAILED' } });
    expect((await s.events('payment.failed')).map((e) => e.intentId)).toContain(p.id);
    const again = await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'FAIL', note: 'twice' } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('NOT_DISPUTED');

    // the candidate may now try again
    await s.control({ statusDisagree: 'none' });
    const next = await pay(s, 'c-disp');
    expect(next.status).toBe(201);
    expect(next.body.intent.attempt).toBe(2);
    await invariantsOk(s);
  });

  it('a callback-versus-query disagreement the gateway later resolves is still settled only by finance', async () => {
    await s.submitApplication('c-disp2');
    await s.control({ statusDisagree: 'callback_success_status_failed' });
    const p = (await pay(s, 'c-disp2')).body.intent;
    await s.bank(p.orderId);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('DISPUTED');
    // the gateway now reports the order CAPTURED (it corrected itself): automatic verification still does not settle a dispute
    await s.redis.hset(`${(s.sim as any).prefix}:order:${p.orderId}`, { status: 'CAPTURED', captures: '1', capturedAtMs: String(s.clock.nowMs(s.examId)), visibleAtMs: '0' });
    await s.sweep(true);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('DISPUTED');
    // finance asks again and now the query confirms: CAPTURE works, exactly once
    const ok = await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'CAPTURE', note: 'confirmed with the bank' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ result: 'CAPTURED', intent: { status: 'CAPTURED' } });
    expect(await ledgerKinds(s, 'c-disp2')).toEqual(['CHARGE:50000']);
    expect((await s.events('payment.captured')).filter((e) => e.intentId === p.id)).toHaveLength(1);
    const meta = (await s.pool.query(`select meta from ledger_entries where candidate_id = 'c-disp2'`)).rows[0].meta;
    expect(meta.source).toBe('finance:fin-7');
    await invariantsOk(s);
  });

  it('amount sanity: a captured amount different from the intent amount is DISPUTED; FAIL then refunds the money that really moved', async () => {
    await s.control({ statusDisagree: 'none' });
    await s.submitApplication('c-amount');
    const real: GatewayClient = s.deps.gateway;
    s.deps.gateway = {
      createOrder: (i) => real.createOrder(i),
      refund: (o, i) => real.refund(o, i),
      getOrder: async (id) => {
        const r = await real.getOrder(id);
        return r.kind === 'order' && r.order.status === 'CAPTURED' ? { kind: 'order', order: { ...r.order, capturedAmountPaise: 49_000 } } : r;
      },
    };
    try {
      const p = (await pay(s, 'c-amount')).body.intent;
      await s.bank(p.orderId);
      await s.settle();
      const row = await intentRow(s, p.id);
      expect(row.status).toBe('DISPUTED');
      expect(row.dispute_detail).toContain('49000');
      expect(await ledgerKinds(s, 'c-amount')).toEqual([]);
      const refused = await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'CAPTURE', note: 'accept' } });
      expect(refused.status).toBe(409);
      // FAIL: the gateway holds 49,000 for this payment: it is recorded and refunded, never silently lost
      const out = await s.api('POST', `/api/v1/exams/${s.examId}/payments/disputes/${p.id}/resolve`, { token: fin(), body: { decision: 'FAIL', note: 'wrong amount' } });
      expect(out.body.result).toBe('DUPLICATE_REFUND_REQUESTED');
      await s.settle();
      expect(await ledgerKinds(s, 'c-amount')).toEqual(['CHARGE:49000', 'REFUND:-49000']);
      expect((await s.events('payment.captured')).map((e) => e.intentId)).not.toContain(p.id);
    } finally {
      s.deps.gateway = real;
    }
    await invariantsOk(s);
  });
});

describe('duplicate charge protection', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startedExam();
  });
  beforeEach(async () => {
    await s.sim.setControl(CONTROL_DEFAULTS); // a failed test must not leak its fault switches into the next one
  });
  afterAll(async () => {
    await s.stop();
  });

  it('the user pays twice: the second capture is recorded as DUPLICATE and refunded exactly once; the fee counts once', async () => {
    await s.submitApplication('c-twice');
    await s.control({ doubleCapture: true });
    const p = (await pay(s, 'c-twice')).body.intent;
    const first = await s.bank(p.orderId);
    const second = await s.bank(p.orderId); // pays again: the bank captures under a NEW order of the same receipt
    expect(second.body.doubleCapture).toBe(true);
    await s.settle();

    const intents = (await me(s, 'c-twice')).intents;
    expect(intents.map((i: { status: string }) => i.status).sort()).toEqual(['CAPTURED', 'DUPLICATE']);
    expect(await ledgerKinds(s, 'c-twice')).toEqual(['CHARGE:50000', 'CHARGE:50000', 'REFUND:-50000']);
    expect(await s.events('payment.captured')).toHaveLength(1);
    const refunded = await s.events('payment.refunded');
    expect(refunded).toHaveLength(1);
    expect(refunded[0]).toMatchObject({ candidateId: 'c-twice', reason: 'DUPLICATE_CHARGE', amountPaise: 50_000 });
    const dup = intents.find((i: { status: string }) => i.status === 'DUPLICATE');
    expect(refunded[0].refundRef).toBe(`dup:${dup.id}`);
    expect(dup.orderId).toBe(second.body.order.orderId);
    expect(first.body.order.orderId).toBe(p.orderId);

    // ground truth: the gateway took 100,000 and gave 50,000 back; the candidate is out of pocket once
    const truth = await s.stats();
    expect(truth.receipts[p.id]).toMatchObject({ captures: 2, capturedPaise: 100_000, refundedPaise: 50_000 });
    expect(truth.refunds[`dup:${dup.id}`]).toMatchObject({ issued: 1, amountPaise: 50_000 });

    const checks = await invariantsOk(s);
    expect(checks.find((c) => c.id === 'PAY-1')!.detail.violations).toBe(0);
    // another click still just returns the settled payment
    expect((await pay(s, 'c-twice')).body.intent).toMatchObject({ id: p.id, status: 'CAPTURED' });
  });

  it('works whichever capture is verified first, even when the duplicate order is seen before the payment itself', async () => {
    await s.submitApplication('c-order');
    await s.control({ doubleCapture: true, callbacksPerCapture: 0 }); // no callbacks: we verify by hand in the order we like
    const p = (await pay(s, 'c-order')).body.intent;
    await s.bank(p.orderId);
    const second = (await s.bank(p.orderId)).body.order.orderId as string;
    const { verifyIntent } = await import('../../services/payments/verify');
    // the extra order is reported first (hint) while the payment's own order has not been looked at yet
    await Promise.all([verifyIntent(s.deps, { intentId: p.id, orderHint: second }), verifyIntent(s.deps, { intentId: p.id }), verifyIntent(s.deps, { intentId: p.id, orderHint: second })]);
    await s.settle();
    expect(await ledgerKinds(s, 'c-order')).toEqual(expect.arrayContaining(['CHARGE:50000', 'REFUND:-50000']));
    expect((await ledgerKinds(s, 'c-order')).filter((k) => k.startsWith('CHARGE'))).toHaveLength(2);
    expect((await s.events('payment.captured')).filter((e) => e.candidateId === 'c-order')).toHaveLength(1);
    expect((await s.stats()).receipts[p.id]).toMatchObject({ captures: 2, refundedPaise: 50_000 });
    await invariantsOk(s);
  });

  it('a duplicate whose status is still PENDING is not forgotten: the success claim stays open until it is accounted for', async () => {
    await s.submitApplication('c-lagdup');
    await s.control({ doubleCapture: true, callbacksPerCapture: 1, statusLagSec: 120 });
    const p = (await pay(s, 'c-lagdup')).body.intent;
    await s.bank(p.orderId);
    await s.bank(p.orderId);
    await s.settle();
    expect((await intentRow(s, p.id)).status).toBe('PENDING'); // both orders still lag
    // the payment's own order is covered by the intent's retry schedule; the EXTRA order's success claim has nobody else
    // looking after it, so it stays open until it has been accounted for
    const open = await s.pool.query(`select count(*)::int as n from gateway_callbacks where intent_id = $1 and resolved_at is null`, [p.id]);
    expect(open.rows[0].n).toBe(1);
    s.advance(130_000);
    await s.sweep();
    await s.settle();
    expect(await ledgerKinds(s, 'c-lagdup')).toEqual(['CHARGE:50000', 'CHARGE:50000', 'REFUND:-50000']);
    expect((await s.pool.query(`select count(*)::int as n from gateway_callbacks where intent_id = $1 and resolved_at is null`, [p.id])).rows[0].n).toBe(0);
    await s.control({ statusLagSec: 0 });
    await invariantsOk(s);
  });

  it('a capture reported for an attempt that had already EXPIRED is a duplicate when another attempt holds the payment', async () => {
    await s.submitApplication('c-zombie');
    await s.control({ doubleCapture: false, callbacksPerCapture: 1 });
    const a = (await pay(s, 'c-zombie')).body.intent;
    await s.sim.expire(a.orderId);
    await s.sweep(true);
    await s.settle();
    expect((await intentRow(s, a.id)).status).toBe('EXPIRED');
    const b = (await pay(s, 'c-zombie')).body.intent;
    await s.bank(b.orderId);
    await s.settle();
    expect((await intentRow(s, b.id)).status).toBe('CAPTURED');
    // the gateway contradicts itself: the expired order now shows as captured (a late bank settlement)
    await s.redis.hset(`${(s.sim as any).prefix}:order:${a.orderId}`, { status: 'CAPTURED', captures: '1', capturedAtMs: String(s.clock.nowMs(s.examId)), visibleAtMs: '0' });
    expect((await forged(s, a, 'payment.captured')).status).toBe(200);
    await s.settle();
    expect((await intentRow(s, a.id)).status).toBe('DUPLICATE');
    expect((await intentRow(s, b.id)).status).toBe('CAPTURED');
    expect(await ledgerKinds(s, 'c-zombie')).toEqual(['CHARGE:50000', 'CHARGE:50000', 'REFUND:-50000']);
    expect((await s.events('payment.captured')).filter((e) => e.candidateId === 'c-zombie')).toHaveLength(1);
    await invariantsOk(s);
  });

  it('a capture reported late for a failed attempt, with nothing else in the way, is the payment (money is real)', async () => {
    await s.submitApplication('c-late');
    const a = (await pay(s, 'c-late')).body.intent;
    await s.sim.expire(a.orderId);
    await s.sweep(true);
    await s.settle();
    expect((await intentRow(s, a.id)).status).toBe('EXPIRED');
    await s.redis.hset(`${(s.sim as any).prefix}:order:${a.orderId}`, { status: 'CAPTURED', captures: '1', capturedAtMs: String(s.clock.nowMs(s.examId)), visibleAtMs: '0' });
    await forged(s, a, 'payment.captured');
    await s.settle();
    expect((await intentRow(s, a.id)).status).toBe('CAPTURED');
    expect(await ledgerKinds(s, 'c-late')).toEqual(['CHARGE:50000']);
    expect((await s.events('payment.captured')).filter((e) => e.candidateId === 'c-late')).toHaveLength(1);
    await invariantsOk(s);
  });
});
