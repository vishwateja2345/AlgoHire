import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createLogger, createHttpApp, createTestDb, FakeClock, loadConfig, setRuntime, signToken, withTx } from '@ph/kernel';
import type { KernelConfig, ObjectStore, ServiceContext, TestDb } from '@ph/kernel';
import type { Envelope, Role } from '@ph/contracts';
import { handlePaymentEvent } from '../../services/applications/completion';
import { routes } from '../../services/applications/routes';
import type { Deps } from '../../services/applications/deps';
import type { DraftProfileInput } from '../../services/applications/profile';

/** Test support for the applications service: real Postgres (service migrations), in-memory object store, real HTTP routes. */

export class MemoryStore {
  readonly objects = new Map<string, Buffer>();
  puts = 0;
  failPutsRemaining = 0;
  private k = (bucket: string, key: string) => `${bucket}/${key}`;

  async ensureBucket(): Promise<void> {}
  async put(bucket: string, key: string, data: Buffer | Readable): Promise<void> {
    if (this.failPutsRemaining > 0) {
      this.failPutsRemaining--;
      throw new Error('S3 unavailable (injected)');
    }
    this.puts++;
    this.objects.set(this.k(bucket, key), data as Buffer);
  }
  async get(bucket: string, key: string): Promise<Buffer> {
    const o = this.objects.get(this.k(bucket, key));
    if (!o) throw Object.assign(new Error('The specified key does not exist.'), { code: 'NoSuchKey' });
    return o;
  }
  async stream(bucket: string, key: string): Promise<Readable> {
    return Readable.from([await this.get(bucket, key)]);
  }
  async exists(bucket: string, key: string): Promise<boolean> {
    return this.objects.has(this.k(bucket, key));
  }
  async size(bucket: string, key: string): Promise<number | null> {
    return this.objects.get(this.k(bucket, key))?.length ?? null;
  }
  async remove(bucket: string, key: string): Promise<void> {
    this.objects.delete(this.k(bucket, key));
  }
  asStore(): ObjectStore {
    return this as unknown as ObjectStore;
  }
}

export interface HttpResult<T = any> {
  status: number;
  body: T;
  headers: Headers;
  raw: Buffer;
}

export interface Harness {
  db: TestDb;
  clock: FakeClock;
  store: MemoryStore;
  cfg: KernelConfig;
  deps: Deps;
  base: string;
  token: (role: Role, sub?: string, claims?: Partial<{ deptId: string; hubId: string; centreId: string }>) => string;
  http: (method: string, path: string, o?: { token?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> }) => Promise<HttpResult>;
  close: () => Promise<void>;
}

export async function startHarness(opts: { demoMode?: boolean } = {}): Promise<Harness> {
  const db = await createTestDb('applications');
  const clock = new FakeClock();
  setRuntime({ service: 'applications', instance: 'test', clock });
  const store = new MemoryStore();
  const cfg: KernelConfig = { ...loadConfig('applications', 0), demoMode: opts.demoMode ?? true };
  const log = createLogger('applications-test', 'test', 'silent');
  const deps: Deps = { pool: db.pool, clock, store: store.asStore(), log, cfg };
  const ctx = { ...deps, cfg } as unknown as ServiceContext;
  const app = createHttpApp({ cfg, routes: routes(ctx), pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const token: Harness['token'] = (role, sub = randomUUID(), claims = {}) => signToken({ sub, role, ...claims }, cfg.jwtSecret);
  const http: Harness['http'] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    let body: string | Uint8Array | undefined;
    if (o.raw) {
      body = new Uint8Array(o.raw);
      headers['content-type'] ??= 'application/octet-stream';
    } else if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(base + path, { method, headers, body });
    const raw = Buffer.from(await res.arrayBuffer());
    let parsed: unknown = raw.toString('utf8');
    try {
      parsed = raw.length ? JSON.parse(raw.toString('utf8')) : null;
    } catch {
      /* not JSON (photo bytes) */
    }
    return { status: res.status, body: parsed, headers: res.headers, raw };
  };

  return {
    db,
    clock,
    store,
    cfg,
    deps,
    base,
    token,
    http,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await db.drop();
    },
  };
}

/* ---------------------------------------------------------------- data builders */

