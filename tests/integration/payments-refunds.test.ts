import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CONTROL_DEFAULTS } from '../../simulators/payment-gateway/control';
import { startStack } from './payments-harness';
import type { Stack } from './payments-harness';

const SERVICE = { 'x-service-token': 'dev-only-service-token' };
const objectionFee = (s: Stack, cand: string, batchId: string, key: string = randomUUID()) => s.api('POST', `/api/v1/exams/${s.examId}/payments/objection-fee`, { token: s.token('candidate', cand), headers: { 'idempotency-key': key }, body: { batchId } });
const decided = (items: Array<{ objectionId: string; batchId: string; candidateId: string; q: number; upheld: boolean; refundPaise?: number }>, keyVersion = 2) => ({
  keyVersion,
  items: items.map((i) => ({ shift: 1, note: 'expert decision', refundPaise: i.upheld ? 10_000 : 0, ...i })),
});
const ledger = async (s: Stack, cand: string) => (await s.pool.query(`select kind, amount_paise, ref, reason, purpose from ledger_entries where candidate_id = $1 order by seq`, [cand])).rows;
const requests = async (s: Stack, cand: string) => (await s.pool.query(`select refund_ref, status, amount_paise from refund_requests where candidate_id = $1 order by refund_ref`, [cand])).rows;
async function invariantsOk(s: Stack) {
  const r = await s.api('GET', `/internal/exams/${s.examId}/invariants`, { headers: SERVICE });
  expect(r.body.checks.filter((c: { ok: boolean }) => !c.ok)).toEqual([]);
  return r.body.checks as Array<{ id: string; detail: any }>;
}

/** A candidate who filed objections to `questions` and paid for them. */
async function paidBatch(s: Stack, cand: string, batchId: string, questions: number[]): Promise<{ intentId: string; orderId: string }> {
  await s.submitObjectionBatch(cand, batchId, questions);
  const r = await objectionFee(s, cand, batchId);
  expect(r.status).toBe(201);
  expect(r.body.intent).toMatchObject({ purpose: 'OBJECTION_FEE', refId: batchId, amountPaise: questions.length * 10_000 });
  await s.bank(r.body.intent.orderId);
  await s.settle();
  expect((await s.pool.query(`select status from intents where id = $1`, [r.body.intent.id])).rows[0].status).toBe('CAPTURED');
  return { intentId: r.body.intent.id, orderId: r.body.intent.orderId };
}

