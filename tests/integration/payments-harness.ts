import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { JOBS_EXCHANGE, registry } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { FakeClock, createHttpApp, createLogger, createRedis, createTestDb, hmacHex, loadConfig, setRuntime, signToken, sleep, withTx } from '@ph/kernel';
import type { ConsumerSpec, Pool, Redis, TestDb } from '@ph/kernel';
import { simRoutes } from '../../simulators/payment-gateway/routes';
import { GatewaySim } from '../../simulators/payment-gateway/sim';
import { defaultConfig } from '../../services/payments/config';
import type { PaymentsConfig } from '../../services/payments/config';
import { HttpGatewayClient } from '../../services/payments/gateway';
import { makeConsumers } from '../../services/payments/handlers';
import { makeRoutes } from '../../services/payments/routes';
import { sweepExam } from '../../services/payments/sweep';
import type { Deps } from '../../services/payments/types';

/**
 * A complete payments stack in one process: throw-away Postgres database with the real migrations, the real payment-gateway
 * simulator (Redis) behind a real HTTP port, the real payments routes behind another, and a deterministic job runner that feeds
 * the outbox's job rows to the real consumer handlers (RabbitMQ is exercised separately). Time is the exam clock (FakeClock).
 */
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
export const SECRET = 'harness-webhook-secret';
const log = createLogger('payments-harness', 'test', 'error');

export interface Stack {
  db: TestDb;
  pool: Pool;
  redis: Redis;
  clock: FakeClock;
  sim: GatewaySim;
  deps: Deps;
  examId: string;
  simUrl: string;
  paymentsUrl: string;
  consumers: ConsumerSpec[];
  api: (method: string, path: string, o?: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string }) => Promise<{ status: number; body: any; headers: Headers }>;
  token: (role: string, sub: string) => string;
  /** hand a domain event to the real consumer the way the kernel would (inbox dedupe inside the transaction) */
  deliver: (type: string, payload: unknown, o?: { id?: string }) => Promise<'ok' | 'duplicate'>;
  /** run every queued job (verify/refund) through the real handlers; returns how many ran */
  drainJobs: () => Promise<number>;
  /** let the simulator deliver due callbacks to the payments webhook; returns deliveries attempted */
  tick: () => Promise<number>;
  /** alternate jobs and callback delivery until nothing is left to do */
  settle: (rounds?: number) => Promise<void>;
  advance: (ms: number) => void;
  control: (patch: Record<string, unknown>) => Promise<void>;
  stats: () => Promise<any>;
  events: (type: string) => Promise<any[]>;
  jobCount: () => Promise<number>;
  sweep: (force?: boolean) => ReturnType<typeof sweepExam>;
  /** the candidate pays at the bank (simulator /pay) */
  bank: (orderId: string, outcome?: 'success' | 'fail') => Promise<{ status: number; body: any }>;
  seedExam: (o?: { fee?: number; objectionFee?: number }) => Promise<void>;
  submitApplication: (candidateId: string, waiver?: { category: string; certificateNo?: string } | null) => Promise<void>;
  submitObjectionBatch: (candidateId: string, batchId: string, questions: number[]) => Promise<void>;
  stop: () => Promise<void>;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, () => resolve((server.address() as AddressInfo).port)));
}

