import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { registry } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import { Broker, ConsumerHost, blockersForRetiring, createLogger, createRedis, listConsumers, sleep } from '@ph/kernel';
import type { Redis } from '@ph/kernel';
import { CardIssuedV1, legacyConsumer, legacyKeys, legacyState } from '../../simulators/legacy-consumer/consumer';

const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const log = createLogger('legacy-it', 'test', 'silent');

const v2Payload = (n: number, version = 2) => ({
  items: Array.from({ length: n }, (_, i) => ({
    candidateId: `c${i}`,
    rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
    version,
    token: `t${i}`,
    objectKey: `cards/${i}`,
    runId: 'run-1',
    centre: { id: 'C-001', name: 'Govt College', district: 'Tirupati', address: 'Main Rd' },
    shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
    seatNo: 10 + i,
    accommodations: { groundFloor: false, scribe: false },
    photoVersion: 1,
    urgent: false,
    issuedAt: '2026-12-01T00:00:00Z',
  })),
});

const until = async (cond: () => boolean | Promise<boolean>, ms = 15_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(50);
  }
  throw new Error('condition not met in time');
};

describe('legacy consumer fixture (scenario 17): a build that only understands card.issued v1', () => {
  it('the strict v1 parser accepts exactly what the contract downcast produces, and nothing else', () => {
    const down = registry.toVersion('card.issued', 1, v2Payload(3));
    expect(CardIssuedV1.parse(down).items).toHaveLength(3);
    expect(CardIssuedV1.parse(down).items[0]).toMatchObject({ centre: 'Govt College', shift: 2, seatNo: 10 });
    // current (v2) shape: centre is an object, extra fields -> it cannot read it
    expect(() => CardIssuedV1.parse(v2Payload(1))).toThrow();
    // an unknown extra field is refused as well (strict)
    expect(() => CardIssuedV1.parse({ items: [{ ...(down.items[0] as object), surprise: 1 }] })).toThrow();
    expect(() => CardIssuedV1.parse({ items: [{ ...(down.items[0] as object), shift: 'two' }] })).toThrow();
    expect(() => CardIssuedV1.parse({ items: [{ ...(down.items[0] as object), centre: { name: 'x' } }] })).toThrow();
  });

  describe('through the broker (private queue: nothing is published to the shared events exchange)', () => {
    let redis: Redis;
    let broker: Broker;
    const uniq = randomUUID().slice(0, 8);
    const queue: QueueDef = { name: `test.legacy.cards.${uniq}`, owner: 'legacy-consumer', kind: 'events', bindings: [{ type: 'card.issued', versions: [1] }], prefetch: 5, description: 'test copy of q.legacy.cards' };
    const keys = legacyKeys(`legacytest:${uniq}`);
    const mk = (payload: unknown, version: number): Envelope => ({ id: randomUUID(), type: 'card.issued', version, examId: `legacy-${uniq}`, occurredAt: new Date().toISOString(), producer: 'test', traceId: 'tr', payload });

    beforeAll(async () => {
      redis = createRedis(REDIS);
      broker = new Broker(AMQP, log, [queue]);
      await broker.start();
      const host = new ConsumerHost(broker, null, log, 'legacy-consumer', `legacy@${uniq}`, redis);
      await host.register(legacyConsumer(redis, queue, keys));
    }, 60_000);

    afterAll(async () => {
      await broker.close();
      const conn = await connect(AMQP);
      const ch = await conn.createChannel();
      for (const name of [queue.name, `${queue.name}.dlq`, ...[1, 2, 3, 4, 5].map((t) => `${queue.name}.retry.${t}`)]) await ch.deleteQueue(name).catch(() => undefined);
      await conn.close();
      await redis.del(keys.totals, keys.counts, keys.last, keys.errors);
      redis.disconnect();
    });

    it('reads what the relay delivers while v1 is dual-published (the downcast), counts it, and registers as a live v1 consumer', async () => {
      // exactly what the relay publishes to routing key card.issued.v1 when dual publishing is on
      await broker.publish({ exchange: '', routingKey: queue.name, body: mk(registry.toVersion('card.issued', 1, v2Payload(6, 3)), 1) });
      await broker.publish({ exchange: '', routingKey: queue.name, body: mk(registry.toVersion('card.issued', 1, v2Payload(2, 4)), 1) });
      await until(async () => (await legacyState(redis, queue, keys)).received === 8);
      const s = await legacyState(redis, queue, keys);
      expect(s).toMatchObject({ received: 8, batches: 2, errors: 0, distinctCandidateVersions: 8, duplicates: 0, boundVersions: { 'card.issued': [1] } });
      expect(s.lastItems.some((i: { centre: string; wireVersion: number }) => i.centre === 'Govt College' && i.wireVersion === 1)).toBe(true);

      // while it is alive the registry refuses to retire v1: it would break this consumer
      const live = (await listConsumers(redis)).filter((c) => c.queue === queue.name);
      expect(live.length).toBeGreaterThan(0);
      expect(blockersForRetiring(live, 'card.issued', 1).map((b) => b.queue)).toEqual([queue.name]);
    }, 60_000);

    it('anything it cannot parse (a v2-shaped message, an unknown field) is dead-lettered at once, never retried', async () => {
      const before = (await legacyState(redis, queue, keys)).errors;
      // published straight to the legacy queue (a producer that ignores the pinned binding)
      await broker.publish({ exchange: '', routingKey: queue.name, body: mk(v2Payload(1), 2) });
      const v1ok = registry.toVersion('card.issued', 1, v2Payload(1)) as { items: object[] };
      await broker.publish({ exchange: '', routingKey: queue.name, body: mk({ items: [{ ...v1ok.items[0], surprise: true }] }, 1) });
      await until(async () => (await broker.queueDepth(`${queue.name}.dlq`)).messages === 2);
      expect((await legacyState(redis, queue, keys)).errors).toBe(before + 2);
      const parked = await broker.peek(`${queue.name}.dlq`);
      expect(parked).toHaveLength(2);
      expect(String(parked[0]!.headers['x-error'])).toBeTruthy();
      await sleep(1500);
      expect((await broker.queueDepth(`${queue.name}.dlq`)).messages).toBe(2); // not retried, not lost
      expect((await broker.queueDepth(queue.name)).messages).toBe(0);
    }, 60_000);
  });
});