describe('objection fee and refunds', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack();
    await s.seedExam();
  });
  beforeEach(async () => {
    await s.sim.setControl(CONTROL_DEFAULTS);
    s.deps.failpoint = undefined;
  });
  afterAll(async () => {
    await s.stop();
  });

  it('a batch of N questions is ONE payment of N x 10,000 paise, announced to keys with the batch id as refId', async () => {
    const { intentId } = await paidBatch(s, 'c-batch', 'batch-A', [11, 12, 13]);
    const evt = (await s.events('payment.captured')).find((e) => e.intentId === intentId);
    expect(evt).toMatchObject({ purpose: 'OBJECTION_FEE', candidateId: 'c-batch', refId: 'batch-A', amountPaise: 30_000 });
    // another candidate's batch is "not found", and so is a batch nobody filed
    expect((await objectionFee(s, 'c-snoop', 'batch-A')).status).toBe(404);
    expect((await objectionFee(s, 'c-batch', 'batch-nope')).body.error.code).toBe('NO_OBLIGATION');
    // paying the same batch again returns the settled payment
    const again = await objectionFee(s, 'c-batch', 'batch-A');
    expect(again.status).toBe(200);
    expect(again.body.intent).toMatchObject({ id: intentId, status: 'CAPTURED' });
  });

  it('an upheld objection is refunded EXACTLY once, however often the decision is delivered (same message or re-emitted)', async () => {
    const cand = 'c-five';
    await paidBatch(s, cand, 'batch-5', [21, 22, 23]);
    const payload = decided([
      { objectionId: 'o21', batchId: 'batch-5', candidateId: cand, q: 21, upheld: true },
      { objectionId: 'o22', batchId: 'batch-5', candidateId: cand, q: 22, upheld: false },
      { objectionId: 'o23', batchId: 'batch-5', candidateId: cand, q: 23, upheld: true },
    ]);
    const sameMessage = randomUUID();
    const results = [await s.deliver('objection.decided', payload, { id: sameMessage }), await s.deliver('objection.decided', payload, { id: sameMessage }), await s.deliver('objection.decided', payload, { id: sameMessage })];
    expect(results).toEqual(['ok', 'duplicate', 'duplicate']);
    // the keys service re-emits the same decision (new message ids), twice, even concurrently
    await Promise.all([s.deliver('objection.decided', payload), s.deliver('objection.decided', payload), s.deliver('objection.decided', decided(payload.items as never, 3))]);

    expect((await requests(s, cand)).map((r) => `${r.refund_ref}:${r.status}:${r.amount_paise}`)).toEqual(['objection:o21:PENDING:10000', 'objection:o23:PENDING:10000']);
    expect(await s.jobCount()).toBe(2); // one job per upheld objection, not one per delivery
    await s.settle();

    expect((await requests(s, cand)).map((r) => r.status)).toEqual(['PROCESSED', 'PROCESSED']);
    const [chargeEntry, ...refundEntries] = (await ledger(s, cand)).map((entry) => `${entry.kind}:${entry.amount_paise}:${entry.ref}`);
    const chargeRef = (await s.pool.query(`select 'charge:' || id as r from intents where candidate_id = $1`, [cand])).rows[0].r;
    expect(chargeEntry).toBe(`CHARGE:30000:${chargeRef}`);
    // Independent refunds can commit in either order.
    expect(refundEntries.sort()).toEqual([
      'REFUND:-10000:refund:objection:o21',
      'REFUND:-10000:refund:objection:o23',
    ]);
    const refunded = (await s.events('payment.refunded')).filter((e) => e.candidateId === cand);
    expect(refunded.map((e) => e.refundRef).sort()).toEqual(['objection:o21', 'objection:o23']);
    expect(refunded[0]).toMatchObject({ reason: 'OBJECTION_UPHELD', refId: 'batch-5', amountPaise: 10_000 });

    // ground truth at the gateway: two refunds of ₹100, one per upheld objection
    const truth = await s.stats();
    expect(truth.refunds['objection:o21']).toMatchObject({ issued: 1, amountPaise: 10_000 });
    expect(truth.refunds['objection:o23']).toMatchObject({ issued: 1, amountPaise: 10_000 });
    const mine = Object.values(truth.receipts as Record<string, { refundedPaise: number }>).filter((r) => r.refundedPaise > 0);
    expect(mine.reduce((a, r) => a + r.refundedPaise, 0)).toBeGreaterThanOrEqual(20_000);

    // the candidate's own view
    const view = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token: s.token('candidate', cand) })).body;
    expect(view.totals).toEqual({ chargedPaise: 30_000, refundedPaise: 20_000, netPaidPaise: 10_000 });
    expect(view.refunds.map((r: { status: string }) => r.status)).toEqual(['PROCESSED', 'PROCESSED']);

    // even a THIRD wave of redeliveries long after is a no-op
    await s.deliver('objection.decided', payload);
    await s.settle();
    expect(await s.jobCount()).toBe(0);
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(2);
    const checks = await invariantsOk(s);
    expect(checks.find((c) => c.id === 'PAY-2')!.detail.violations).toBe(0);
  });

  it('gateway failures and timeouts only delay a refund: retried under the same refundRef, the gateway refunds once', async () => {
    const cand = 'c-flaky';
    await paidBatch(s, cand, 'batch-F', [31]);
    await s.control({ refundFailCount: 1, refundTimeoutCount: 1, createTimeoutMs: 1500 });
    await s.deliver('objection.decided', decided([{ objectionId: 'o31', batchId: 'batch-F', candidateId: cand, q: 31, upheld: true }]));
    await s.drainJobs(); // 503: nothing refunded
    expect((await requests(s, cand))[0]!.status).toBe('PENDING');
    expect((await s.stats()).refunds['objection:o31']).toBeUndefined();
    s.advance(10_000);
    await s.sweep(); // the loop re-queues it
    await s.drainJobs(); // the refund IS applied by the gateway, but the answer comes too late: unknown
    expect((await requests(s, cand))[0]!.status).toBe('PENDING');
    expect((await s.stats()).refunds['objection:o31']).toMatchObject({ issued: 1, amountPaise: 10_000 });
    expect(await ledger(s, cand)).toHaveLength(1); // only the charge: we have no proof yet, so no refund line
    s.advance(20_000);
    await s.sweep();
    await s.drainJobs(); // same refundRef: the gateway answers with the refund it already made
    expect((await requests(s, cand))[0]!.status).toBe('PROCESSED');
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(1);
    expect((await s.stats()).refunds['objection:o31']).toMatchObject({ issued: 1, amountPaise: 10_000, calls: 2 });
    expect((await s.events('payment.refunded')).filter((e) => e.candidateId === cand)).toHaveLength(1);
    await invariantsOk(s);
  });

  it('a refund the gateway keeps PENDING is completed by its refund.processed callback; a duplicate callback an hour later changes nothing', async () => {
    const cand = 'c-slow';
    await paidBatch(s, cand, 'batch-S', [41]);
    await s.control({ refundPendingSec: 300, callbacksPerCapture: 2 });
    await s.deliver('objection.decided', decided([{ objectionId: 'o41', batchId: 'batch-S', candidateId: cand, q: 41, upheld: true }]));
    await s.settle();
    expect((await requests(s, cand))[0]).toMatchObject({ status: 'PENDING' });
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(0);
    s.advance(301_000); // the refund completes at the bank and the gateway calls back
    await s.settle();
    expect((await requests(s, cand))[0]).toMatchObject({ status: 'PROCESSED' });
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(1);
    s.advance(3_700_000); // the duplicate refund.processed arrives an hour late
    await s.settle();
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(1);
    expect((await s.events('payment.refunded')).filter((e) => e.candidateId === cand)).toHaveLength(1);
    const cb = (await s.pool.query(`select count(*)::int as n, max(deliveries)::int as d from gateway_callbacks where type = 'refund.processed'`)).rows[0];
    expect(cb.d).toBe(2);
    expect((await s.stats()).refunds['objection:o41']).toMatchObject({ issued: 1 });
    await invariantsOk(s);
  });

  it('refunds can never exceed what the batch paid: the surplus request is refused, not paid', async () => {
    const cand = 'c-over';
    await paidBatch(s, cand, 'batch-O', [51]); // one question paid: ₹100
    await s.deliver(
      'objection.decided',
      decided([
        { objectionId: 'o51a', batchId: 'batch-O', candidateId: cand, q: 51, upheld: true },
        { objectionId: 'o51b', batchId: 'batch-O', candidateId: cand, q: 51, upheld: true }, // a buggy second decision of the same question
      ]),
    );
    await s.settle();
    const rs = await requests(s, cand);
    expect(rs.map((r) => `${r.refund_ref}:${r.status}`)).toEqual(['objection:o51a:PROCESSED', 'objection:o51b:REJECTED']);
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(1);
    expect((await s.events('ops.alert')).some((a) => a.kind === 'payment.refund_over_charge' && a.subject === 'objection:o51b')).toBe(true);
    await invariantsOk(s);
  });

  it('a decision that arrives before the payment is captured waits for the charge instead of refunding money it never received', async () => {
    const cand = 'c-early';
    await s.submitObjectionBatch(cand, 'batch-E', [61]);
    await s.deliver('objection.decided', decided([{ objectionId: 'o61', batchId: 'batch-E', candidateId: cand, q: 61, upheld: true }]));
    await s.drainJobs();
    expect((await requests(s, cand))[0]).toMatchObject({ status: 'PENDING' });
    expect((await s.stats()).refunds['objection:o61']).toBeUndefined();
    const pay = await objectionFee(s, cand, 'batch-E');
    await s.bank(pay.body.intent.orderId);
    await s.settle();
    s.advance(10_000);
    await s.sweep();
    await s.settle();
    expect((await requests(s, cand))[0]).toMatchObject({ status: 'PROCESSED' });
    expect((await ledger(s, cand)).map((l) => l.kind)).toEqual(['CHARGE', 'REFUND']);
    await invariantsOk(s);
  });

  it('objections that were not upheld (or refund nothing) create nothing; an off-policy batch amount raises an alert but is honoured', async () => {
    const cand = 'c-none';
    await paidBatch(s, cand, 'batch-N', [71, 72]);
    await s.deliver('objection.decided', decided([{ objectionId: 'o71', batchId: 'batch-N', candidateId: cand, q: 71, upheld: false }, { objectionId: 'o72', batchId: 'batch-N', candidateId: cand, q: 72, upheld: true, refundPaise: 0 }]));
    expect(await requests(s, cand)).toEqual([]);
    await s.deliver('objection.batch_submitted', { batchId: 'batch-odd', candidateId: 'c-odd', rollNo: 'SG26000009', shift: 1, questions: [1, 2], amountPaise: 15_000 });
    expect((await s.pool.query(`select amount_paise from obligations where ref_id = 'batch-odd'`)).rows[0].amount_paise).toBe(15_000);
    expect((await s.events('ops.alert')).some((a) => a.kind === 'payment.objection_amount_unexpected' && a.subject === 'batch-odd')).toBe(true);
  });

  it('a batch paid twice: the duplicate is refunded in full and does not eat into the refunds of the upheld objections', async () => {
    const cand = 'c-objdup';
    await s.submitObjectionBatch(cand, 'batch-D', [91, 92]); // 2 questions: 20,000 paise
    await s.control({ doubleCapture: true });
    const r = await objectionFee(s, cand, 'batch-D');
    await s.bank(r.body.intent.orderId);
    await s.bank(r.body.intent.orderId); // the candidate pays the batch twice
    await s.settle();
    expect((await s.pool.query(`select status from intents where candidate_id = $1 order by attempt`, [cand])).rows.map((x) => x.status)).toEqual(['CAPTURED', 'DUPLICATE']);
    await s.deliver('objection.decided', decided([{ objectionId: 'o91', batchId: 'batch-D', candidateId: cand, q: 91, upheld: true }, { objectionId: 'o92', batchId: 'batch-D', candidateId: cand, q: 92, upheld: true }]));
    await s.settle();
    // both upheld objections are refunded although the duplicate's own refund (reason DUPLICATE_CHARGE) is also against this batch
    expect((await requests(s, cand)).map((x) => `${x.refund_ref.split(':')[0]}:${x.status}`).sort()).toEqual(['dup:PROCESSED', 'objection:PROCESSED', 'objection:PROCESSED']);
    expect((await ledger(s, cand)).map((l) => `${l.kind}:${l.amount_paise}`).sort()).toEqual(['CHARGE:20000', 'CHARGE:20000', 'REFUND:-10000', 'REFUND:-10000', 'REFUND:-20000']);
    expect((await s.events('payment.captured')).filter((e) => e.candidateId === cand)).toHaveLength(1);
    await s.control({ doubleCapture: false });
    await invariantsOk(s);
  });

  it('crash safety: dying between "ledger written" and COMMIT leaves nothing behind; the retry completes the refund once', async () => {
    const cand = 'c-crash-refund';
    await paidBatch(s, cand, 'batch-C', [81]);
    await s.deliver('objection.decided', decided([{ objectionId: 'o81', batchId: 'batch-C', candidateId: cand, q: 81, upheld: true }]));
    let armed = true;
    s.deps.failpoint = (name) => {
      if (name === 'refund:after-ledger' && armed) {
        armed = false;
        throw new Error('SIGKILL (simulated)');
      }
    };
    await expect(s.drainJobs()).rejects.toThrow('SIGKILL');
    // the transaction rolled back as a whole: request still PENDING, no ledger line, no event
    expect((await requests(s, cand))[0]).toMatchObject({ status: 'PENDING' });
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(0);
    expect((await s.events('payment.refunded')).filter((e) => e.candidateId === cand)).toHaveLength(0);
    expect((await s.stats()).refunds['objection:o81']).toMatchObject({ issued: 1 }); // the gateway did refund before we died
    // the process restarts: the job is redelivered (or the sweep re-queues it); the same refundRef is answered idempotently
    s.advance(40_000);
    await s.sweep();
    await s.settle();
    expect((await requests(s, cand))[0]).toMatchObject({ status: 'PROCESSED' });
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(1);
    expect((await s.events('payment.refunded')).filter((e) => e.candidateId === cand)).toHaveLength(1);
    expect((await s.stats()).refunds['objection:o81']).toMatchObject({ issued: 1, calls: 2 });
    await invariantsOk(s);
  });

  it('crash safety: dying after the capture UPDATE or after the ledger insert rolls everything back; the retry captures once', async () => {
    for (const point of ['capture:after-update', 'capture:after-ledger']) {
      const cand = `c-crash-${point.split(':')[1]}`;
      await s.submitApplication(cand);
      const r = await s.api('POST', `/api/v1/exams/${s.examId}/payments/fee`, { token: s.token('candidate', cand), headers: { 'idempotency-key': randomUUID() } });
      await s.bank(r.body.intent.orderId);
      let armed = true;
      s.deps.failpoint = (name) => {
        if (name === point && armed) {
          armed = false;
          throw new Error('SIGKILL (simulated)');
        }
      };
      await expect(s.settle()).rejects.toThrow('SIGKILL');
      expect((await s.pool.query(`select status from intents where id = $1`, [r.body.intent.id])).rows[0].status).toBe('PENDING');
      expect(await ledger(s, cand)).toHaveLength(0);
      expect((await s.events('payment.captured')).filter((e) => e.candidateId === cand)).toHaveLength(0);
      s.advance(40_000);
      await s.sweep();
      await s.settle();
      expect((await s.pool.query(`select status from intents where id = $1`, [r.body.intent.id])).rows[0].status).toBe('CAPTURED');
      expect(await ledger(s, cand)).toHaveLength(1);
      expect((await s.events('payment.captured')).filter((e) => e.candidateId === cand)).toHaveLength(1);
    }
    await invariantsOk(s);
  });
});

