import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { JOBS_EXCHANGE, RETRY } from '@ph/contracts';
import type { QueueDef } from '@ph/contracts';
import { Broker, createLogger, sleep } from '@ph/kernel';

/**
 * The broker closes a CHANNEL (not the connection) that breaks one of its rules: a delivery acknowledged twice, a delivery left
 * unacknowledged longer than the consumer timeout (30 minutes by default), a publish to an unknown exchange. The process then stays
 * healthy but the queue loses its consumer for good, or every later publish fails. Found live: `jobs.notify.sms` had 0 consumers and
 * 123 ready messages after a "delivery acknowledgement timed out" channel error; nothing re-attached it.
 */
const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const log = createLogger('kernel-broker-recovery', 'test', 'error');
const made: string[] = [];
const jobQueue = (name: string): QueueDef => {
  const q: QueueDef = { name: `test.jobs.${name}.${randomUUID().slice(0, 8)}`, owner: 'test', kind: 'jobs', prefetch: 5, description: 'test' };
  made.push(q.name);
  return q;
};

// the queues (and their retry tiers and dead-letter queue) are created by the broker's own topology: leave none behind
afterAll(async () => {
  const conn = await connect(AMQP);
  const ch = await conn.createChannel();
  for (const base of made) for (const name of [base, `${base}.dlq`, ...RETRY.tiersMs.map((_, i) => `${base}.retry.${i + 1}`)]) await ch.deleteQueue(name).catch(() => undefined);
  await conn.close();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 20_000, step = 50): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
}

describe('broker channel recovery', () => {
  it('a consumer whose channel the broker closed is attached again and keeps receiving', async () => {
    const q = jobQueue('channel-closed');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const got: number[] = [];
    let broke = false;
    await broker.consume(
      q.name,
      async (msg, ch) => {
        got.push(JSON.parse(msg.content.toString()).n as number);
        ch.ack(msg);
        if (!broke) {
          broke = true;
          ch.ack(msg); // the same delivery again: 406 PRECONDITION_FAILED, the broker closes this channel (the connection stays up)
        }
      },
      5,
    );
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: { n: 1 } });
    await until(() => got.length === 1);
    // the second message must still be consumed by the SAME broker object (the same process), with no restart
    await sleep(300);
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: { n: 2 } });
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: { n: 3 } });
    await until(() => got.includes(2) && got.includes(3));
    expect((await broker.queueDepth(q.name)).consumers).toBe(1);
    await broker.close();
  });

  it('pause and resume still work and never leave two consumers behind', async () => {
    const q = jobQueue('pause-resume');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const got: number[] = [];
    await broker.consume(q.name, async (msg, ch) => void (got.push(JSON.parse(msg.content.toString()).n as number), ch.ack(msg)), 5);
    await broker.pauseConsuming();
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: { n: 1 } });
    await sleep(400);
    expect(got).toEqual([]);
    await broker.resumeConsuming();
    await until(() => got.length === 1);
    await sleep(500);
    expect((await broker.queueDepth(q.name)).consumers).toBe(1);
    await broker.close();
  });

  it('a publisher channel the broker closed is re-created: later publishes are confirmed again', async () => {
    const q = jobQueue('publisher');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const got: number[] = [];
    await broker.consume(q.name, async (msg, ch) => void (got.push(JSON.parse(msg.content.toString()).n as number), ch.ack(msg)), 5);
    // publishing to an exchange that does not exist is a channel-level error (404 NOT_FOUND): the confirm channel dies
    await broker.publish({ exchange: 'test.no.such.exchange', routingKey: 'x', body: {} }, 3_000).catch(() => undefined);
    let n = 0;
    await until(async () => {
      try {
        await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: { n: ++n } }, 2_000);
        return true;
      } catch {
        return false;
      }
    }, 20_000, 200);
    await until(() => got.length >= 1);
    await broker.close();
  });
});
