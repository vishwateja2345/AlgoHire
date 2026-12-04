import { connect } from 'amqplib';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@ph/contracts';
import type { QueueDef } from '@ph/contracts';
import { Broker, ConsumerHost, OutboxRelay, RedisClock, createHttpApp, createLogger, createRedis, createTestDb, loadConfig, setRuntime, sleep } from '@ph/kernel';
import type { Redis, ServiceContext, TestDb } from '@ph/kernel';
import type { Envelope } from '@ph/contracts';
import { buildConsumers } from '../../services/notifications/handlers';
import { loadNotifyConfig } from '../../services/notifications/config';
import type { NotifyDeps, NotifyQueues } from '../../services/notifications/delivery';
import { RedisLaneLimiter } from '../../services/notifications/limiter';
import { reconcileAll } from '../../services/notifications/reconciler';
import { buildRoutes } from '../../services/notifications/routes';
import { HttpVendorClient } from '../../services/notifications/vendor';

const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';

export type TestQueues = NotifyQueues & { notificationsInputs: QueueDef; notificationsResults: QueueDef };

export interface StackOptions {
  smsUrl: string;
  waUrl: string;
  /** worker replicas: each has its own broker connection, consumers and limiter, all sharing ONE Redis bucket per lane */
  replicas?: number;
  smsCap?: number;
  waCap?: number;
  vendorTimeoutMs?: number;
  reconcileEveryMs?: number;
}

export interface Stack {
  db: TestDb;
  redis: Redis;
  queues: TestQueues;
  /** replica-0 dependencies (the webhook endpoint and the reconciler use these) */
  deps: NotifyDeps;
  replicaDeps: NotifyDeps[];
  webhookBase: string;
  /** deliver an event to this stack's private (unbound) event queue, as the broker would deliver it from the events exchange */
  publishEvent: (env: Envelope<unknown>) => Promise<void>;
  stopReplica: (i: number) => Promise<void>;
  stop: () => Promise<void>;
}

const log = createLogger('notifications-it', 'test', 'silent');

/**
 * The real service pipeline on test-unique queues: outbox relay -> RabbitMQ -> plan / sms / whatsapp consumers (several
 * replicas) -> the real vendor client against the simulators -> signed webhooks into the real webhook route -> reconciler.
 */