describe('a refund the gateway keeps rejecting', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack({ cfg: { refundRejectAfterAttempts: 3 } });
    await s.seedExam();
  });
  afterAll(async () => {
    await s.stop();
  });

  it('is retried a few times, then parked for finance with a critical alert; it is never marked paid and the candidate sees it pending', async () => {
    const cand = 'c-rejected';
    await paidBatch(s, cand, 'batch-R', [101]);
    const real = s.deps.gateway;
    s.deps.gateway = { createOrder: (i) => real.createOrder(i), getOrder: (id) => real.getOrder(id), refund: async () => ({ kind: 'rejected', httpStatus: 422, body: { error: { code: 'REFUND_NOT_ALLOWED' } } }) };
    try {
      await s.deliver('objection.decided', decided([{ objectionId: 'o101', batchId: 'batch-R', candidateId: cand, q: 101, upheld: true }]));
      for (let attempt = 0; attempt < 5; attempt++) {
        await s.drainJobs();
        s.advance(200_000);
        await s.sweep();
      }
    } finally {
      s.deps.gateway = real;
    }
    const [r] = await requests(s, cand);
    expect(r).toMatchObject({ refund_ref: 'objection:o101', status: 'REJECTED' });
    expect((await ledger(s, cand)).filter((l) => l.kind === 'REFUND')).toHaveLength(0);
    expect((await s.events('payment.refunded')).filter((e) => e.candidateId === cand)).toHaveLength(0);
    const alerts = (await s.events('ops.alert')).filter((a) => a.kind === 'payment.refund_rejected');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'critical', subject: 'objection:o101' });
    const parked = (await s.api('GET', `/api/v1/exams/${s.examId}/payments/refunds?status=REJECTED`, { token: s.token('finance', 'fin-1') })).body.refunds;
    expect(parked).toHaveLength(1);
    expect(parked[0].lastError).toContain('422');
    expect((await s.api('GET', `/api/v1/exams/${s.examId}/payments/me`, { token: s.token('candidate', cand) })).body.refunds[0].status).toBe('REJECTED');
    // nothing keeps retrying it
    s.advance(10_000_000);
    expect((await s.sweep()).refunds).toBe(0);
    await invariantsOk(s);
  });
});
