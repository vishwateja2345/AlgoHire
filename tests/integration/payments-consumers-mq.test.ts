import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { JOBS_EXCHANGE, QUEUES, RETRY } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import { Broker, ConsumerHost, FakeClock, createLogger, createRedis, createTestDb, setRuntime, sleep } from '@ph/kernel';
import type { ConsumerSpec, Redis, TestDb } from '@ph/kernel';
import { defaultConfig } from '../../services/payments/config';
import { ingestCallback } from '../../services/payments/callbacks';
import { makeConsumers } from '../../services/payments/handlers';
import { initiatePayment } from '../../services/payments/initiate';
import type { Deps } from '../../services/payments/types';
import { FakeGateway } from '../property/payments-model';

/*
 * The consumers of the payments service on a REAL broker: kernel ConsumerHost (parse, schema validation, upcast, inbox dedupe in
 * the same transaction, retry tiers, dead letters) running our handlers. Test queues only: nothing here can reach a real
 * service's queue. A small relay stands in for the kernel's OutboxRelay and maps our real job queues onto the test queues.
 */
const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const log = createLogger('payments-mq-test', 'test', 'error');
const u = randomUUID().slice(0, 8);
const testQueue = (real: QueueDef, tag: string, extra: Partial<QueueDef> = {}): QueueDef => ({ ...real, name: `test.payments.${tag}.${u}`, ...extra });
const inputsQ = testQueue(QUEUES.paymentsInputs, 'inputs', { bindings: [] }); // no bindings: only direct publishes reach it
const verifyQ = testQueue(QUEUES.jobsPaymentsVerify, 'verify');
const refundQ = testQueue(QUEUES.jobsPaymentsRefund, 'refund');

async function until(cond: () => boolean | Promise<boolean>, ms = 20_000, step = 40): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
}