export async function startStack(o: { examId?: string; cfg?: Partial<PaymentsConfig>; failpoint?: (name: string) => void } = {}): Promise<Stack> {
  const examId = o.examId ?? `exam-${randomUUID().slice(0, 8)}`;
  const db = await createTestDb('payments');
  const redis = createRedis(REDIS_URL);
  const clock = new FakeClock();
  setRuntime({ service: 'payments', instance: 'harness', clock, redis });

  const prefix = `pgwtest:${randomUUID().slice(0, 8)}`;
  const sim = new GatewaySim({ redis, clock, webhookSecret: SECRET, publicUrl: 'http://bank.test', prefix });
  const kcfg = loadConfig('payments', 0);
  const noop = async () => ({});
  const simServer = http.createServer(createHttpApp({ cfg: kcfg, routes: simRoutes(sim), pool: null, ready: noop, mountInfra: () => undefined, serveApi: true }));
  const simPort = await listen(simServer);
  const simUrl = `http://localhost:${simPort}`;

  // placeholders until the payments server knows its port (the gateway needs notifyUrl)
  const cfg = defaultConfig({ gatewayTimeoutMs: 600, obligationWaitMs: 700, ...o.cfg });
  const deps: Deps = { pool: db.pool, clock, gateway: new HttpGatewayClient(simUrl, cfg.gatewayTimeoutMs), cfg, failpoint: o.failpoint };
  const app = createHttpApp({ cfg: kcfg, routes: makeRoutes(() => deps, () => SECRET), pool: db.pool, ready: noop, mountInfra: () => undefined, serveApi: true });
  const payServer = http.createServer(app);
  const payPort = await listen(payServer);
  const paymentsUrl = `http://localhost:${payPort}`;
  cfg.notifyUrl = `${paymentsUrl}/api/v1/webhooks/payment-gateway`;

  const consumers = makeConsumers(deps);

  const api: Stack['api'] = async (method, path, a = {}) => {
    const headers: Record<string, string> = { ...(a.headers ?? {}) };
    if (a.token) headers.authorization = `Bearer ${a.token}`;
    let body: string | undefined;
    if (a.raw !== undefined) body = a.raw;
    else if (a.body !== undefined) {
      body = JSON.stringify(a.body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(paymentsUrl + path, { method, headers, body });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* keep text */
    }
    return { status: res.status, body: parsed, headers: res.headers };
  };

  const deliver: Stack['deliver'] = async (type, payload, a = {}) => {
    const spec = consumers.find((c) => c.queue.name === 'q.payments.inputs')!;
    const def = registry.get(type);
    const env: Envelope = { id: a.id ?? randomUUID(), type, version: def.current, examId, occurredAt: clock.iso(examId), producer: 'test', traceId: 'trace-test', payload: registry.toCurrent(type, def.current, payload) };
    return withTx(db.pool, async (tx) => {
      const ins = await tx.query(`insert into inbox (consumer, message_id) values ($1,$2) on conflict do nothing`, [spec.name ?? spec.queue.name, env.id]);
      if (ins.rowCount === 0) return 'duplicate' as const;
      await spec.handler(env, { db: tx, pool: db.pool, log, attempt: 0, wireVersion: def.current });
      return 'ok' as const;
    });
  };

  const drainJobs: Stack['drainJobs'] = async () => {
    let ran = 0;
    for (;;) {
      const { rows } = await db.pool.query<{ body: Envelope; routing_key: string }>(
        `update outbox set published_at = now() where seq in (select seq from outbox where published_at is null and exchange = $1 order by seq limit 25 for update skip locked) returning body, routing_key`,
        [JOBS_EXCHANGE],
      );
      if (rows.length === 0) return ran;
      // concurrent execution, like several workers consuming the queue
      await Promise.all(
        rows.map(async (r) => {
          const spec = consumers.find((c) => c.queue.name === r.routing_key);
          if (!spec) throw new Error(`no consumer for ${r.routing_key}`);
          await spec.handler(r.body, { db: db.pool as never, pool: db.pool, log, attempt: 0, wireVersion: 1 });
        }),
      );
      ran += rows.length;
    }
  };

  const tick: Stack['tick'] = async () => {
    const r = await sim.tick();
    return r.delivered + r.failed;
  };

  const settle: Stack['settle'] = async (rounds = 25) => {
    let quiet = 0;
    for (let i = 0; i < rounds && quiet < 2; i++) {
      const jobs = await drainJobs();
      const cbs = await tick();
      quiet = jobs === 0 && cbs === 0 ? quiet + 1 : 0;
      if (quiet === 0) await sleep(5);
    }
  };

  const events: Stack['events'] = async (type) => (await db.pool.query(`select body->'payload' as p, body->>'examId' as "examId" from outbox where body->>'type' = $1 and body->>'examId' = $2 order by seq`, [type, examId])).rows.map((r) => r.p);

  const exam = (fee: number, objectionFee: number) => ({
    name: 'State Recruitment Exam',
    shortName: 'SRE',
    year: 2026,
    shifts: [{ id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' }],
    applicationOpensAt: '2026-10-01T00:00:00Z',
    applicationClosesAt: '2026-11-01T00:00:00Z',
    feePaise: fee,
    objectionFeePaise: objectionFee,
    questionsPerShift: 150,
    options: ['A', 'B', 'C', 'D'],
    marking: { correct: 100, wrong: -25, blank: 0 },
  });

  return {
    db,
    pool: db.pool,
    redis,
    clock,
    sim,
    deps,
    examId,
    simUrl,
    paymentsUrl,
    consumers,
    api,
    token: (role, sub) => signToken({ sub, role: role as never }, kcfg.jwtSecret),
    deliver,
    drainJobs,
    tick,
    settle,
    advance: (ms) => clock.advance(ms, examId),
    control: async (patch) => void (await sim.setControl(patch as never)),
    stats: () => sim.stats(),
    events,
    jobCount: async () => (await db.pool.query(`select count(*)::int as n from outbox where published_at is null and exchange = $1`, [JOBS_EXCHANGE])).rows[0].n,
    sweep: (force = false) => sweepExam(deps, examId, { force }),
    bank: async (orderId, outcome = 'success') => {
      const res = await fetch(`${simUrl}/v1/orders/${orderId}/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome }) });
      return { status: res.status, body: await res.json() };
    },
    seedExam: async (a = {}) => void (await deliver('exam.created', exam(a.fee ?? 50_000, a.objectionFee ?? 10_000))),
    submitApplication: async (candidateId, waiver = null) =>
      void (await deliver('application.submitted', { candidateId, rollNo: `SG26${candidateId.replace(/\D/g, '').padStart(6, '0').slice(-6)}`, name: `Candidate ${candidateId}`, submittedAt: clock.iso(examId), waiverClaim: waiver ? { category: waiver.category, certificateNo: waiver.certificateNo ?? 'CERT-1' } : null })),
    submitObjectionBatch: async (candidateId, batchId, questions) =>
      void (await deliver('objection.batch_submitted', { batchId, candidateId, rollNo: 'SG26000001', shift: 1, questions, amountPaise: questions.length * 10_000 })),
    stop: async () => {
      await sim.reset();
      await new Promise((r) => simServer.close(r));
      await new Promise((r) => payServer.close(r));
      redis.disconnect();
      await db.drop();
    },
  };
}

/** A signed gateway callback, exactly as the gateway sends it. */
export function signedCallback(body: Record<string, unknown>, secret = SECRET): { raw: string; headers: Record<string, string> } {
  const raw = JSON.stringify(body);
  return { raw, headers: { 'content-type': 'application/json', 'x-gateway-signature': `sha256=${hmacHex(secret, raw)}` } };
}

export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
