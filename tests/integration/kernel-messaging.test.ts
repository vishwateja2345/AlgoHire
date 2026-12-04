import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EVENTS_EXCHANGE, JOBS_EXCHANGE, registry } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import {
  Broker,
  ConsumerHost,
  OutboxRelay,
  PermanentError,
  SystemClock,
  createLogger,
  createRedis,
  createTestDb,
  emit,
  enqueue,
  setDualPublish,
  setRuntime,
  sleep,
  withTx,
} from '@ph/kernel';
import type { Redis, TestDb } from '@ph/kernel';

const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const log = createLogger('kernel-test', 'test', 'warn');

/** Queues with test-only names so we never touch (or steal messages from) real service queues. */
const uniq = () => randomUUID().slice(0, 8);
const jobQueue = (name: string, extra: Partial<QueueDef> = {}): QueueDef => ({ name: `test.jobs.${name}.${uniq()}`, owner: 'test', kind: 'jobs', prefetch: 5, description: 'test', ...extra });
const eventQueue = (name: string, bindings: QueueDef['bindings']): QueueDef => ({ name: `test.events.${name}.${uniq()}`, owner: 'test', kind: 'events', bindings, prefetch: 5, description: 'test' });

async function until(cond: () => boolean | Promise<boolean>, ms = 15_000, step = 50): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
}

