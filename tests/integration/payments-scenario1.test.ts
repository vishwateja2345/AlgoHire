import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { startStack } from './payments-harness';
import type { Stack } from './payments-harness';

const SERVICE = { 'x-service-token': 'dev-only-service-token' };
const feePath = (s: Stack) => `/api/v1/exams/${s.examId}/payments/fee`;
const pay = (s: Stack, token: string, key: string = randomUUID()) => s.api('POST', feePath(s), { token, headers: { 'idempotency-key': key } });

async function invariantsOk(s: Stack): Promise<void> {
  const r = await s.api('GET', `/internal/exams/${s.examId}/invariants`, { headers: SERVICE });
  expect(r.status).toBe(200);
  expect(r.body.service).toBe('payments');
  const failing = r.body.checks.filter((c: { ok: boolean }) => !c.ok);
  expect(failing, JSON.stringify(failing)).toEqual([]);
  expect(r.body.checks.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(['PAY-1', 'PAY-2', 'PAY-3', 'PAY-4']));
}

describe('Scenario 1 at service level: gateway times out, candidate told "pending", callback twice (one an hour late)', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
    await s.seedExam();
  });
  afterAll(async () => {
    await s.stop();
  });

  it('exactly one CHARGE ledger entry, one payment.captured, one gateway capture', async () => {
    const cand = 'cand-s1';
    await s.submitApplication(cand);
    const token = s.token('candidate', cand);
    await s.control({ createTimeoutCount: 1, createTimeoutMs: 3000, callbacksPerCapture: 2, duplicateDelaySec: 3600 });

    // 1. the gateway creates the order but answers too late: the candidate is told to wait, NOT that it failed
    const first = await pay(s, token, 'click-1');
    expect(first.status).toBe(202);
    expect(first.body.intent).toMatchObject({ status: 'PENDING', purpose: 'EXAM_FEE', amountPaise: 50_000, orderId: null });
    expect(first.body.message).toBe('payment pending verification – do not pay again');
    expect((await s.stats()).orders.total).toBe(1); // the order exists at the gateway though we never heard about it
    expect(await s.jobCount()).toBe(1); // ...and a verify job was queued to find out

    // an impatient second click (another key) must not create a second payment or a second order
    const second = await pay(s, token, 'click-2');
    expect([200, 201, 202]).toContain(second.status);
    expect(second.body.intent.id).toBe(first.body.intent.id);

    // 2. the verify job retries the creation with the SAME idempotency key and learns the order
    await s.drainJobs();
    const me1 = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token })).body;
    expect(me1.intents).toHaveLength(1);
    expect(me1.intents[0]).toMatchObject({ id: first.body.intent.id, status: 'PENDING' });
    expect(me1.intents[0].orderId).toMatch(/^order_/);
    expect(me1.intents[0].checkoutUrl).toContain('/checkout/');
    expect((await s.stats()).orders.total).toBe(1);

    // 3. the candidate pays at the bank; the gateway calls back twice (same eventId), the second copy an hour late
    const paid = await s.bank(me1.intents[0].orderId);
    expect(paid.status).toBe(200);
    await s.settle();
    const me2 = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token })).body;
    expect(me2.intents[0].status).toBe('CAPTURED');
    expect(me2.ledger.filter((l: { kind: string }) => l.kind === 'CHARGE')).toHaveLength(1);
    expect(await s.events('payment.captured')).toHaveLength(1);

    // 4. the clock moves an hour: the duplicate callback arrives and changes nothing
    s.advance(3_600_000);
    await s.settle();
    const cb = await s.pool.query(`select count(*)::int as n, max(deliveries)::int as deliveries from gateway_callbacks where exam_id = $1`, [s.examId]);
    expect(cb.rows[0]).toEqual({ n: 1, deliveries: 2 }); // one stored callback, delivered twice
    const me3 = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token })).body;
    expect(me3.ledger.filter((l: { kind: string }) => l.kind === 'CHARGE')).toHaveLength(1);
    expect(me3.totals).toEqual({ chargedPaise: 50_000, refundedPaise: 0, netPaidPaise: 50_000 });
    expect(await s.events('payment.captured')).toHaveLength(1);
    expect(await s.jobCount()).toBe(0); // the duplicate did not even trigger work

    // 5. ground truth at the gateway: charged once
    const truth = await s.stats();
    expect(truth.receipts[first.body.intent.id]).toMatchObject({ captures: 1, capturedPaise: 50_000 });
    expect(truth.callbacks).toMatchObject({ delivered: 2, failed: 0 });
    expect(truth.orders.total).toBe(1);

    // a later click returns the settled payment and creates nothing
    const again = await pay(s, token);
    expect(again.status).toBe(200);
    expect(again.body.intent).toMatchObject({ id: first.body.intent.id, status: 'CAPTURED' });
    expect((await s.stats()).orders.total).toBe(1);
    await invariantsOk(s);
  });

  it('the captured event carries what applications and keys need', async () => {
    const [evt] = await s.events('payment.captured');
    expect(evt).toMatchObject({ purpose: 'EXAM_FEE', candidateId: 'cand-s1', refId: null, amountPaise: 50_000 });
    expect(evt.gatewayRef).toMatch(/^order_/);
    expect(typeof evt.capturedAt).toBe('string');
  });
});

