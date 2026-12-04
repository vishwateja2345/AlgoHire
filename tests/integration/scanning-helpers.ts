import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { signToken, FakeClock, createHttpApp, createLogger, createRedis, createTestDb, loadConfig, setRuntime, sleep, withTx } from '@ph/kernel';
import type { Envelope, Principal } from '@ph/contracts';
import { QUEUES, rollNoOf } from '@ph/contracts';
import { encodeSheet } from '@ph/domain';
import type { Degrade } from '@ph/domain';
import type { Redis, TestDb } from '@ph/kernel';
import type { BlobStore, ScanDeps } from '../../services/scanning/deps';
import { consumers } from '../../services/scanning/handlers';
import { handleReadJob } from '../../services/scanning/reader';
import { routes } from '../../services/scanning/routes';
import { appendChunk, ensureBatch, finalizeUpload, loadUpload, openUpload } from '../../services/scanning/uploads';
import type { UploadView } from '../../services/scanning/uploads';

export const JWT_SECRET = 'dev-only-jwt-secret-change-me';
export const SERVICE_TOKEN = 'dev-only-service-token';

/** In-memory object store with fault injection, so crash windows can be tested deterministically. */
export class MemStore implements BlobStore {
  readonly objects = new Map<string, Buffer>();
  readonly putLog: string[] = [];
  failPuts = 0;
  /** the write lands but the caller sees a failure (timeout after the object was stored) */
  failAfterWrite = 0;
  /** called before every put; may throw to simulate a crash between the object write and the commit */
  onPut: ((key: string) => Promise<void> | void) | null = null;
  async put(bucket: string, key: string, data: Buffer): Promise<void> {
    if (this.failPuts > 0) {
      this.failPuts--;
      throw new Error('object store unavailable (injected)');
    }
    await this.onPut?.(key);
    this.objects.set(`${bucket}/${key}`, Buffer.from(data));
    this.putLog.push(key);
    if (this.failAfterWrite > 0) {
      this.failAfterWrite--;
      throw new Error('object store timeout after write (injected)');
    }
  }
  async get(bucket: string, key: string): Promise<Buffer> {
    const b = this.objects.get(`${bucket}/${key}`);
    if (!b) throw new Error(`NoSuchKey ${key}`);
    return b;
  }
  async exists(bucket: string, key: string): Promise<boolean> {
    return this.objects.has(`${bucket}/${key}`);
  }
  async size(bucket: string, key: string): Promise<number | null> {
    return this.objects.get(`${bucket}/${key}`)?.length ?? null;
  }
  async remove(bucket: string, key: string): Promise<void> {
    this.objects.delete(`${bucket}/${key}`);
  }
  async stream(bucket: string, key: string): Promise<Readable> {
    return Readable.from(await this.get(bucket, key));
  }
  keys(prefix = ''): string[] {
    return [...this.objects.keys()].map((k) => k.slice('sheets/'.length)).filter((k) => k.startsWith(prefix));
  }
}

export interface Harness {
  db: TestDb;
  deps: ScanDeps;
  redis: Redis;
  store: MemStore;
  clock: FakeClock;
  close: () => Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const db = await createTestDb('scanning');
  const redis = createRedis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const clock = new FakeClock();
  setRuntime({ service: 'scanning', clock, redis });
  const store = new MemStore();
  const log = createLogger('scanning-test', 't', 'warn');
  return {
    db,
    redis,
    clock,
    store,
    deps: { pool: db.pool, redis, store, clock, log },
    close: async () => {
      redis.disconnect();
      await db.drop();
    },
  };
}

export const uniqueExam = (tag = 'x'): string => `${tag}-${randomUUID().slice(0, 8)}`;
export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** Deterministic answer string with blanks and multi-marks. */
export function answersFor(seed: number, n = 150): string {
  let s = (seed * 2654435761) >>> 0 || 1;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  return Array.from({ length: n }, () => {
    const x = rnd();
    return x < 0.08 ? '-' : x < 0.12 ? '*' : 'ABCD'[Math.floor(rnd() * 4)];
  }).join('');
}