describe('kernel messaging guarantees', () => {
  let db: TestDb;
  let redis: Redis;

  beforeAll(async () => {
    db = await createTestDb('ledger'); // any service schema contains the kernel tables
    redis = createRedis(REDIS);
    setRuntime({ service: 'kernel-test', clock: new SystemClock(), redis });
  });
  afterAll(async () => {
    redis.disconnect();
    await db.drop();
  });

  const startRelay = (broker: Broker) => {
    const relay = new OutboxRelay(db.pool, db.url, broker, log, redis, 100);
    relay.start();
    return relay;
  };

  it('outbox: an event commits with the state change or not at all', async () => {
    const examId = `x-${uniq()}`;
    await db.pool.query('create table if not exists t_state (id text primary key)');
    await expect(
      withTx(db.pool, async (tx) => {
        await tx.query(`insert into t_state values ('rolled-back')`);
        await emit(tx, { type: 'campaign.completed', examId, payload: { campaignId: 'c', kind: 'k', targets: 1, byChannel: {}, fallbacks: 0, durationMs: 1 } });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const n = await db.pool.query(`select count(*)::int as n from outbox where body->>'examId' = $1`, [examId]);
    expect(n.rows[0].n).toBe(0);
    const s = await db.pool.query(`select count(*)::int as n from t_state where id = 'rolled-back'`);
    expect(s.rows[0].n).toBe(0);

    await withTx(db.pool, async (tx) => {
      await tx.query(`insert into t_state values ('committed')`);
      await emit(tx, { type: 'campaign.completed', examId, payload: { campaignId: 'c', kind: 'k', targets: 1, byChannel: {}, fallbacks: 0, durationMs: 1 } });
    });
    const m = await db.pool.query(`select count(*)::int as n from outbox where body->>'examId' = $1 and published_at is null`, [examId]);
    expect(m.rows[0].n).toBe(1);
  });

  it('relay publishes outbox rows; consumer applies each message exactly once even if delivered twice', async () => {
    const q = jobQueue('dedupe');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'test', 'test@1');
    const seen: string[] = [];
    await host.register({ queue: q, handler: async (env) => void seen.push(env.id) });
    const relay = startRelay(broker);

    const id = randomUUID();
    await enqueue(db.pool, { queue: q, examId: 'x', payload: { n: 1 }, id });
    await until(() => seen.length === 1);
    // same logical message arrives again (relay crash after publish / broker redelivery)
    const env = (await db.pool.query(`select body from outbox where id = $1`, [id])).rows[0].body as Envelope;
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: env });
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: env });
    await sleep(600);
    expect(seen).toEqual([id]);
    const pub = await db.pool.query(`select published_at from outbox where id = $1`, [id]);
    expect(pub.rows[0].published_at).not.toBeNull();
    await relay.stop();
    await broker.close();
  });

  it('a failing handler is retried with back-off until it succeeds', async () => {
    const q = jobQueue('retry');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'test', 'test@2');
    const attempts: number[] = [];
    await host.register({
      queue: q,
      inbox: false,
      handler: async (_env, ctx) => {
        attempts.push(ctx.attempt);
        if (ctx.attempt < 2) throw new Error('downstream is down');
      },
    });
    const env: Envelope = { id: randomUUID(), type: q.name, version: 1, examId: 'x', occurredAt: new Date().toISOString(), producer: 't', traceId: 'tr', payload: {} };
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: env });
    await until(() => attempts.length >= 3, 20_000);
    expect(attempts.slice(0, 3)).toEqual([0, 1, 2]);
    await broker.close();
  });

  it('a permanent error goes straight to the dead-letter queue and is not retried', async () => {
    const q = jobQueue('dlq');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'test', 'test@3');
    let calls = 0;
    await host.register({
      queue: q,
      inbox: false,
      handler: async () => {
        calls++;
        throw new PermanentError('corrupt image');
      },
    });
    const env: Envelope = { id: randomUUID(), type: q.name, version: 1, examId: 'x', occurredAt: new Date().toISOString(), producer: 't', traceId: 'tr', payload: {} };
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: env });
    await until(async () => (await broker.queueDepth(`${q.name}.dlq`)).messages === 1);
    await sleep(1500);
    expect(calls).toBe(1);
    const parked = await broker.peek(`${q.name}.dlq`);
    expect(parked[0]!.headers['x-error']).toContain('corrupt image');
    await broker.close();
  });

  it('urgent work overtakes a queued bulk backlog (priority queue)', async () => {
    const q = jobQueue('prio', { priority: true, prefetch: 1 });
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const order: string[] = [];
    const host = new ConsumerHost(broker, db.pool, log, 'test', 'test@4');
    // fill the backlog while no consumer is attached, then start consuming
    const mk = (tag: string): Envelope => ({ id: randomUUID(), type: q.name, version: 1, examId: 'x', occurredAt: new Date().toISOString(), producer: 't', traceId: 'tr', payload: { tag } });
    await broker.publishMany(Array.from({ length: 40 }, (_, i) => ({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: mk(`bulk-${i}`), options: { priority: 1 } })));
    await broker.publish({ exchange: JOBS_EXCHANGE, routingKey: q.name, body: mk('urgent'), options: { priority: 9 } });
    await host.register({
      queue: q,
      inbox: false,
      handler: async (env) => {
        order.push((env.payload as { tag: string }).tag);
        await sleep(10);
      },
    });
    await until(() => order.length === 41);
    expect(order.indexOf('urgent')).toBeLessThanOrEqual(1);
    await broker.close();
  });

  it('dual publishing: an old consumer on v1 and a new consumer on v2 both work from one emitted event', async () => {
    const oldQ = eventQueue('old', [{ type: 'card.issued', versions: [1] }]);
    const newQ = eventQueue('new', ['card.issued']);
    const broker = new Broker(AMQP, log, [oldQ, newQ]);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'test', 'test@5');
    const examId = `x-${uniq()}`;
    const oldSeen: Array<{ wire: number; centre: unknown }> = [];
    const newSeen: Array<{ wire: number; centre: unknown }> = [];
    await host.register({ queue: oldQ, inbox: false, handler: async (env, ctx) => void (env.examId === examId && oldSeen.push({ wire: ctx.wireVersion, centre: (env.payload as any).items[0].centre })) });
    await host.register({ queue: newQ, inbox: false, handler: async (env, ctx) => void (env.examId === examId && newSeen.push({ wire: ctx.wireVersion, centre: (env.payload as any).items[0].centre })) });
    await setDualPublish(redis, 'card.issued', [1]);
    await sleep(1200); // relay reads the switch with a 1s cache
    const relay = startRelay(broker);
    await emit(db.pool, {
      type: 'card.issued',
      examId,
      payload: {
        items: [
          {
            candidateId: 'c1', rollNo: 'SG26000001', version: 1, token: 't', objectKey: 'k', runId: null,
            centre: { id: 'c-1', name: 'Govt College', district: 'Tirupati', address: 'Main Rd' },
            shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
            seatNo: 5, accommodations: { groundFloor: false, scribe: false }, photoVersion: 1, urgent: false, issuedAt: new Date().toISOString(),
          },
        ],
      },
    });
    await until(() => oldSeen.length === 1 && newSeen.length >= 1);
    expect(oldSeen[0]!.wire).toBe(1);
    expect(oldSeen[0]!.centre).toMatchObject({ name: 'Govt College' }); // v1 string upcast to the structured shape
    expect(newSeen[0]!.wire).toBe(2);
    expect(newSeen[0]!.centre).toMatchObject({ name: 'Govt College', district: 'Tirupati' });
    await setDualPublish(redis, 'card.issued', []);
    await relay.stop();
    await broker.close();
  });

  it('registry: v1 history upcasts to current and downcast round-trips the fields v1 knows', () => {
    const v2 = {
      items: [{ candidateId: 'a', rollNo: 'r', version: 3, token: 't', objectKey: 'k', runId: 'run', centre: { id: 'c', name: 'N', district: 'D', address: 'A' }, shift: { id: 1, label: 'Shift 1', date: 'd', startTime: 's', endTime: 'e' }, seatNo: 9, accommodations: { groundFloor: true, scribe: false }, photoVersion: 2, urgent: true, issuedAt: 'now' }],
    };
    const v1 = registry.toVersion('card.issued', 1, v2) as { items: Array<{ centre: string; shift: number }> };
    expect(v1.items[0]).toMatchObject({ centre: 'N', shift: 1, seatNo: 9 });
    const back = registry.toCurrent('card.issued', 1, v1);
    expect(back.items[0].centre.name).toBe('N');
    expect(back.items[0].shift.id).toBe(1);
  });

  it('only one relay per database publishes; when it stops another takes over without losing rows', async () => {
    const q = jobQueue('leader');
    const broker = new Broker(AMQP, log, [q]);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'test', 'test@6');
    const got = new Set<string>();
    await host.register({ queue: q, handler: async (env) => void got.add(env.id) });
    const a = startRelay(broker);
    const b = startRelay(broker);
    await until(() => a.isLeader() || b.isLeader());
    expect([a.isLeader(), b.isLeader()].filter(Boolean)).toHaveLength(1);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await enqueue(db.pool, { queue: q, examId: 'x', payload: { i } }));
    const leader = a.isLeader() ? a : b;
    const standby = leader === a ? b : a;
    await leader.stop();
    await until(() => standby.isLeader(), 20_000);
    for (let i = 0; i < 20; i++) ids.push(await enqueue(db.pool, { queue: q, examId: 'x', payload: { i } }));
    await until(() => ids.every((i) => got.has(i)), 20_000);
    await standby.stop();
    await broker.close();
  });
});
