import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Envelope, QueueDef } from '@ph/contracts';
import { FakeClock, createHttpApp, createLogger, createRedis, createTestDb, loadConfig, setRuntime, signToken, sleep, withTx } from '@ph/kernel';
import type { Redis, TestDb } from '@ph/kernel';
import type { Role } from '@ph/contracts';
import { applyForQueue } from '../../services/lookup/projections';
import type { ProjectionDeps } from '../../services/lookup/projections/common';
import { routes, serviceFor } from '../../services/lookup/routes';
import type { LookupService } from '../../services/lookup/service';
import { SECRET } from '../unit/lookup-fixtures';

const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';

export interface Harness {
  db: TestDb;
  redis: Redis;
  clock: FakeClock;
  svc: LookupService;
  deps: ProjectionDeps;
  base: string;
  serviceToken: string;
  /** a fresh exam id: tests share one database but never see each other's rows, cache keys or clock offsets */
  exam(): string;
  /** behaves like the kernel's ConsumerHost: inbox de-duplication + handler in ONE transaction. false = redelivered duplicate */
  deliver(queue: QueueDef, env: Envelope): Promise<boolean>;
  call(method: 'GET' | 'POST', path: string, o?: { body?: unknown; role?: Role; sub?: string; centreId?: string; service?: boolean; ip?: string }): Promise<{ status: number; body: any; headers: Headers; text: string }>;
  close(): Promise<void>;
}

export async function startHarness(opts: { redis?: boolean; env?: Record<string, string> } = {}): Promise<Harness> {
  const db = await createTestDb('lookup');
  const redis = createRedis(REDIS, 'lookup-test');
  redis.on('error', () => undefined);
  // each test file has its own database (own revision sequence) but all share this Redis: drop verify entries left by other files
  for (const k of await redis.keys('verify:*')) await redis.del(k);
  const clock = new FakeClock();
  setRuntime({ service: 'lookup', instance: 'lookup-test', clock, redis });
  const log = createLogger('lookup-test', 'test', 'error');
  const cfg = { ...loadConfig('lookup', 0, { database: false }), qrSecret: SECRET };
  const ctx = { cfg, log, pool: db.pool, redis: opts.redis === false ? (null as unknown as Redis) : redis, clock };
  // the service reads its tunables when it is constructed: no gate TTL by default (tests change revisions and read them at once)
  const env = { LOOKUP_GATE_TTL_MS: '0', LOOKUP_RATE_IP_PER_MIN: '100000', ...(opts.env ?? {}) };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const svc = serviceFor(ctx);
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  const app = createHttpApp({ cfg, routes: routes(ctx), pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deps: ProjectionDeps = { qrSecret: SECRET, redis, log };
  const h: Harness = {
    db,
    redis,
    clock,
    svc,
    deps,
    base,
    serviceToken: cfg.serviceToken,
    exam: () => `ex-${randomBytes(4).toString('hex')}`,
    async deliver(queue, env) {
      let applied = true;
      await withTx(db.pool, async (tx) => {
        const ins = await tx.query(`insert into inbox (consumer, message_id) values ($1, $2) on conflict do nothing`, [queue.name, env.id]);
        if (ins.rowCount === 0) {
          applied = false;
          return;
        }
        await applyForQueue(queue.name, tx, deps, env, { live: true });
      });
      return applied;
    },
    async call(method, path, o = {}) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (o.service) headers['x-service-token'] = cfg.serviceToken;
      else if (o.role) headers.authorization = `Bearer ${signToken({ sub: o.sub ?? 'someone', role: o.role, ...(o.centreId ? { centreId: o.centreId } : {}) }, cfg.jwtSecret)}`;
      if (o.ip) headers['x-forwarded-for'] = o.ip;
      const res = await fetch(base + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
      const text = await res.text();
      let body: any = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        /* not JSON */
      }
      return { status: res.status, body, headers: res.headers, text };
    },
    async close() {
      server.close();
      redis.disconnect();
      await db.drop();
    },
  };
  return h;
}

export async function until(cond: () => boolean | Promise<boolean>, ms = 15_000, step = 50): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
}