export interface TestSheet {
  rollNo: string;
  shift: number;
  responses: string;
  png: Buffer;
  sha: string;
}
export function makeSheet(rollNo: string, shift = 1, seed = 1, degrade: Degrade = 'none'): TestSheet {
  const responses = answersFor(seed + Number(rollNo.replace(/\D/g, '')) % 997);
  const png = encodeSheet({ rollNo, shift, responses, degrade });
  return { rollNo, shift, responses, png, sha: sha256(png) };
}
/** A different image (different bytes, same roll): e.g. a rescan with other answers. */
export const otherScan = (s: TestSheet, seed = 999): TestSheet => makeSheet(s.rollNo, s.shift, seed + 7);

export const rolls = (n: number, from = 1): string[] => Array.from({ length: n }, (_, i) => rollNoOf(from + i));

/* ------------------------------------------------------------------ seat map */
export interface Seat {
  rollNo: string;
  candidateId: string;
  centreId: string;
  shift: number;
  seatNo: number;
  assignmentVersion?: number;
}
export function seatsFor(rollNos: string[], centreId = 'C-001', shiftOf: (i: number) => number = () => 1): Seat[] {
  return rollNos.map((rollNo, i) => ({ rollNo, candidateId: randomUUID(), centreId, shift: shiftOf(i), seatNo: i + 1 }));
}

export function envelope<T>(type: string, examId: string, payload: T): Envelope<T> {
  return { id: randomUUID(), type, version: 1, examId, occurredAt: new Date().toISOString(), producer: 'allocation', traceId: 'test', payload };
}

/** Delivers an event to the scanning input consumer exactly like the kernel does (handler inside a tx). */
export async function deliver(h: Harness, env: Envelope<unknown>): Promise<void> {
  const spec = consumers(h.deps).find((c) => c.queue.name === QUEUES.scanningInputs.name)!;
  await withTx(h.deps.pool, (tx) => spec.handler(env, { db: tx, pool: h.deps.pool, log: h.deps.log, attempt: 0, wireVersion: 1 }));
}

export async function assignSeats(h: Harness, examId: string, seats: Seat[]): Promise<void> {
  await deliver(
    h,
    envelope('seat.assigned', examId, {
      runId: 'run-1',
      kind: 'FULL',
      items: seats.map((s) => ({ ...s, ground: false, scribe: false, assignmentVersion: s.assignmentVersion ?? 1, fallback: false, previous: null })),
    }),
  );
}
export async function releaseSeats(h: Harness, examId: string, seats: Seat[]): Promise<void> {
  await deliver(h, envelope('seat.released', examId, { items: seats.map((s) => ({ candidateId: s.candidateId, rollNo: s.rollNo, centreId: s.centreId, shift: s.shift, seatNo: s.seatNo, reason: 'withdrawn' })) }));
}

/* ------------------------------------------------------------------ outbox (stands in for the relay + broker) */
export async function outboxEvents<T = any>(h: Harness, type: string, examId?: string): Promise<Array<Envelope<T>>> {
  const r = await h.deps.pool.query(`select body from outbox where routing_key like $1 ${examId ? `and body->>'examId' = $2` : ''} order by seq`, examId ? [`${type}.v%`, examId] : [`${type}.v%`]);
  return r.rows.map((x) => x.body as Envelope<T>);
}
export async function outboxJobs(h: Harness, examId?: string): Promise<Array<Envelope<any>>> {
  const r = await h.deps.pool.query(`select body from outbox where routing_key = $1 ${examId ? `and body->>'examId' = $2` : ''} order by seq`, examId ? [QUEUES.jobsScan.name, examId] : [QUEUES.jobsScan.name]);
  return r.rows.map((x) => x.body as Envelope<any>);
}

/**
 * Runs every read job that is in the outbox and not yet processed, like the worker would. `redeliver`
 * delivers each job that many extra times (at-least-once delivery), `concurrently` runs them in parallel.
 */
