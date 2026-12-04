import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { JOBS_EXCHANGE } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { AppError, FakeClock, createLogger, createTestDb, setRuntime, withTx } from '@ph/kernel';
import type { ConsumerSpec, Pool, TestDb } from '@ph/kernel';
import { defaultConfig } from '../../services/payments/config';
import { makeConsumers } from '../../services/payments/handlers';
import { initiatePayment } from '../../services/payments/initiate';
import { ingestCallback } from '../../services/payments/callbacks';
import { onApplicationSubmitted, onExamCreated, onObjectionBatchSubmitted, onObjectionDecided } from '../../services/payments/inputs';
import { invariants } from '../../services/payments/invariants';
import { sweepExam } from '../../services/payments/sweep';
import { enqueueVerify } from '../../services/payments/types';
import type { Deps } from '../../services/payments/types';
import { verifyIntent } from '../../services/payments/verify';
import type { IntentStatus } from '../../services/payments/domain';
import { FEE, FakeGateway, RETRY_TAIL, ReferenceModel, actionArb, checkInvariants, hasLiveIntent, latest, monotonicViolations, normalForm } from './payments-model';
import type { Action, Snapshot, World } from './payments-model';

/*
 * The same random sequences as the pure property test, run against the REAL implementation: PostgreSQL with the real migrations,
 * the real service code (initiate / callbacks / verify / settle / refunds / sweep) and the real consumer handlers. Three runs:
 *  - sequential, differential: the database-backed service must end in exactly the state the reference model predicts;
 *  - concurrent: batches of actions executed with Promise.all and workers consuming jobs in parallel: invariants only;
 *  - the same invariants as the /internal/.../invariants endpoint (PAY-1..PAY-5) must hold after every run.
 */

const log = createLogger('payments-prop', 'test', 'error');
let db: TestDb;
let pool: Pool;
let clock: FakeClock;
let runNo = 0;

beforeAll(async () => {
  db = await createTestDb('payments');
  pool = db.pool;
  clock = new FakeClock();
  setRuntime({ service: 'payments', instance: 'prop', clock });
});
afterAll(async () => {
  await db.drop();
});

const envelope = (examId: string, type: string, payload: unknown): Envelope<any> => ({ id: randomUUID(), type, version: 1, examId, occurredAt: clock.iso(examId), producer: 'test', traceId: 'prop', payload });

class DbWorld implements World {
  readonly gw: FakeGateway;
  readonly deps: Deps;
  private readonly consumers: ConsumerSpec[];
  private readonly callbackIds = new Map<string, string>();
  /** the failpoint the next transaction dies at (simulated SIGKILL), once */
  armedCrash: string | null = null;

  constructor(
    readonly examId: string,
    readonly candidateId: string,
    private readonly concurrency: number,
  ) {
    this.gw = new FakeGateway(examId);
    this.deps = {
      pool,
      clock,
      gateway: this.gw,
      cfg: defaultConfig({ notifyUrl: 'http://payments.test/hook', obligationWaitMs: 0 }),
      failpoint: (name) => {
        if (this.armedCrash === name) {
          this.armedCrash = null;
          throw new Error(`SIGKILL at ${name}`);
        }
      },
    };
    this.consumers = makeConsumers(this.deps);
  }

  async seed(): Promise<void> {
    await withTx(pool, (tx) =>
      onExamCreated(tx, this.deps, envelope(this.examId, 'exam.created', { name: 'x', shortName: 'x', year: 2026, shifts: [], applicationOpensAt: '', applicationClosesAt: '', feePaise: FEE, objectionFeePaise: 10_000, questionsPerShift: 150, options: [], marking: { correct: 100, wrong: -25, blank: 0 } })),
    );
    await withTx(pool, (tx) =>
      onApplicationSubmitted(tx, this.deps, envelope(this.examId, 'application.submitted', { candidateId: this.candidateId, rollNo: 'SG26000001', name: 'x', submittedAt: clock.iso(this.examId), waiverClaim: null })),
    );
  }