describe('payments consumers over RabbitMQ', () => {
  let db: TestDb;
  let redis: Redis;
  let broker: Broker;
  let host: ConsumerHost;
  let deps: Deps;
  let gw: FakeGateway;
  const examId = `exam-mq-${u}`;
  let relayOn = true;
  let relayTimer: NodeJS.Timeout;
  let relayBusy = false;

  const envelope = (type: string, payload: unknown, id: string = randomUUID()): Envelope => ({ id, type, version: 1, examId, occurredAt: new Date().toISOString(), producer: 'test', traceId: 'mq-test', payload });
  const publish = (e: Envelope) => broker.publish({ exchange: '', routingKey: inputsQ.name, body: e, options: { messageId: e.id } });
  const count = async (sql: string, params: unknown[] = []) => (await db.pool.query(sql, params)).rows[0].n as number;

  /** stand-in for the outbox relay: real job rows go to the test queues; events stay in the outbox for the assertions */
  async function pump(): Promise<void> {
    if (relayBusy || !relayOn) return;
    relayBusy = true;
    try {
      const { rows } = await db.pool.query<{ seq: number; id: string; routing_key: string; body: Envelope }>(`select seq, id, routing_key, body from outbox where published_at is null and exchange = $1 order by seq limit 100`, [JOBS_EXCHANGE]);
      for (const r of rows) {
        const target = r.routing_key === QUEUES.jobsPaymentsVerify.name ? verifyQ : r.routing_key === QUEUES.jobsPaymentsRefund.name ? refundQ : null;
        if (!target) continue;
        await broker.publish({ exchange: '', routingKey: target.name, body: r.body, options: { messageId: r.id } });
        await db.pool.query(`update outbox set published_at = now() where seq = $1`, [r.seq]);
      }
    } finally {
      relayBusy = false;
    }
  }

  beforeAll(async () => {
    db = await createTestDb('payments');
    redis = createRedis(REDIS);
    setRuntime({ service: 'payments', instance: 'mq-test', clock: new FakeClock(), redis });
    gw = new FakeGateway(examId);
    deps = { pool: db.pool, clock: new FakeClock(), gateway: gw, cfg: defaultConfig({ notifyUrl: 'http://payments.test/hook', obligationWaitMs: 0 }) };
    broker = new Broker(AMQP, log, [inputsQ, verifyQ, refundQ]);
    await broker.start();
    host = new ConsumerHost(broker, db.pool, log, 'payments-test', 'payments@test', redis);
    const byQueue = new Map<string, QueueDef>([
      [QUEUES.paymentsInputs.name, inputsQ],
      [QUEUES.jobsPaymentsVerify.name, verifyQ],
      [QUEUES.jobsPaymentsRefund.name, refundQ],
    ]);
    for (const spec of makeConsumers(deps) as ConsumerSpec[]) await host.register({ ...spec, queue: byQueue.get(spec.queue.name)! });
    relayTimer = setInterval(() => void pump().catch(() => undefined), 60);
  });
  afterAll(async () => {
    clearInterval(relayTimer);
    await host.drain(3_000).catch(() => undefined);
    await broker.close();
    const conn = await connect(AMQP);
    const ch = await conn.createChannel();
    for (const q of [inputsQ, verifyQ, refundQ]) {
      for (const n of [q.name, `${q.name}.dlq`, ...RETRY.tiersMs.map((_, i) => `${q.name}.retry.${i + 1}`)]) await ch.deleteQueue(n).catch(() => undefined);
    }
    await conn.close();
    redis.disconnect();
    await db.drop();
  });

  const exam = { name: 'x', shortName: 'x', year: 2026, shifts: [{ id: 1, label: 'S1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' }], applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 50_000, objectionFeePaise: 10_000, questionsPerShift: 150, options: ['A'], marking: { correct: 100, wrong: -25, blank: 0 } };

  it('application.submitted arriving BEFORE exam.created is retried by the broker until the policy exists (never priced by guessing)', async () => {
    const app = envelope('application.submitted', { candidateId: 'c-early', rollNo: 'SG26000001', name: 'x', submittedAt: new Date().toISOString(), waiverClaim: null });
    await publish(app);
    await sleep(600);
    expect(await count(`select count(*)::int as n from obligations`)).toBe(0); // no policy yet: nothing created
    await publish(envelope('exam.created', exam));
    await until(async () => (await count(`select count(*)::int as n from obligations where candidate_id = 'c-early'`)) === 1, 15_000); // redelivered after the 1 s retry tier
    expect((await db.pool.query(`select amount_paise from obligations where candidate_id = 'c-early'`)).rows[0].amount_paise).toBe(50_000);
  });

  it('the same message delivered twice by the broker is applied once (inbox in the handler transaction)', async () => {
    const app = envelope('application.submitted', { candidateId: 'c-twice', rollNo: 'SG26000002', name: 'x', submittedAt: new Date().toISOString(), waiverClaim: { category: 'BPL', certificateNo: 'C' } });
    await publish(app);
    await publish(app); // identical id
    await publish({ ...app, id: randomUUID() }); // re-emitted by the producer
    await until(async () => (await count(`select count(*)::int as n from inbox`)) >= 3);
    await sleep(300);
    expect(await count(`select count(*)::int as n from intents where candidate_id = 'c-twice' and status = 'WAIVED'`)).toBe(1);
    expect(await count(`select count(*)::int as n from ledger_entries where candidate_id = 'c-twice' and kind = 'WAIVER'`)).toBe(1);
    expect(await count(`select count(*)::int as n from outbox where body->>'type' = 'payment.waived' and body->'payload'->>'candidateId' = 'c-twice'`)).toBe(1);
  });

  it('jobs travel through the job queues: callback -> verify job -> capture; objection.decided x10 -> two refund jobs -> two refunds', async () => {
    await publish(envelope('objection.batch_submitted', { batchId: 'batch-mq', candidateId: 'c-obj', rollNo: 'SG26000003', shift: 1, questions: [1, 2, 3], amountPaise: 30_000 }));
    await until(async () => (await count(`select count(*)::int as n from obligations where candidate_id = 'c-obj'`)) === 1);

    const paid = await initiatePayment(deps, { examId, candidateId: 'c-obj', purpose: 'OBJECTION_FEE', refId: 'batch-mq' });
    const order = gw.orders.find((o) => o.receipt === paid.intent.id)!;
    order.amount = 30_000;
    gw.pay(0);
    // the signed webhook (HTTP, tested elsewhere) has stored the callback and queued the verification: we start from there
    await ingestCallback(deps, { eventId: 'evt-mq-1', type: 'payment.captured', orderId: order.id, receipt: paid.intent.id, amountPaise: 30_000, examId });
    await until(async () => (await count(`select count(*)::int as n from intents where id = $1 and status = 'CAPTURED'`, [paid.intent.id])) === 1);
    expect(await count(`select count(*)::int as n from ledger_entries where intent_id = $1 and kind = 'CHARGE'`, [paid.intent.id])).toBe(1);

    const decided = envelope('objection.decided', {
      keyVersion: 2,
      items: [
        { objectionId: 'mq-o1', batchId: 'batch-mq', candidateId: 'c-obj', shift: 1, q: 1, upheld: true, refundPaise: 10_000, note: '' },
        { objectionId: 'mq-o2', batchId: 'batch-mq', candidateId: 'c-obj', shift: 1, q: 2, upheld: false, refundPaise: 0, note: '' },
        { objectionId: 'mq-o3', batchId: 'batch-mq', candidateId: 'c-obj', shift: 1, q: 3, upheld: true, refundPaise: 10_000, note: '' },
      ],
    });
    for (let i = 0; i < 5; i++) await publish(decided); // the broker redelivers the very same message
    for (let i = 0; i < 5; i++) await publish({ ...decided, id: randomUUID() }); // the producer re-emits it
    await until(async () => (await count(`select count(*)::int as n from refund_requests where status = 'PROCESSED'`)) === 2);
    await sleep(500);
    expect(await count(`select count(*)::int as n from refund_requests`)).toBe(2);
    expect(await count(`select count(*)::int as n from ledger_entries where kind = 'REFUND'`)).toBe(2);
    expect(await count(`select count(*)::int as n from outbox where body->>'type' = 'payment.refunded'`)).toBe(2);
    expect(gw.refunds.size).toBe(2);
    expect([...gw.refunds.values()].every((r) => r.calls === 1)).toBe(true); // asked the gateway once per refund reference
  });

  it('a message that can never succeed goes straight to the dead-letter queue; nothing else is lost or retried', async () => {
    await publish(envelope('objection.decided', { keyVersion: 1, items: [{ objectionId: 7 }] })); // not the contract shape
    await until(async () => (await broker.queueDepth(`${inputsQ.name}.dlq`)).messages === 1);
    const parked = await broker.peek(`${inputsQ.name}.dlq`);
    expect(String(parked[0]!.headers['x-error'])).toMatch(/objectionId|invalid|expected/i);
    // the good messages before it were all handled and acked: nothing is waiting or unacknowledged on the live queues
    for (const q of [inputsQ, verifyQ, refundQ]) {
      const depth = await broker.queueDepth(q.name);
      expect(depth.messages, q.name).toBe(0);
    }
    for (const q of [verifyQ, refundQ]) expect((await broker.queueDepth(`${q.name}.dlq`)).messages, `${q.name} DLQ`).toBe(0);
  });

  it('a job whose process died before acknowledging is simply redelivered: the effect happens once', async () => {
    // a verification job delivered twice (same message id, as after a consumer crash): the second run finds the work done
    await publish(envelope('application.submitted', { candidateId: 'c-redeliver', rollNo: 'SG26000004', name: 'x', submittedAt: new Date().toISOString(), waiverClaim: null }));
    await until(async () => (await count(`select count(*)::int as n from obligations where candidate_id = 'c-redeliver'`)) === 1);
    const paid = await initiatePayment(deps, { examId, candidateId: 'c-redeliver', purpose: 'EXAM_FEE', refId: '' });
    gw.pay(0);
    const job = envelope('jobs.payments.verify', { intentId: paid.intent.id, trigger: 'test' });
    for (let i = 0; i < 4; i++) await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: verifyQ.name, body: job, options: { messageId: job.id } });
    await until(async () => (await count(`select count(*)::int as n from intents where id = $1 and status = 'CAPTURED'`, [paid.intent.id])) === 1);
    await sleep(400);
    expect(await count(`select count(*)::int as n from ledger_entries where intent_id = $1`, [paid.intent.id])).toBe(1);
    expect(await count(`select count(*)::int as n from outbox where body->>'type' = 'payment.captured' and body->'payload'->>'intentId' = $1`, [paid.intent.id])).toBe(1);
  });
});