describe('one live payment per candidate, whatever the clicks', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
    await s.seedExam();
  });
  afterAll(async () => {
    await s.stop();
  });

  it('twenty concurrent POST .../fee (different Idempotency-Keys) create ONE intent and ONE gateway order', async () => {
    await s.submitApplication('cand-par');
    const token = s.token('candidate', 'cand-par');
    const results = await Promise.all(Array.from({ length: 20 }, () => pay(s, token)));
    expect(results.every((r) => [200, 201].includes(r.status)), JSON.stringify(results.map((r) => r.status))).toBe(true);
    expect(new Set(results.map((r) => r.body.intent.id)).size).toBe(1);
    expect(new Set(results.map((r) => r.body.intent.orderId)).size).toBe(1);
    const n = await s.pool.query(`select count(*)::int as n from intents where candidate_id = 'cand-par'`);
    expect(n.rows[0].n).toBe(1);
    expect((await s.stats()).orders.total).toBe(1);
  });

  it('the same Idempotency-Key replays the stored answer; reusing it for another request is refused', async () => {
    await s.submitApplication('cand-idem');
    const token = s.token('candidate', 'cand-idem');
    const a = await pay(s, token, 'same-key');
    const b = await pay(s, token, 'same-key');
    expect(b.status).toBe(a.status);
    expect(b.body).toEqual(a.body);
    expect(b.headers.get('idempotent-replay')).toBe('true');
    const missing = await s.api('POST', feePath(s), { token });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    // a different body under the same key is a different request
    const batch = await s.api('POST', `/api/v1/exams/${s.examId}/payments/objection-fee`, { token, headers: { 'idempotency-key': 'same-key' }, body: { batchId: 'b-x' } });
    expect(batch.status).toBe(404); // different route scope: not a replay; and there is no such batch
  });

  it('a new attempt is possible only after the previous one definitively FAILED or EXPIRED', async () => {
    await s.submitApplication('cand-retry');
    const token = s.token('candidate', 'cand-retry');
    const a = await pay(s, token);
    expect(a.status).toBe(201);
    // abandoned at the bank: the order expires; the verify job learns it (definitive) and opens the way for a new attempt
    await s.sim.expire(a.body.intent.orderId);
    const blocked = await pay(s, token);
    expect(blocked.body.intent.id).toBe(a.body.intent.id); // still the live one until the gateway says so
    await s.sweep(true);
    await s.settle();
    const failed = (await s.pool.query(`select status from intents where id = $1`, [a.body.intent.id])).rows[0];
    expect(failed.status).toBe('EXPIRED');
    expect((await s.events('payment.failed')).map((e) => e.intentId)).toContain(a.body.intent.id);
    const b = await pay(s, token);
    expect(b.status).toBe(201);
    expect(b.body.intent.id).not.toBe(a.body.intent.id);
    expect(b.body.intent.attempt).toBe(2);
    await s.bank(b.body.intent.orderId);
    await s.settle();
    const me = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token })).body;
    expect(me.intents.map((i: { status: string }) => i.status)).toEqual(['EXPIRED', 'CAPTURED']);
    expect(me.totals.netPaidPaise).toBe(50_000);
    await invariantsOk(s);
  });
});