  async act(a: Action): Promise<void> {
    switch (a.t) {
      case 'initiate': {
        this.gw.modes.create = a.create;
        try {
          await initiatePayment(this.deps, { examId: this.examId, candidateId: this.candidateId, purpose: 'EXAM_FEE', refId: '' });
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
        }
        return;
      }
      case 'pay':
        this.gw.pay(a.order);
        return;
      case 'payAgain':
        this.gw.payAgain(a.order);
        return;
      case 'bankFail':
        this.gw.bankFail(a.order);
        return;
      case 'expire':
        this.gw.expire(a.order);
        return;
      case 'callback':
        return this.callback(a.order, a.kind === 'captured' ? 'payment.captured' : 'payment.failed', a.dup);
      case 'verify': {
        const ids = (await pool.query<{ id: string }>(`select id from intents where exam_id = $1 order by attempt`, [this.examId])).rows;
        const i = latest(ids, a.intent);
        if (!i) return;
        await enqueueVerify(pool, { intentId: i.id, examId: this.examId, trigger: 'prop', orderHint: a.hint === null ? null : (this.gw.at(a.hint)?.id ?? null) });
        return;
      }
      case 'drain':
        return this.runJobs();
      case 'sweep':
        await sweepExam(this.deps, this.examId, { force: true });
        return this.runJobs();
      case 'lag':
        this.gw.modes.lag = a.on;
        return;
      case 'query':
        this.gw.modes.query = a.mode;
        return;
      case 'refundMode':
        this.gw.modes.refund = a.mode;
        return;
    }
  }

  private async callback(orderIndex: number, type: 'payment.captured' | 'payment.failed', dup: boolean): Promise<void> {
    const order = this.gw.at(orderIndex);
    if (!order) return;
    const key = `${order.id}|${type}`;
    const known = this.callbackIds.get(key);
    // a duplicate delivery re-sends the same eventId (the service must treat it as already seen)
    const eventId = dup && known ? known : `evt-${++runNo}-${randomUUID().slice(0, 8)}`;
    this.callbackIds.set(key, eventId);
    await ingestCallback(this.deps, { eventId, type, orderId: order.id, receipt: order.receipt, amountPaise: FEE, examId: this.examId });
  }

  /** Workers consuming the job queue: FIFO, `concurrency` at a time (1 = deterministic). */
  async runJobs(): Promise<void> {
    for (let guard = 0; guard < 300; guard++) {
      const { rows } = await pool.query<{ seq: number; body: Envelope; routing_key: string }>(
        `update outbox set published_at = now() where seq in (select seq from outbox where published_at is null and exchange = $1 and body->>'examId' = $2 order by seq limit $3 for update skip locked) returning seq, body, routing_key`,
        [JOBS_EXCHANGE, this.examId, this.concurrency],
      );
      if (rows.length === 0) return;
      rows.sort((x, y) => x.seq - y.seq);
      await Promise.all(
        rows.map(async (r) => {
          const spec = this.consumers.find((c) => c.queue.name === r.routing_key)!;
          await spec.handler(r.body, { db: pool as never, pool, log, attempt: 0, wireVersion: 1 });
        }),
      );
    }
  }

  async quiesce(): Promise<void> {
    this.gw.normalise();
    for (const o of this.gw.orders) {
      if (o.status === 'CAPTURED' && !this.callbackIds.has(`${o.id}|payment.captured`)) await this.callback(this.gw.orders.length - 1 - this.gw.orders.indexOf(o), 'payment.captured', false);
    }
    for (let round = 0; round < 8; round++) {
      await sweepExam(this.deps, this.examId, { force: true });
      await this.runJobs();
    }
  }

