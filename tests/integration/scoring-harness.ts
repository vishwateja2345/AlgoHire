import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JOBS_EXCHANGE, QUEUES, registry } from '@ph/contracts';
import type { Envelope, Principal } from '@ph/contracts';
import { FakeClock, Rng, createHttpApp, createLogger, createTestDb, loadConfig, setRuntime, signToken, withTx } from '@ph/kernel';
import type { ConsumerSpec, Pool, RouteDef, ServiceContext, TestDb } from '@ph/kernel';
import { consumers } from '../../services/scoring/handlers';
import { buildRoutes } from '../../services/scoring/routes';
import type { Peers } from '../../services/scoring/peers';
import type { Deps } from '../../services/scoring/db';

const log = createLogger('scoring-test', 'test', 'silent');
export const EXAM = 'exam-score-1';

export interface JobRow {
  seq: number;
  id: string;
  queue: string;
  env: Envelope;
}

export interface Http {
  url: string;
  call: (method: string, path: string, who: Principal | null, body?: unknown) => Promise<{ status: number; body: any }>;
  close: () => void;
}

export interface ScoringHarness {
  db: TestDb;
  pool: Pool;
  clock: FakeClock;
  deps: Deps;
  ctx: ServiceContext;
  /** deliver an event to the consumer bound to it (inbox semantics like the kernel: same id twice = no-op) */
  deliver: (type: string, examId: string, payload: unknown, o?: { id?: string; occurredAt?: string }) => Promise<void>;
  pendingJobs: (queue?: string) => Promise<JobRow[]>;
  /** deliver one job row to its consumer; does NOT mark it consumed (so a test can deliver it twice) */
  deliverJob: (job: JobRow) => Promise<void>;
  markConsumed: (job: JobRow) => Promise<void>;
  /** process every pending job (and the jobs they enqueue) until the queues are empty */
  pump: (o?: { only?: string; maxJobs?: number }) => Promise<{ rescore: number; normalise: number }>;
  events: (type: string, examId?: string) => Promise<Array<Record<string, any>>>;
  startHttp: (peers?: Partial<Peers>) => Promise<Http>;
  stop: () => Promise<void>;
}

const okPeers: Peers = {
  scanningCoverage: async () => ({ complete: true }),
  keysLatest: async () => ({ latestVersion: null, finalVersion: null, latestIsFinal: false }),
};