export async function startStack(o: StackOptions): Promise<Stack> {
  const db = await createTestDb('notifications');
  const redis = createRedis(REDIS);
  const clock = new RedisClock(redis);
  await clock.start();
  setRuntime({ service: 'notifications', clock, redis });
  const uniq = randomUUID().slice(0, 8);
  const mk = (q: QueueDef, name: string): QueueDef => ({ ...q, name: `test.notify.${name}.${uniq}` });
  const queues: TestQueues = {
    jobsNotifyPlan: mk(QUEUES.jobsNotifyPlan, 'plan'),
    jobsNotifySms: mk(QUEUES.jobsNotifySms, 'sms'),
    jobsNotifyWhatsapp: mk(QUEUES.jobsNotifyWhatsapp, 'wa'),
    // test event queues are NOT bound to the shared ph.events exchange: events are published straight into them, so a test can
    // never leak events into the real queues of other services (ledger, lookup, ...) nor receive theirs
    notificationsInputs: { ...mk(QUEUES.notificationsInputs, 'inputs'), bindings: [] },
    notificationsResults: { ...mk(QUEUES.notificationsResults, 'results'), bindings: [] },
  };
  const RESULT_EVENTS = new Set(['result.rows', 'result.published', 'result.revision_withdrawn']);
  const all = Object.values(queues);
  const kcfg = loadConfig('notifications', 0);

  const webhookApp = { server: undefined as Server | undefined, base: '' };
  const mkDeps = (): NotifyDeps => {
    const base = loadNotifyConfig({ publicBaseUrl: 'http://localhost:8080' });
    const cfg = {
      ...base,
      vendorUrl: { SMS: o.smsUrl, WHATSAPP: o.waUrl },
      capPerSec: { SMS: o.smsCap ?? 100, WHATSAPP: o.waCap ?? 500 },
      vendorTimeoutMs: o.vendorTimeoutMs ?? 1500,
      rowsGraceSec: 1,
    };
    const cb = (path: string) => (webhookApp.base ? `${webhookApp.base}${path}` : null);
    return {
      pool: db.pool,
      clock,
      cfg,
      vendors: {
        SMS: new HttpVendorClient('SMS', cfg.vendorUrl.SMS, cfg.vendorTimeoutMs, cb('/api/v1/webhooks/sms')),
        WHATSAPP: new HttpVendorClient('WHATSAPP', cfg.vendorUrl.WHATSAPP, cfg.vendorTimeoutMs, cb('/api/v1/webhooks/whatsapp')),
      },
      limiter: new RedisLaneLimiter(redis, `notifytest:${uniq}`),
      log,
      queues,
    };
  };

  // the webhook endpoint = the REAL route (signature check + applyReceipt), served over HTTP
  const deps0 = mkDeps();
  const ctx0 = { pool: db.pool, cfg: kcfg, clock, redis, log } as unknown as ServiceContext;
  const app = createHttpApp({ cfg: kcfg, routes: buildRoutes(ctx0, deps0), pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  webhookApp.server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  webhookApp.base = `http://127.0.0.1:${(webhookApp.server.address() as { port: number }).port}`;
  // vendor clients were built before the port was known: rebuild so callbackUrl points at the real webhook route
  const replicaDeps: NotifyDeps[] = [];
  const hosts: Array<{ broker: Broker; stopped: boolean }> = [];
  const n = o.replicas ?? 1;
  const ctxFor = (broker: Broker) => ({ broker, pool: db.pool, log, redis, clock, cfg: kcfg }) as unknown as ServiceContext;
  const eventQueues = new Set<QueueDef>([queues.notificationsInputs, queues.notificationsResults]);
  for (let i = 0; i < n; i++) {
    const deps = mkDeps();
    replicaDeps.push(deps);
    const broker = new Broker(AMQP, log, all);
    await broker.start();
    const host = new ConsumerHost(broker, db.pool, log, 'notifications', `test@${i}`, redis);
    // worker replicas: planner + vendor sends only (the event consumers live on the separate "api" host below, which never dies)
    for (const spec of buildConsumers(ctxFor(broker), deps, queues)) if (!eventQueues.has(spec.queue)) await host.register(spec);
    hosts.push({ broker, stopped: false });
  }
  const apiBroker = new Broker(AMQP, log, all);
  await apiBroker.start();
  const apiHost = new ConsumerHost(apiBroker, db.pool, log, 'notifications', 'test@api', redis);
  for (const spec of buildConsumers(ctxFor(apiBroker), deps0, queues)) if (eventQueues.has(spec.queue)) await apiHost.register(spec);

  const relayBroker = new Broker(AMQP, log, all);
  await relayBroker.start();
  const relay = new OutboxRelay(db.pool, db.url, relayBroker, log, redis, 200);
  relay.start();

  let reconciling = false;
  const timer = setInterval(() => {
    if (reconciling) return;
    reconciling = true;
    reconcileAll(deps0, { sweep: false })
      .catch(() => undefined)
      .finally(() => (reconciling = false));
  }, o.reconcileEveryMs ?? 300);

  return {
    db,
    redis,
    queues,
    deps: deps0,
    replicaDeps,
    webhookBase: webhookApp.base,
    publishEvent: async (env) => {
      const target = RESULT_EVENTS.has(env.type) ? queues.notificationsResults : queues.notificationsInputs;
      await relayBroker.publish({ exchange: '', routingKey: target.name, body: env, options: { messageId: env.id } });
    },
    stopReplica: async (i) => {
      const h = hosts[i]!;
      if (h.stopped) return;
      h.stopped = true;
      await h.broker.close();
    },
    stop: async () => {
      clearInterval(timer);
      await relay.stop();
      for (const h of hosts) if (!h.stopped) await h.broker.close().catch(() => undefined);
      await relayBroker.close().catch(() => undefined);
      await apiBroker.close().catch(() => undefined);
      webhookApp.server?.closeAllConnections();
      await new Promise((r) => webhookApp.server?.close(r));
      await clock.stop();
      redis.disconnect();
      await sleep(100);
      await db.drop().catch(() => undefined);
      // test queues (+ retry tiers and DLQs) are not left behind
      const conn = await connect(AMQP);
      const ch = await conn.createChannel();
      for (const q of all) {
        for (const name of [q.name, `${q.name}.dlq`, ...[1, 2, 3, 4, 5].map((t) => `${q.name}.retry.${t}`)]) await ch.deleteQueue(name).catch(() => undefined);
      }
      await conn.close().catch(() => undefined);
    },
  };
}