  async snapshot(): Promise<Snapshot> {
    const q = <T extends object>(sql: string) => pool.query<T>(sql, [this.examId]).then((r) => r.rows);
    const [intents, ledger, captured, refunded, refunds] = await Promise.all([
      q<{ id: string; status: IntentStatus; orderId: string | null }>(`select id, status, order_id as "orderId" from intents where exam_id = $1 order by attempt`),
      q<{ kind: 'CHARGE' | 'REFUND' | 'WAIVER'; amount: number; ref: string; intentId: string; reason: string | null }>(
        `select kind, amount_paise as amount, ref, intent_id as "intentId", reason from ledger_entries where exam_id = $1 order by seq`,
      ),
      q<{ id: string }>(`select body->'payload'->>'intentId' as id from outbox where body->>'type' = 'payment.captured' and body->>'examId' = $1 order by seq`),
      q<{ ref: string }>(`select body->'payload'->>'refundRef' as ref from outbox where body->>'type' = 'payment.refunded' and body->>'examId' = $1 order by seq`),
      q<{ ref: string; status: string; amount: number; intentId: string | null }>(`select refund_ref as ref, status, amount_paise as amount, intent_id as "intentId" from refund_requests where exam_id = $1`),
    ]);
    return { intents, ledger, capturedEvents: captured.map((r) => r.id), refundEvents: refunded.map((r) => r.ref), refunds };
  }

  async paySelfCheck(): Promise<string[]> {
    const r = await invariants(this.deps, this.examId);
    return r.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${JSON.stringify(c.detail)}`);
  }
}

async function newWorld(concurrency: number): Promise<DbWorld> {
  const n = ++runNo;
  const w = new DbWorld(`exam-p${n}-${randomUUID().slice(0, 6)}`, `cand-${n}`, concurrency);
  await w.seed();
  return w;
}

describe('payments on PostgreSQL: the random sequences, sequentially, against the reference model', () => {
  it('the real service ends every sequence exactly where the model does, and every invariant holds after every action', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: 30 }), async (actions) => {
        const model = new ReferenceModel(new FakeGateway());
        const real = await newWorld(1);
        const seenReal = new Map<string, IntentStatus>();
        for (const [n, a] of actions.entries()) {
          await model.act(a);
          await real.act(a);
          const snap = await real.snapshot();
          const bad = [...checkInvariants(snap, real.gw, { quiescent: false }), ...monotonicViolations(seenReal, snap)];
          expect(bad, `after action #${n} ${JSON.stringify(a)}`).toEqual([]);
        }
        for (const w of [model, real]) {
          await w.quiesce();
          if (!hasLiveIntent(await w.snapshot())) {
            for (const a of RETRY_TAIL) await w.act(a);
            await w.quiesce();
          }
        }
        const snap = await real.snapshot();
        expect([...checkInvariants(snap, real.gw, { quiescent: true }), ...monotonicViolations(seenReal, snap)]).toEqual([]);
        expect(await real.paySelfCheck()).toEqual([]);
        expect(normalForm(snap), JSON.stringify(actions)).toEqual(normalForm(await model.snapshot()));
      }),
      { numRuns: 60 },
    );
  });
});