export async function setupScoring(): Promise<ScoringHarness> {
  const db = await createTestDb('scoring');
  const clock = new FakeClock();
  setRuntime({ service: 'scoring', clock });
  const ctx = { pool: db.pool, clock, log, cfg: { serviceToken: 'x' } } as unknown as ServiceContext;
  const deps: Deps = { clock };
  const specs = consumers(ctx);
  const byQueue = new Map<string, ConsumerSpec>(specs.map((s) => [s.queue.name, s]));
  const servers: Server[] = [];

  const run = async (spec: ConsumerSpec, env: Envelope): Promise<void> => {
    const hc = { pool: db.pool, log, attempt: 0, wireVersion: 1 };
    if (spec.inbox === false) {
      await spec.handler(env, { ...hc, db: db.pool as never });
      return;
    }
    await withTx(db.pool, async (tx) => {
      const ins = await tx.query(`insert into inbox (consumer, message_id) values ($1, $2) on conflict do nothing`, [spec.name ?? spec.queue.name, env.id]);
      if (ins.rowCount === 0) return;
      await spec.handler(env, { ...hc, db: tx });
    });
  };

  const queueOf = (type: string): string => {
    if (type.startsWith('sheet.')) return QUEUES.scoringSheets.name;
    if (type.startsWith('result.')) return QUEUES.scoringResults.name;
    return QUEUES.scoringKeys.name;
  };

  const deliver: ScoringHarness['deliver'] = async (type, examId, payload, o = {}) => {
    const env: Envelope = {
      id: o.id ?? randomUUID(),
      type,
      version: 1,
      examId,
      occurredAt: o.occurredAt ?? clock.iso(examId),
      producer: 'test',
      traceId: 'trace-test',
      payload: registry.toCurrent(type, 1, payload),
    };
    await run(byQueue.get(queueOf(type))!, env);
  };

  const pendingJobs: ScoringHarness['pendingJobs'] = async (queue) => {
    const { rows } = await db.pool.query(`select seq, id, routing_key, body from outbox where exchange = $1 and published_at is null and ($2::text is null or routing_key = $2) order by seq`, [JOBS_EXCHANGE, queue ?? null]);
    return rows.map((r) => ({ seq: r.seq, id: r.id, queue: r.routing_key, env: r.body as Envelope }));
  };
  const deliverJob: ScoringHarness['deliverJob'] = (job) => run(byQueue.get(job.queue)!, job.env);
  const markConsumed: ScoringHarness['markConsumed'] = async (job) => void (await db.pool.query(`update outbox set published_at = now() where id = $1`, [job.id]));

  return {
    db,
    pool: db.pool,
    clock,
    deps,
    ctx,
    deliver,
    pendingJobs,
    deliverJob,
    markConsumed,
    pump: async (o = {}) => {
      let rescore = 0;
      let normalise = 0;
      for (let guard = 0; guard < (o.maxJobs ?? 100_000); guard++) {
        const next = (await pendingJobs(o.only))[0];
        if (!next) break;
        await deliverJob(next);
        await markConsumed(next);
        if (next.queue === QUEUES.jobsRescore.name) rescore++;
        else normalise++;
      }
      return { rescore, normalise };
    },
    events: async (type, examId) => {
      const { rows } = await db.pool.query(`select body from outbox where body->>'type' = $1 and ($2::text is null or body->>'examId' = $2) order by seq`, [type, examId ?? null]);
      return rows.map((r) => registry.toCurrent(type, r.body.version, r.body.payload));
    },
    startHttp: async (peers = {}) => {
      const cfg = loadConfig('scoring', 0, { database: false });
      const app = createHttpApp({ cfg, routes: buildRoutes(ctx, { ...okPeers, ...peers }) as RouteDef[], pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
      const server: Server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      servers.push(server);
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return {
        url,
        call: async (method, path, who, body) => {
          const res = await fetch(url + path, {
            method,
            headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${signToken(who, cfg.jwtSecret)}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const text = await res.text();
          return { status: res.status, body: text ? JSON.parse(text) : null };
        },
        close: () => server.close(),
      };
    },
    stop: async () => {
      for (const s of servers) s.close();
      await db.drop();
    },
  };
}

/* ------------------------------------------------------------------------------------------ world */

export interface TestSheet {
  sheetId: string;
  candidateId: string;
  rollNo: string;
  shift: number;
  responses: string;
}

export const OPTIONS = ['A', 'B', 'C', 'D'];

/** Deterministic exam: a key per shift (some multi-answer questions) and n sheets with plausible responses. */
export function genWorld(seed: string, n: number, shifts = [1, 2, 3], questions = 150) {
  const rng = new Rng(seed);
  const key: Record<string, string[]> = {};
  for (const s of shifts) {
    key[String(s)] = Array.from({ length: questions }, () => {
      const first = rng.pick(OPTIONS);
      return rng.chance(0.04) ? [first, rng.pick(OPTIONS.filter((o) => o !== first))].sort().join('') : first;
    });
  }
  const sheets: TestSheet[] = Array.from({ length: n }, (_, i) => {
    const shift = shifts[i % shifts.length]!;
    // skill varies per candidate, so shifts differ in difficulty a bit
    const skill = 0.35 + rng.next() * 0.55 - (shift === 2 ? 0.08 : 0);
    const responses = key[String(shift)]!
      .map((k) => {
        const r = rng.next();
        if (r < 0.06) return '-';
        if (r < 0.075) return '*';
        if (rng.next() < skill) return k[rng.int(0, k.length - 1)]!;
        return rng.pick(OPTIONS);
      })
      .join('');
    const rollNo = `SG26${String(i + 1).padStart(6, '0')}`;
    return { sheetId: `sheet-${seed}-${rollNo}`, candidateId: `cand-${seed}-${i + 1}`, rollNo, shift, responses };
  });
  return { key, sheets };
}

export const sheetReadPayload = (s: TestSheet, extra: Partial<{ imageKey: string; imageSha256: string; readBy: 'OMR' | 'HUMAN' }> = {}) => ({
  sheetId: s.sheetId,
  candidateId: s.candidateId,
  rollNo: s.rollNo,
  shift: s.shift,
  responses: s.responses,
  imageKey: extra.imageKey ?? `sheets/${s.rollNo}.png`,
  imageSha256: extra.imageSha256 ?? `sha-${s.rollNo}`.padEnd(64, '0'),
  readBy: extra.readBy ?? 'OMR',
  hubId: 'hub-1',
  reviewId: null,
});

export const keyPublishedPayload = (version: number, key: Record<string, string[]>, opts: { status?: 'PROVISIONAL' | 'REVISED'; basedOn?: number | null; changes?: Array<{ shift: number; q: number; before: string; after: string }>; reason?: string } = {}) => ({
  version,
  status: opts.status ?? (version === 1 ? 'PROVISIONAL' : 'REVISED'),
  basedOn: opts.basedOn === undefined ? (version === 1 ? null : version - 1) : opts.basedOn,
  shifts: key,
  changes: opts.changes ?? [],
  reason: opts.reason ?? `key version ${version}`,
  publishedAt: new Date().toISOString(),
});

export const examCreatedPayload = () => ({
  name: 'Test exam',
  shortName: 'T',
  year: 2026,
  shifts: [1, 2, 3].map((id) => ({ id, label: `Shift ${id}`, date: '2026-12-12', startTime: '09:00', endTime: '12:00' })),
  applicationOpensAt: '2026-10-01T00:00:00Z',
  applicationClosesAt: '2026-11-01T00:00:00Z',
  feePaise: 50_000,
  objectionFeePaise: 10_000,
  questionsPerShift: 150,
  options: OPTIONS,
  marking: { correct: 100, wrong: -25, blank: 0 },
});

/** Independent marking oracle (does not use libs/domain). */
export function oracleRaw(responses: string, key: readonly string[]): number {
  let raw = 0;
  for (let i = 0; i < key.length; i++) {
    const k = key[i]!;
    const r = responses[i] ?? '-';
    if (k === '!') raw += 100;
    else if (r === 'A' || r === 'B' || r === 'C' || r === 'D') raw += k.includes(r) ? 100 : -25;
  }
  return raw;
}

export const staff = (role: Principal['role']): Principal => ({ sub: `${role}-1`, role });
export const candidate = (id: string): Principal => ({ sub: id, role: 'candidate' });
