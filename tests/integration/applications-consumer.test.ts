import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { QUEUES, RETRY } from '@ph/contracts';
import type { QueueDef } from '@ph/contracts';
import { Broker, ConsumerHost, createLogger, sleep } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { consumers } from '../../services/applications/handlers';
import { applyAndSubmit, completedItems, createOpenExam, paymentCaptured, png, q, startHarness, validProfile } from './applications-testkit';
import type { Harness } from './applications-testkit';

/**
 * The same consumer the service runs (handlers.ts), driven by the real kernel ConsumerHost over real RabbitMQ:
 * inbox de-duplication, retry tiers and acks. A private queue is used and removed afterwards, so no shared queue is touched.
 */
const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const log = createLogger('applications-consumer-test', 'test', 'silent');
const testQueue: QueueDef = { name: `test.applications.payments.${randomUUID().slice(0, 8)}`, owner: 'test', kind: 'events', bindings: [], prefetch: 5, description: 'private copy of q.applications.payments' };

let h: Harness;
let broker: Broker;
let host: ConsumerHost;

async function until(cond: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(100);
  }
  throw new Error('condition not met in time');
}

beforeAll(async () => {
  h = await startHarness();
  broker = new Broker(AMQP, log, [testQueue]);
  await broker.start();
  host = new ConsumerHost(broker, h.db.pool, log, 'applications', 'applications@test');
  const [spec] = consumers({ clock: h.clock, log } as unknown as ServiceContext);
  expect(spec!.queue.name).toBe(QUEUES.applicationsPayments.name); // the real wiring: this is the queue the service consumes
  await host.register({ ...spec!, queue: testQueue });
});

afterAll(async () => {
  await broker.close();
  const conn = await connect(AMQP);
  const ch = await conn.createChannel();
  for (const name of [testQueue.name, `${testQueue.name}.dlq`, ...RETRY.tiersMs.map((_, i) => `${testQueue.name}.retry.${i + 1}`)]) await ch.deleteQueue(name).catch(() => undefined);
  await conn.close();
  await h.close();
});

const publish = (env: unknown, extra: { messageId?: string } = {}) => broker.publish({ exchange: '', routingKey: testQueue.name, body: env, options: { messageId: extra.messageId } });

describe('the payments consumer over the real broker', () => {
  it('the same message delivered three times completes the application once', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    const env = paymentCaptured(examId, who);
    await Promise.all([publish(env), publish(env), publish(env)]);
    await until(async () => (await q(h, `select status from applications where candidate_id = $1`, [who]))[0].status === 'COMPLETE');
    await sleep(500); // let the duplicates drain
    expect(await completedItems(h, examId)).toHaveLength(1);
    expect(await q(h, `select 1 from inbox where message_id = $1`, [env.id])).toHaveLength(1);
    expect((await broker.queueDepth(testQueue.name)).messages).toBe(0);
    expect((await broker.queueDepth(`${testQueue.name}.dlq`)).messages).toBe(0);
  });

  it('a payment that overtakes the submit is retried with back-off and completes once the application exists', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = h.token('candidate', who);
    await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: validProfile(1) }); // still a draft: no photo, not submitted
    await publish(paymentCaptured(examId, who)); // attempt 0 fails (transient) and goes to retry tier 1 (1 s)
    await sleep(300);
    expect((await q(h, `select status from applications where candidate_id = $1`, [who]))[0].status).toBe('DRAFT');
    await h.http('PUT', `/api/v1/exams/${examId}/applications/me/photo`, { token: t, raw: png(1) });
    expect((await h.http('POST', `/api/v1/exams/${examId}/applications/me/submit`, { token: t })).status).toBe(200);
    await until(async () => (await q(h, `select status from applications where candidate_id = $1`, [who]))[0].status === 'COMPLETE', 20_000);
    expect(await completedItems(h, examId)).toHaveLength(1);
    expect((await broker.queueDepth(`${testQueue.name}.dlq`)).messages).toBe(0);
  });

  it('a malformed message goes to the dead-letter queue at once and blocks nothing behind it', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    await publish({ id: randomUUID(), type: 'payment.captured', version: 1, examId, occurredAt: new Date().toISOString(), producer: 'payments', traceId: 'x', payload: { nonsense: true } });
    await publish(paymentCaptured(examId, who));
    await until(async () => (await broker.queueDepth(`${testQueue.name}.dlq`)).messages === 1);
    await until(async () => (await q(h, `select status from applications where candidate_id = $1`, [who]))[0].status === 'COMPLETE');
    expect(await completedItems(h, examId)).toHaveLength(1);
  });
});
