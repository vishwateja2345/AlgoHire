import type { Express } from 'express';
import express from 'express';
import type { Server } from 'node:http';
import { HEADERS } from '@ph/contracts';
import { RedisClock } from './clock';
import type { Clock } from './clock';
import { chaos } from './chaos';
import { loadConfig, productionConfigProblems } from './config';
import type { KernelConfig } from './config';
import { createPool, runMigrations, waitForPg } from './db';
import type { Pool } from './db';
import { drainServer } from './drain';
import { createHttpApp } from './http';
import type { RouteDef } from './http';
import { safeEqual } from './ids';
import { createLogger } from './log';
import type { Logger } from './log';
import { Broker } from './messaging/broker';
import { ConsumerHost } from './messaging/consumer';
import type { ConsumerSpec } from './messaging/consumer';
import { OutboxRelay } from './messaging/outbox';
import { createRedis } from './redis';
import type { Redis } from './redis';
import { setRuntime } from './runtime';
import { ObjectStore } from './s3';

export interface ServiceContext {
  cfg: KernelConfig;
  log: Logger;
  pool: Pool;
  redis: Redis;
  broker: Broker;
  clock: Clock;
  store: ObjectStore;
  consumers: ConsumerHost;
  relay: OutboxRelay | null;
  isApi: boolean;
  isWorker: boolean;
}

export interface ServiceDef {
  name: string;
  port: number;
  /** false for stateless processes (gateway, simulators that only need HTTP + Redis) */
  database?: boolean;
  /** false when the service never publishes/consumes (simulators) */
  messaging?: boolean;
  /** API routes, or a factory that receives the booted context (pool, redis, clock, store...) */
  routes?: RouteDef[] | ((ctx: ServiceContext) => RouteDef[]);
  consumers?: ConsumerSpec[] | ((ctx: ServiceContext) => ConsumerSpec[]);
  /** buckets that must exist in object storage */
  buckets?: string[];
  /** mount extra non-API express things (static files, proxies) before the 404 handler */
  beforeRoutes?: (app: Express, ctx: ServiceContext) => void;
  start?: (ctx: ServiceContext) => Promise<void> | void;
  stop?: (ctx: ServiceContext) => Promise<void> | void;
  ready?: (ctx: ServiceContext) => Promise<Record<string, unknown>>;
}

/**
 * One entry point for every service: `ROLE=api` serves HTTP and the light consumers, `ROLE=worker`
 * runs the heavy queue consumers, `ROLE=all` (default; dev and tests) does both. Every role relays
 * the outbox (one leader per database), serves /healthz and /_chaos, and shuts down gracefully.
 */