/** A tiny but real PNG (1x1), different per `n` so each is a distinct photo. */
export function png(n = 0): Buffer {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([head, Buffer.from(`photo-${n}-`), Buffer.alloc(64, n & 0xff)]);
}
export const jpeg = (n = 0): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${n}`), Buffer.alloc(48, n & 0xff), Buffer.from([0xff, 0xd9])]);

export const validProfile = (n = 1): DraftProfileInput => ({
  name: `Test Candidate ${n}`,
  dob: '1999-05-17',
  phone: '9876543210',
  email: `Cand${n}@Example.Test`,
  category: 'OBC',
  needs: { groundFloor: n % 2 === 0, scribe: false },
  districtPrefs: ['D01', 'D02', 'D03'],
  postPrefs: ['dept-01-P1', 'dept-02-P2'],
});

/** Creates an exam whose window is open (relative to the fake clock) and returns its id. */
export async function createOpenExam(h: Harness, over: Record<string, unknown> = {}): Promise<string> {
  const id = `t-${randomUUID().slice(0, 8)}`;
  const now = h.clock.nowMs();
  const res = await h.http('POST', '/api/v1/exams', {
    token: h.token('admin'),
    body: {
      id,
      name: `Test exam ${id}`,
      shortName: 'TEST',
      examDate: new Date(now + 40 * 86_400_000).toISOString().slice(0, 10),
      applicationOpensAt: new Date(now - 2 * 86_400_000).toISOString(),
      applicationClosesAt: new Date(now + 10 * 86_400_000).toISOString(),
      ...over,
    },
  });
  if (res.status !== 201) throw new Error(`createOpenExam failed: ${res.status} ${JSON.stringify(res.body)}`);
  return id;
}

/** draft -> photo -> submit for one candidate over HTTP; returns the roll number. */
export async function applyAndSubmit(h: Harness, examId: string, candidateId: string, n = 1): Promise<string> {
  const t = h.token('candidate', candidateId);
  const a = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: validProfile(n) });
  if (a.status !== 200) throw new Error(`draft failed: ${a.status} ${JSON.stringify(a.body)}`);
  const p = await h.http('PUT', `/api/v1/exams/${examId}/applications/me/photo`, { token: t, raw: png(n) });
  if (p.status !== 200) throw new Error(`photo failed: ${p.status} ${JSON.stringify(p.body)}`);
  const s = await h.http('POST', `/api/v1/exams/${examId}/applications/me/submit`, { token: t });
  if (s.status !== 200) throw new Error(`submit failed: ${s.status} ${JSON.stringify(s.body)}`);
  return s.body.rollNo as string;
}

/* ---------------------------------------------------------------- outbox / events */

export interface OutboxEvent {
  id: string;
  type: string;
  examId: string;
  payload: any;
  seq: number;
}

export async function outboxEvents(h: Harness, examId: string, type?: string): Promise<OutboxEvent[]> {
  const { rows } = await h.db.pool.query(
    `select seq, body from outbox where body->>'examId' = $1 and ($2::text is null or body->>'type' = $2) order by seq`,
    [examId, type ?? null],
  );
  return rows.map((r) => ({ id: r.body.id, type: r.body.type, examId: r.body.examId, payload: r.body.payload, seq: r.seq }));
}

export const completedItems = async (h: Harness, examId: string): Promise<any[]> => (await outboxEvents(h, examId, 'application.completed')).flatMap((e) => e.payload.items);

/* ---------------------------------------------------------------- payment events */

export const paymentCaptured = (examId: string, candidateId: string, over: Record<string, unknown> = {}): Envelope<any> => ({
  id: randomUUID(),
  type: 'payment.captured',
  version: 1,
  examId,
  occurredAt: new Date().toISOString(),
  producer: 'payments',
  traceId: 'test-trace',
  payload: { intentId: `pi-${randomUUID().slice(0, 8)}`, purpose: 'EXAM_FEE', candidateId, refId: null, amountPaise: 50_000, gatewayRef: 'gw-1', capturedAt: new Date().toISOString(), ...over },
});

export const paymentWaived = (examId: string, candidateId: string): Envelope<any> => ({
  id: randomUUID(),
  type: 'payment.waived',
  version: 1,
  examId,
  occurredAt: new Date().toISOString(),
  producer: 'payments',
  traceId: 'test-trace',
  payload: { candidateId, reason: 'BPL', policyVersion: 1, waivedAt: new Date().toISOString() },
});

/** Delivers a message exactly like the kernel's ConsumerHost: one transaction = inbox row + handler. */
export async function deliver(h: Harness, env: Envelope<any>, attempt = 0): Promise<'ok' | 'duplicate'> {
  return withTx(h.db.pool, async (tx) => {
    const ins = await tx.query(`insert into inbox (consumer, message_id) values ($1, $2) on conflict do nothing`, ['q.applications.payments', env.id]);
    if (ins.rowCount === 0) return 'duplicate';
    await handlePaymentEvent({ clock: h.clock, log: h.deps.log }, env, { db: tx, attempt });
    return 'ok';
  });
}

export const q = async <T = any>(h: Harness, sql: string, params: unknown[] = []): Promise<T[]> => (await h.db.pool.query(sql, params)).rows as T[];