describe('obligations and ownership', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
    await s.seedExam();
  });
  afterAll(async () => {
    await s.stop();
  });

  it('no obligation: 404 NO_OBLIGATION after the short wait; an obligation that arrives meanwhile is found', async () => {
    const token = s.token('candidate', 'cand-late');
    const t0 = Date.now();
    const none = await pay(s, token);
    expect(none.status).toBe(404);
    expect(none.body.error.code).toBe('NO_OBLIGATION');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600); // it looked for a moment (700 ms in the test stack)

    const racing = pay(s, token);
    await new Promise((r) => setTimeout(r, 250));
    await s.submitApplication('cand-late'); // the application.submitted event is consumed while the request waits
    const found = await racing;
    expect(found.status).toBe(201);
    expect(found.body.intent.amountPaise).toBe(50_000);
  });

  it("other people's payments do not exist for you: 404, never 403", async () => {
    await s.submitApplication('cand-owner');
    const owner = s.token('candidate', 'cand-owner');
    const other = s.token('candidate', 'cand-other');
    const mine = await pay(s, owner);
    const id = mine.body.intent.id;
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/${id}`, { token: owner })).status).toBe(200);
    const peek = await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/${id}`, { token: other });
    expect(peek.status).toBe(404);
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/${randomUUID()}`, { token: other })).status).toBe(404);
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/not-a-uuid`, { token: other })).status).toBe(404);
    // finance sees it; the other candidate's own view is empty
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/intents/${id}`, { token: s.token('finance', 'fin-1') })).status).toBe(200);
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token: other })).body.intents).toEqual([]);
  });

  it('staff endpoints need a staff role; candidates and anonymous callers are refused', async () => {
    const cand = s.token('candidate', 'cand-owner');
    for (const path of ['ledger', 'summary', 'disputes', 'refunds']) {
      expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/${path}`, { token: cand })).status, path).toBe(403);
      expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/${path}`)).status, path).toBe(401);
    }
    expect((await s.api('POST', `/api/v1/exams/${s.examId}/payments/reconcile`, { token: cand })).status).toBe(403);
    expect((await s.api('GET', `/internal/exams/${s.examId}/invariants`, { token: s.token('finance', 'fin-1') })).status).toBe(403);
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/fee`, { token: cand })).status).toBe(404);
  });

  it('finance can read the ledger (cursor), summary and policy; the policy can be re-published as a new version', async () => {
    const fin = s.token('finance', 'fin-1');
    const ledger = await s.api('GET', `/api/v1/exams/${s.examId}/payments/ledger?limit=1`, { token: fin });
    expect(ledger.status).toBe(200);
    expect(ledger.body.entries).toEqual([]);
    const policy = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/policy`, { token: fin })).body;
    expect(policy).toMatchObject({ version: 1, amountPaise: 50_000, objectionFeePaise: 10_000, waiverCategories: ['BPL', 'PWD', 'EX_SERVICEMAN'] });
    const v2 = await s.api('POST', `/api/v1/exams/${s.examId}/payments/policy`, { token: fin, body: { waiverCategories: ['BPL'] } });
    expect(v2.status).toBe(201);
    expect(v2.body).toMatchObject({ version: 2, amountPaise: 50_000, waiverCategories: ['BPL'] });
    // existing obligations keep their amount; the policy rows are immutable history
    expect((await s.pool.query(`select count(*)::int as n from fee_policy where exam_id = $1`, [s.examId])).rows[0].n).toBe(2);
    const summary = await s.api('GET', `/api/v1/exams/${s.examId}/payments/summary`, { token: fin });
    expect(summary.status).toBe(200);
    expect(summary.body.policy).toMatchObject({ version: 2 });
  });
});

describe('waivers', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
    await s.seedExam();
  });
  afterAll(async () => {
    await s.stop();
  });

  it('a BPL claim is waived exactly once (ledger WAIVER + payment.waived) even if the event arrives three times', async () => {
    await s.submitApplication('cand-bpl', { category: 'bpl', certificateNo: 'BPL-77' });
    await s.submitApplication('cand-bpl', { category: 'BPL' });
    await s.submitApplication('cand-bpl', { category: 'BPL' });
    const waived = await s.events('payment.waived');
    expect(waived).toHaveLength(1);
    expect(waived[0]).toMatchObject({ candidateId: 'cand-bpl', reason: 'BPL', policyVersion: 1 });
    const l = await s.pool.query(`select kind, amount_paise, ref, meta from ledger_entries where candidate_id = 'cand-bpl'`);
    expect(l.rows).toHaveLength(1);
    expect(l.rows[0]).toMatchObject({ kind: 'WAIVER', amount_paise: 0, ref: `waiver:${s.examId}:cand-bpl` });
    expect(l.rows[0].meta).toMatchObject({ waivedPaise: 50_000, certificateNo: 'BPL-77' });

    const token = s.token('candidate', 'cand-bpl');
    const r = await pay(s, token);
    expect(r.status).toBe(200);
    expect(r.body.intent).toMatchObject({ status: 'WAIVED', amountPaise: 0, orderId: null });
    expect((await s.stats()).orders.total).toBe(0); // a waived candidate is never sent to the bank
    await invariantsOk(s);
  });

  it('other categories pay; every category of the policy waives; unknown claims do not', async () => {
    await s.submitApplication('cand-pwd', { category: 'PWD' });
    await s.submitApplication('cand-exs', { category: 'EX_SERVICEMAN' });
    await s.submitApplication('cand-obc', { category: 'OBC' });
    await s.submitApplication('cand-plain');
    const waived = (await s.events('payment.waived')).map((e) => e.candidateId);
    expect(waived).toEqual(expect.arrayContaining(['cand-pwd', 'cand-exs']));
    expect(waived).not.toContain('cand-obc');
    expect(waived).not.toContain('cand-plain');
    expect((await pay(s, s.token('candidate', 'cand-obc'))).body.intent.status).toBe('PENDING');
    expect((await pay(s, s.token('candidate', 'cand-plain'))).status).toBe(201);
  });

  it('a waiver arriving after the candidate already pays is ignored (the first decision stands)', async () => {
    await s.submitApplication('cand-late-waiver');
    const token = s.token('candidate', 'cand-late-waiver');
    const r = await pay(s, token);
    await s.bank(r.body.intent.orderId);
    await s.settle();
    await s.submitApplication('cand-late-waiver', { category: 'BPL' });
    const me = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token })).body;
    expect(me.intents.map((i: { status: string }) => i.status)).toEqual(['CAPTURED']);
    expect(me.ledger.map((l: { kind: string }) => l.kind)).toEqual(['CHARGE']);
    await invariantsOk(s);
  });

  it('application.submitted before exam.created is retried, not guessed', async () => {
    const s2 = await startStack();
    try {
      await expect(s2.submitApplication('cand-early')).rejects.toThrow(/no fee policy/);
      await s2.seedExam({ fee: 75_000 });
      await s2.submitApplication('cand-early');
      const r = await pay(s2, s2.token('candidate', 'cand-early'));
      expect(r.body.intent.amountPaise).toBe(75_000); // the price comes from the exam's policy, never a default
    } finally {
      await s2.stop();
    }
  });
});
