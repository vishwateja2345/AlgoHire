import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { EVENTS_EXCHANGE, RETRY, registry } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import { Broker, ConsumerHost, DOWNCAST_HEADER, OutboxRelay, SystemClock, createLogger, createRedis, createTestDb, emit, setDualPublish, setRuntime, sleep } from '@ph/kernel';
import type { Redis, TestDb } from '@ph/kernel';

/**
 * Dual publishing (the migration window of an event that changed shape) puts a downcast COPY of every event next to the original, under
 * the SAME message id. A consumer that understands both versions used to let whichever of the two reached its inbox first decide, and the copy
 * is lossy (down to the old shape and back up: the fields the old shape does not have come back as defaults). Found by scenario 17: half
 * of the re-issued admit cards in the lookup read model lost their district and shift date. A consumer that also binds the original version
 * now ignores the copy; a consumer pinned to the old version still receives it.
 */
const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const log = createLogger('kernel-dual-publish-test', 'test', 'error');
const uniq = () => randomUUID().slice(0, 8);
const made: string[] = [];
const eventQueue = (name: string, bindings: QueueDef['bindings']): QueueDef => {
  const q: QueueDef = { name: `test.events.${name}.${uniq()}`, owner: 'test', kind: 'events', bindings, prefetch: 5, description: 'test' };
  made.push(q.name);
  return q;
};

async function until(cond: () => boolean | Promise<boolean>, ms = 15_000, step = 50): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
}

const v2Payload = {
  items: [
    {
      candidateId: 'c1', rollNo: 'SG26000001', version: 2, token: 't', objectKey: 'k', runId: null,
      centre: { id: 'c-1', name: 'Govt College', district: 'Tirupati', address: 'Main Rd' },
      shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
      seatNo: 5, accommodations: { groundFloor: false, scribe: false }, photoVersion: 2, urgent: true, issuedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
};

describe('dual publishing and consumers that understand both versions', () => {
  let db: TestDb;
  let redis: Redis;
  beforeAll(async () => {
    db = await createTestDb('ledger');
    redis = createRedis(REDIS);
    setRuntime({ service: 'kernel-test', clock: new SystemClock(), redis });
  });
  afterAll(async () => {
    await setDualPublish(redis, 'card.issued', []).catch(() => undefined);
    redis.disconnect();
    await db.drop();
    // the queues (retry tiers and dead-letter queue included) hold messages: the global teardown only removes idle ones
    const conn = await connect(AMQP);
    const ch = await conn.createChannel();
    for (const base of made) for (const name of [base, `${base}.dlq`, ...RETRY.tiersMs.map((_, i) => `${base}.retry.${i + 1}`)]) await ch.deleteQueue(name).catch(() => undefined);
    await conn.close();
  });

  const harness = async () => {
    const oldQ = eventQueue('old', [{ type: 'card.issued', versions: [1] }]);
    const newQ = eventQueue('new', ['card.issued']);
    const broker = new Broker(AMQP, log, [oldQ, newQ]);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'test', `test@${uniq()}`);
    const examId = `x-${uniq()}`;
    const oldSeen: Array<{ wire: number; district: string }> = [];
    const newSeen: Array<{ wire: number; district: string }> = [];
    const take = (into: typeof oldSeen) => async (env: Envelope<any>, ctx: { wireVersion: number }) => void (env.examId === examId && into.push({ wire: ctx.wireVersion, district: (env.payload as any).items[0].centre.district }));
    await host.register({ queue: oldQ, handler: take(oldSeen) });
    await host.register({ queue: newQ, handler: take(newSeen) });
    return { broker, examId, oldSeen, newSeen };
  };

  it('the copy reaches the old consumer only, and the new consumer keeps the full original even when the copy arrives first', async () => {
    const { broker, examId, oldSeen, newSeen } = await harness();
    const original: Envelope = { id: randomUUID(), type: 'card.issued', version: 2, examId, occurredAt: '2026-12-01T10:00:00.000Z', producer: 'admitcards', traceId: 'trace-1', causationId: null, key: null, payload: v2Payload };
    const copy: Envelope = { ...original, version: 1, payload: registry.toVersion('card.issued', 1, v2Payload) };
    // the worst order: the lossy copy is queued BEFORE the original
    await broker.publishMany([
      { exchange: EVENTS_EXCHANGE, routingKey: registry.routingKey('card.issued', 1), body: copy, options: { messageId: original.id, headers: { [DOWNCAST_HEADER]: 2 } } },
      { exchange: EVENTS_EXCHANGE, routingKey: registry.routingKey('card.issued', 2), body: original, options: { messageId: original.id } },
    ]);
    await until(() => oldSeen.length === 1 && newSeen.length === 1);
    await sleep(500);
    expect(newSeen).toEqual([{ wire: 2, district: 'Tirupati' }]);
    expect(oldSeen).toEqual([{ wire: 1, district: '' }]); // the pinned consumer got the copy: that is what it is for
    await broker.close();
  });

  it('through the relay: one dual-published event is processed once by the new consumer (version 2) and once by the old one (version 1)', async () => {
    const { broker, examId, oldSeen, newSeen } = await harness();
    await setDualPublish(redis, 'card.issued', [1]);
    await sleep(1200); // the relay caches the switch for a second
    const relay = new OutboxRelay(db.pool, db.url, broker, log, redis, 100);
    relay.start();
    await emit(db.pool, { type: 'card.issued', examId, payload: v2Payload });
    await until(() => oldSeen.length === 1 && newSeen.length === 1);
    await sleep(500);
    expect(newSeen).toEqual([{ wire: 2, district: 'Tirupati' }]);
    expect(oldSeen.map((s) => s.wire)).toEqual([1]);
    await setDualPublish(redis, 'card.issued', []);
    await relay.stop();
    await broker.close();
  });

  it('a genuine old-version message (an un-upgraded producer, no copy marker) is still processed by a consumer that binds both versions', async () => {
    const { broker, examId, newSeen } = await harness();
    const v1: Envelope = { id: randomUUID(), type: 'card.issued', version: 1, examId, occurredAt: '2026-12-01T10:00:00.000Z', producer: 'admitcards', traceId: 'trace-2', causationId: null, key: null, payload: registry.toVersion('card.issued', 1, v2Payload) };
    await broker.publish({ exchange: EVENTS_EXCHANGE, routingKey: registry.routingKey('card.issued', 1), body: v1, options: { messageId: v1.id } });
    await until(() => newSeen.length === 1);
    expect(newSeen[0]!.wire).toBe(1);
    await broker.close();
  });
});