describe('payments on PostgreSQL: concurrency (batches of actions in parallel, several workers)', () => {
  it('concurrent initiations, callbacks, verifications and sweeps never break an invariant', async () => {
    const batches = fc.array(fc.array(actionArb, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 10 });
    await fc.assert(
      fc.asyncProperty(batches, async (batchList) => {
        const real = await newWorld(6);
        const seen = new Map<string, IntentStatus>();
        for (const [n, batch] of batchList.entries()) {
          await Promise.all(batch.map((a) => real.act(a)));
          const snap = await real.snapshot();
          const bad = [...checkInvariants(snap, real.gw, { quiescent: false }), ...monotonicViolations(seen, snap)];
          expect(bad, `after batch #${n} ${JSON.stringify(batch)}`).toEqual([]);
        }
        await real.quiesce();
        if (!hasLiveIntent(await real.snapshot())) {
          for (const a of RETRY_TAIL) await real.act(a);
          await real.quiesce();
        }
        const snap = await real.snapshot();
        expect([...checkInvariants(snap, real.gw, { quiescent: true }), ...monotonicViolations(seen, snap)], JSON.stringify(batchList)).toEqual([]);
        expect(await real.paySelfCheck()).toEqual([]);
      }),
      { numRuns: 40 },
    );
  });

  it('twelve verifications of the same paid intent at once: one capture, one CHARGE line, one payment.captured', async () => {
    const w = await newWorld(1);
    await w.act({ t: 'initiate', create: 'ok' });
    w.gw.pay(0);
    const { id } = (await pool.query<{ id: string }>(`select id from intents where exam_id = $1`, [w.examId])).rows[0]!;
    const results = await Promise.all(Array.from({ length: 12 }, () => verifyIntent(w.deps, { intentId: id })));
    // exactly one verification performs the capture; the others either lose the race (noop) or arrive after it and never need to ask
    expect(results.filter((r) => r.decision?.kind === 'capture')).toHaveLength(1);
    expect(results.filter((r) => r.decision && r.decision.kind !== 'capture' && r.decision.kind !== 'noop')).toEqual([]);
    const s = await w.snapshot();
    expect(s.capturedEvents).toEqual([id]);
    expect(s.ledger).toHaveLength(1);
    expect(await w.paySelfCheck()).toEqual([]);
  });

  it('the duplicate capture is recorded once however many verifications race for it', async () => {
    const w = await newWorld(1);
    await w.act({ t: 'initiate', create: 'ok' });
    const first = w.gw.pay(0)!;
    const extra = w.gw.payAgain(0)!;
    const { id } = (await pool.query<{ id: string }>(`select id from intents where exam_id = $1`, [w.examId])).rows[0]!;
    await Promise.all([
      ...Array.from({ length: 6 }, () => verifyIntent(w.deps, { intentId: id, orderHint: extra.id })),
      ...Array.from({ length: 6 }, () => verifyIntent(w.deps, { intentId: id })),
    ]);
    await w.runJobs();
    const s = await w.snapshot();
    expect(s.intents.map((i) => i.status).sort()).toEqual(['CAPTURED', 'DUPLICATE']);
    expect(s.refunds).toHaveLength(1);
    expect(s.ledger.filter((l) => l.kind === 'CHARGE')).toHaveLength(2);
    await w.quiesce();
    expect((await w.snapshot()).ledger.filter((l) => l.kind === 'REFUND')).toHaveLength(1);
    expect(first.status).toBe('CAPTURED');
    expect(await w.paySelfCheck()).toEqual([]);
  });

  it('thirty concurrent initiations open one intent and ask the gateway for one order', async () => {
    const w = await newWorld(1);
    await Promise.all(Array.from({ length: 30 }, () => w.act({ t: 'initiate', create: 'ok' })));
    expect((await w.snapshot()).intents).toHaveLength(1);
    expect(w.gw.orders).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ refunds: exactly once per reference, under crashes */

type RefundAction =
  | { t: 'decide'; items: Array<{ id: number; upheld: boolean }> }
  | { t: 'jobs'; mode: 'ok' | 'timeout' | 'pending' | 'fail'; crash: 'none' | 'refund:after-update' | 'refund:after-ledger' }
  | { t: 'sweep' };

const refundActions = fc.array(
  fc.oneof(
    { weight: 4, arbitrary: fc.record({ t: fc.constant('decide' as const), items: fc.array(fc.record({ id: fc.integer({ min: 1, max: 5 }), upheld: fc.boolean() }), { minLength: 1, maxLength: 5 }) }) },
    { weight: 5, arbitrary: fc.record({ t: fc.constant('jobs' as const), mode: fc.constantFrom('ok' as const, 'ok' as const, 'timeout' as const, 'pending' as const, 'fail' as const), crash: fc.constantFrom('none' as const, 'none' as const, 'refund:after-update' as const, 'refund:after-ledger' as const) }) },
    { weight: 2, arbitrary: fc.constant({ t: 'sweep' as const }) },
  ),
  { minLength: 1, maxLength: 16 },
);

describe('payments on PostgreSQL: an upheld objection is refunded exactly once, whatever redelivery, timeouts and crashes do', () => {
  it('per refund reference: <= 1 ledger line, <= 1 payment.refunded, <= 1 gateway refund; the batch never gets back more than it paid', async () => {
    await fc.assert(
      fc.asyncProperty(refundActions, async (actions: RefundAction[]) => {
        const w = await newWorld(1);
        const batchId = `batch-${runNo}`;
        const cand = `cand-obj-${runNo}`;
        // a paid batch of 3 questions (30,000 paise)
        await withTx(pool, (tx) => onObjectionBatchSubmitted(tx, w.deps, envelope(w.examId, 'objection.batch_submitted', { batchId, candidateId: cand, rollNo: 'SG26000002', shift: 1, questions: [1, 2, 3], amountPaise: 30_000 })));
        const charge = await initiatePayment(w.deps, { examId: w.examId, candidateId: cand, purpose: 'OBJECTION_FEE', refId: batchId });
        const order = w.gw.orders.find((o) => o.receipt === charge.intent.id)!;
        order.status = 'CAPTURED';
        order.amount = 30_000; // this batch paid 3 x ₹100
        await verifyIntent(w.deps, { intentId: charge.intent.id });

        const upheld = new Set<number>();
        // objection ids are globally unique in production (the refund reference is a database-wide key): keep them unique per world
        const objectionId = (n: number) => `obj-${runNo}-${n}`;
        for (const a of actions) {
          if (a.t === 'decide') {
            for (const it of a.items) if (it.upheld) upheld.add(it.id);
            await withTx(pool, (tx) =>
              onObjectionDecided(tx, w.deps, envelope(w.examId, 'objection.decided', {
                keyVersion: 1,
                items: a.items.map((it) => ({ objectionId: objectionId(it.id), batchId, candidateId: cand, shift: 1, q: it.id, upheld: it.upheld, refundPaise: it.upheld ? 10_000 : 0, note: '' })),
              })),
            );
          } else if (a.t === 'jobs') {
            w.gw.modes.refund = a.mode;
            w.armedCrash = a.crash === 'none' ? null : a.crash;
            await w.runJobs().catch((e: Error) => {
              if (!/SIGKILL/.test(e.message)) throw e;
            });
            w.armedCrash = null;
          } else {
            await sweepExam(w.deps, w.examId, { force: true });
          }
          // after EVERY step: never more than once per ref, never more than the charge
          const s = await w.snapshot();
          const refundLines = s.ledger.filter((l) => l.kind === 'REFUND');
          expect(new Set(refundLines.map((l) => l.ref)).size, 'a refund ref has two ledger lines').toBe(refundLines.length);
          expect(new Set(s.refundEvents).size, 'payment.refunded twice for one ref').toBe(s.refundEvents.length);
          expect(refundLines.reduce((a, l) => a - l.amount, 0)).toBeLessThanOrEqual(30_000);
          expect([...w.gw.refunds.values()].reduce((a, r) => a + r.amount, 0)).toBeLessThanOrEqual(30_000);
          for (const r of s.refunds) expect((r.status === 'PROCESSED') === refundLines.some((l) => l.ref === `refund:${r.ref}`), `refund ${r.ref} and its ledger line disagree`).toBe(true);
        }

        // the gateway and the workers recover; everything settles
        w.gw.normalise();
        w.armedCrash = null;
        for (let i = 0; i < 4; i++) {
          await sweepExam(w.deps, w.examId, { force: true });
          await w.runJobs();
        }
        const s = await w.snapshot();
        const processed = s.refunds.filter((r) => r.status === 'PROCESSED');
        // every upheld objection (up to what the batch paid) is refunded, exactly once, and nothing else is
        expect(processed.length).toBe(Math.min(3, upheld.size));
        expect(s.refunds.every((r) => r.status === 'PROCESSED' || r.status === 'REJECTED')).toBe(true);
        expect(s.refunds.length).toBe(upheld.size);
        expect(s.ledger.filter((l) => l.kind === 'REFUND')).toHaveLength(processed.length);
        expect(s.refundEvents).toHaveLength(processed.length);
        expect([...w.gw.refunds.keys()].sort()).toEqual(processed.map((r) => r.ref).sort());
        expect(await w.paySelfCheck()).toEqual([]);
      }),
      { numRuns: 45 },
    );
  });
});