export async function runJobs(h: Harness, opts: { redeliver?: number; concurrently?: boolean; examId?: string } = {}): Promise<number> {
  const rows = await h.deps.pool.query<{ seq: number; body: Envelope<any> }>(
    `select seq, body from outbox where routing_key = $1 and published_at is null ${opts.examId ? `and body->>'examId' = $2` : ''} order by seq`,
    opts.examId ? [QUEUES.jobsScan.name, opts.examId] : [QUEUES.jobsScan.name],
  );
  const one = async (r: { seq: number; body: Envelope<any> }) => {
    for (let i = 0; i <= (opts.redeliver ?? 0); i++) await handleReadJob(h.deps, r.body.payload);
    await h.deps.pool.query(`update outbox set published_at = now() where seq = $1`, [r.seq]);
  };
  if (opts.concurrently) await Promise.all(rows.rows.map(one));
  else for (const r of rows.rows) await one(r);
  return rows.rows.length;
}

/* ------------------------------------------------------------------ uploads (function level) */
export async function newBatch(h: Harness, examId: string, hubId: string, batchId: string, expected: number) {
  return (await ensureBatch(h.deps, { examId, hubId, batchId, expected })).view;
}

/** Sends a sheet through the protocol in `chunk`-byte pieces. Returns the final view. */
export async function uploadSheet(h: Harness, a: { examId: string; hubId: string; batchId: string; sheet: TestSheet; chunk?: number; stopAfterChunks?: number }): Promise<UploadView> {
  const { sheet } = a;
  let { view } = await openUpload(h.deps, { examId: a.examId, hubId: a.hubId, batchId: a.batchId, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length });
  const chunk = a.chunk ?? 2048;
  let sent = 0;
  while (view.state === 'OPEN') {
    if (a.stopAfterChunks !== undefined && sent >= a.stopAfterChunks) return view;
    const data = sheet.png.subarray(view.offset, Math.min(view.offset + chunk, sheet.png.length));
    view = await appendChunk(h.deps, view.uploadId, view.offset, data);
    sent++;
  }
  return view;
}

export { finalizeUpload, loadUpload };

/* ------------------------------------------------------------------ queries */
export async function sheetRow(h: Harness, examId: string, rollNo: string) {
  return (await h.deps.pool.query(`select * from sheets where exam_id = $1 and roll_no = $2`, [examId, rollNo])).rows[0];
}
export async function count(h: Harness, sql: string, params: unknown[] = []): Promise<number> {
  return (await h.deps.pool.query<{ n: number }>(`select count(*)::int as n from (${sql}) x`, params)).rows[0]!.n;
}
export async function openItems(h: Harness, examId: string, kind?: string) {
  return (await h.deps.pool.query(`select * from review_items where exam_id = $1 and state <> 'RESOLVED' ${kind ? `and kind = '${kind}'` : ''} order by seq`, [examId])).rows;
}

/* ------------------------------------------------------------------ HTTP */
export interface Api {
  base: string;
  close: () => Promise<void>;
  call: (method: string, path: string, o?: { token?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string>; service?: boolean }) => Promise<{ status: number; body: any; headers: Headers }>;
}

export const tokenFor = (p: Principal): string => signToken(p, JWT_SECRET);

export async function startApi(h: Harness): Promise<Api> {
  const cfg = loadConfig('scanning', 0);
  const app = createHttpApp({ cfg, routes: routes(h.deps), pool: h.deps.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    call: async (method, path, o = {}) => {
      const headers: Record<string, string> = { ...(o.headers ?? {}) };
      if (o.token) headers.authorization = `Bearer ${o.token}`;
      if (o.service) headers['x-service-token'] = SERVICE_TOKEN;
      let body: RequestInit['body'];
      if (o.raw) body = o.raw;
      else if (o.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(o.body);
      }
      const res = await fetch(base + path, { method, headers, body });
      const text = await res.text();
      let json: any = text;
      try {
        json = JSON.parse(text);
      } catch {
        /* binary / empty */
      }
      return { status: res.status, body: json, headers: res.headers };
    },
  };
}

export { sleep };