export async function runService(def: ServiceDef): Promise<ServiceContext> {
  // documentation tooling (scripts/gen-openapi.ts) loads main.ts only to read the declared routes
  if (process.env.PH_DUMP_SERVICE_DEF) {
    (globalThis as { __phServiceDefs?: ServiceDef[] }).__phServiceDefs = [...((globalThis as { __phServiceDefs?: ServiceDef[] }).__phServiceDefs ?? []), def];
    return undefined as unknown as ServiceContext;
  }
  const cfg = loadConfig(def.name, def.port, { database: def.database !== false });
  const log = createLogger(def.name, cfg.instance, cfg.logLevel);
  const unsafe = productionConfigProblems(cfg);
  if (unsafe.length > 0) {
    log.fatal({ problems: unsafe }, `${def.name} will not start outside demo mode with development credentials. Set real secrets (openssl rand -hex 32), or DEMO_MODE=true for a demonstration.`);
    process.exit(1);
  }
  const useDb = def.database !== false && cfg.databaseUrl !== null;
  const useMq = def.messaging !== false;
  const isApi = cfg.role === 'api' || cfg.role === 'all';
  const isWorker = cfg.role === 'worker' || cfg.role === 'all';

  const redis = createRedis(cfg.redisUrl, cfg.instance);
  redis.on('error', () => undefined);
  const clock = new RedisClock(redis);
  await clock.start();
  setRuntime({ service: def.name, instance: cfg.instance, clock, redis });

  const pool = useDb ? createPool(cfg.databaseUrl!, Number(process.env.PG_POOL_MAX ?? 12)) : (null as unknown as Pool);
  if (useDb) {
    await waitForPg(pool, log);
    await runMigrations(pool, def.name, log);
  }

  const broker = new Broker(cfg.amqpUrl, log);
  if (useMq) await broker.start();

  const store = new ObjectStore(cfg.s3);
  if (def.buckets?.length) for (const b of def.buckets) await store.ensureBucket(b);

  const relay = useDb && useMq ? new OutboxRelay(pool, cfg.databaseUrl!, broker, log, redis, Number(process.env.OUTBOX_BATCH ?? 200)) : null;
  const consumers = new ConsumerHost(broker, useDb ? pool : null, log, def.name, cfg.instance, redis);

  const ctx: ServiceContext = { cfg, log, pool, redis, broker, clock, store, consumers, relay, isApi, isWorker };

  const specs = typeof def.consumers === 'function' ? def.consumers(ctx) : (def.consumers ?? []);
  for (const spec of specs) {
    const where = spec.runOn ?? 'any';
    if (where === 'any' || (where === 'api' && isApi) || (where === 'worker' && isWorker)) await consumers.register(spec);
  }
  relay?.start();

  let stopping = false;
  const app = createHttpApp({
    cfg,
    routes: typeof def.routes === 'function' ? def.routes(ctx) : (def.routes ?? []),
    pool: useDb ? pool : null,
    serveApi: isApi,
    ready: async () => {
      const out: Record<string, unknown> = {};
      if (useDb) await pool.query('select 1');
      await redis.ping();
      if (useMq) out.broker = broker.isConnected();
      if (useMq && !broker.isConnected()) throw new Error('broker disconnected');
      if (relay) out.relayLeader = relay.isLeader();
      return { ...out, ...(def.ready ? await def.ready(ctx) : {}) };
    },
    mountInfra: (a) => mountChaos(a, ctx),
    extend: (a) => {
      // once a stop was requested nothing new is started: callers are told to retry (the next instance or the restarted one answers)
      a.use((_req, res, next) => {
        if (!stopping) return next();
        res.setHeader('connection', 'close');
        res.setHeader('retry-after', '2');
        res.status(503).json({ error: { code: 'BUSY', message: 'this instance is restarting, retry in a moment', retryable: true }, traceId: res.getHeader(HEADERS.traceId) });
      });
      def.beforeRoutes?.(a, ctx);
    },
  });

  let server: Server | undefined;
  await new Promise<void>((resolve, reject) => {
    // Express 5 hands listen errors (EADDRINUSE...) to this callback; swallowing them leaves a process that logs "listening" but is deaf.
    server = app.listen(cfg.port, '0.0.0.0', (err?: Error) => (err ? reject(err) : resolve()));
    server.once('error', reject);
  });
  server!.keepAliveTimeout = 65_000;
  server!.headersTimeout = 66_000;
  log.info({ port: cfg.port, role: cfg.role }, `${def.name} listening`);

  await def.start?.(ctx);

  const shutdown = async (sig: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info({ sig }, 'shutting down');
    if (server) await drainServer(server, 5_000);
    await broker.pauseConsuming().catch(() => undefined);
    await consumers.drain(10_000);
    await def.stop?.(ctx);
    await relay?.stop();
    await clock.stop();
    await broker.close().catch(() => undefined);
    if (useDb) await pool.end().catch(() => undefined);
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => log.error({ err: String(e) }, 'unhandled rejection'));
  return ctx;
}

function mountChaos(app: Express, ctx: ServiceContext): void {
  if (!ctx.cfg.chaosEnabled) return;
  const guard: express.RequestHandler = (req, res, next) => {
    const t = req.header(HEADERS.serviceToken);
    if (!t || !safeEqual(t, ctx.cfg.serviceToken)) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'service token required' } });
      return;
    }
    next();
  };
  const json = express.json();
  app.get('/_chaos/state', guard, (_req, res) => res.json({ service: ctx.cfg.service, instance: ctx.cfg.instance, role: ctx.cfg.role, relayLeader: ctx.relay?.isLeader() ?? false, ...chaos.snapshot() }));
  // SIGKILL this process after N handled messages (kill -9 mid-run)
  app.post('/_chaos/crash-after', guard, json, (req, res) => {
    chaos.arm(Number(req.body?.messages ?? 1), req.body?.where === 'before-handler' ? 'before-handler' : 'after-handler');
    res.json(chaos.snapshot());
  });
  app.post('/_chaos/disarm', guard, (_req, res) => {
    chaos.disarm();
    res.json(chaos.snapshot());
  });
  app.post('/_chaos/crash-now', guard, (_req, res) => {
    res.json({ dying: true });
    setTimeout(() => chaos.die(), 50);
  });
  // behave like a stopped service: HTTP 503, consumers detached, relay idle
  app.post('/_chaos/pause', guard, async (_req, res) => {
    chaos.paused = true;
    await ctx.broker.pauseConsuming().catch(() => undefined);
    res.json(chaos.snapshot());
  });
  app.post('/_chaos/resume', guard, async (_req, res) => {
    chaos.paused = false;
    await ctx.broker.resumeConsuming().catch(() => undefined);
    res.json(chaos.snapshot());
  });
}
