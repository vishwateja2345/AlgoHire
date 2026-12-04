import { createHash, randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import { JOBS_EXCHANGE, QUEUES, registry, rollNoOf } from '@ph/contracts';
import type { Envelope } from '@ph/contracts';
import { FakeClock, TransientError, createLogger, createTestDb, setRuntime, uuidv5, withTx } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import type { BlobStore, Deps, Tuning } from '../../services/admitcards/config';
import { handleInput } from '../../services/admitcards/inputs';
import { handlePlan } from '../../services/admitcards/planner';
import { handleRender } from '../../services/admitcards/render';
import type { RenderHooks } from '../../services/admitcards/render';

/** In-memory object store with fault injection (S3 is exercised for real in admitcards-s3.test.ts). */
export class MemoryStore implements BlobStore {
  readonly objects = new Map<string, Buffer>();
  puts: string[] = [];
  getFault: ((bucket: string, key: string) => Error | null) | null = null;
  putFault: ((bucket: string, key: string) => Error | null) | null = null;

  async put(bucket: string, key: string, data: Buffer): Promise<void> {
    const err = this.putFault?.(bucket, key);
    if (err) throw err;
    this.objects.set(`${bucket}/${key}`, Buffer.from(data));
    this.puts.push(`${bucket}/${key}`);
  }
  async get(bucket: string, key: string): Promise<Buffer> {
    const err = this.getFault?.(bucket, key);
    if (err) throw err;
    const b = this.objects.get(`${bucket}/${key}`);
    if (!b) throw Object.assign(new Error('The specified key does not exist.'), { code: 'NoSuchKey' });
    return b;
  }
  async exists(bucket: string, key: string): Promise<boolean> {
    return this.objects.has(`${bucket}/${key}`);
  }
  remove(bucket: string, key: string): void {
    this.objects.delete(`${bucket}/${key}`);
  }
}

export interface Harness {
  db: TestDb;
  deps: Deps;
  store: MemoryStore;
  clock: FakeClock;
  examId: string;
  /** commit callbacks of transactions held open by inFlight(): let go of before the database is dropped, so a failed test cannot hang */
  gates: Array<() => void>;
  close: () => Promise<void>;
}

// the real bucket names: the in-memory store is private to each harness, and the HTTP routes use the service's own names
export const BUCKETS = { cards: 'cards', photos: 'photos' };

export interface HarnessOptions {
  /** use another object store (e.g. the real S3) instead of the in-memory one */
  store?: BlobStore;
  buckets?: { cards: string; photos: string };
}

export async function makeHarness(tuning: Partial<Tuning> = {}, opts: HarnessOptions = {}): Promise<Harness> {
  const db = await createTestDb('admitcards');
  const clock = new FakeClock();
  setRuntime({ service: 'admitcards', instance: 'test', clock });
  const store = (opts.store ?? new MemoryStore()) as MemoryStore;
  const deps: Deps = {
    pool: db.pool,
    store,
    clock,
    log: createLogger('admitcards-test', 'test', 'silent'),
    qrSecret: 'test-qr-secret',
    publicBaseUrl: 'http://cards.test',
    buckets: opts.buckets ?? BUCKETS,
    tuning: {
      chunkSize: 10,
      planBatch: 20,
      planBudgetMs: 30_000,
      renderConcurrency: 4,
      maxFails: 3,
      parkAfterMs: 0,
      sweepAgeMs: 30_000,
      attemptRecentMs: 60_000,
      frontierSlack: 50,
      orphanAfterMs: 2 * 3_600_000,
      sweepMaxChunks: 50,
      planStallMs: 60_000,
      progressEveryMs: 0,
      verifyPhotoSha: true,
      heavyStatementMs: 60_000,
      planPrefetch: 1,
      ...tuning,
    },
  };
  const gates: Array<() => void> = [];
  return {
    db,
    deps,
    store,
    clock,
    examId: `exam-${randomUUID().slice(0, 8)}`,
    gates,
    close: async () => {
      for (const open of gates) open();
      await db.drop();
    },
  };
}

/* ------------------------------------------------------------------ ids and data builders */
export const cid = (n: number): string => uuidv5(`admitcards-test-candidate-${n}`);
const NUMBER_OF = new Map<string, number>(Array.from({ length: 2000 }, (_, i) => [uuidv5(`admitcards-test-candidate-${i + 1}`), i + 1]));
/** reverse of cid(): the test number of a candidate id */
export const numberOf = (id: string): number => {
  const n = NUMBER_OF.get(id);
  if (n === undefined) throw new Error(`not a test candidate: ${id}`);
  return n;
};
export const roll = (n: number): string => rollNoOf(n);
export const photoKey = (examId: string, n: number, version: number): string => `photos/${examId}/${cid(n)}/v${version}.png`;

/** a deterministic noisy PNG, different for every (n, version); `size` picks a realistic passport-photo scale */
export function photoBytes(n: number, version: number, size: 'small' | 'passport' = 'small'): Buffer {
  const [w, h] = size === 'small' ? [48, 60] : [200, 260];
  const png = new PNG({ width: w, height: h, colorType: 2 });
  let s = (n * 7919 + version * 104729 + 17) >>> 0;
  for (let i = 0; i < w * h; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const x = i % w;
    const y = (i / w) | 0;
    // passport size: smooth background + mild noise (compresses like a real photo, ~60-100 KB), small: pure noise
    const base = size === 'small' ? 0 : 110 + ((x * 90) / w) + ((y * 40) / h);
    const noise = size === 'small' ? 255 : 40;
    png.data[i * 4] = Math.min(255, base + (((s >>> 24) * noise) / 255));
    png.data[i * 4 + 1] = Math.min(255, (size === 'small' ? 0 : base * 0.8) + ((((s >>> 16) & 0xff) * noise) / 255));
    png.data[i * 4 + 2] = Math.min(255, (size === 'small' ? 0 : base * 0.7) + ((((s >>> 8) & 0xff) * noise) / 255));
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png, { colorType: 2 });
}
export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export const SHIFTS = [
  { id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' },
  { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
  { id: 3, label: 'Shift 3', date: '2026-12-13', startTime: '09:00', endTime: '12:00' },
];

/**
 * Hand an event to the consumer exactly like the kernel does: inbox row + handler in ONE transaction (a repeat id is a no-op).
 * `beforeCommit` runs after the handler has done all its writes and before the transaction commits (to hold a transaction
 * "in flight" while a competing one is started).
 */
export async function deliver(
  h: Harness,
  type: string,
  payload: unknown,
  opts: { id?: string; occurredAt?: string; examId?: string; beforeCommit?: () => Promise<void> } = {},
): Promise<string> {
  const examId = opts.examId ?? h.examId;
  const def = registry.get(type);
  const env: Envelope<any> = {
    id: opts.id ?? randomUUID(),
    type,
    version: def.current,
    examId,
    occurredAt: opts.occurredAt ?? h.clock.iso(examId),
    producer: 'test',
    traceId: 'trace-test',
    payload: def.schema.parse(payload),
  };
  await withTx(h.db.pool, async (tx) => {
    const ins = await tx.query(`insert into inbox (consumer, message_id) values ('q.admitcards.inputs', $1) on conflict do nothing`, [env.id]);
    if (ins.rowCount === 0) return;
    await handleInput(tx, h.deps, env);
    await opts.beforeCommit?.();
  });
  return env.id;
}

/** A transaction that stays open (its writes done, nothing committed) until commit() is called, or the harness is closed. */
export function inFlight(h: Harness): { held: Promise<void>; hold: () => Promise<void>; commit: () => void } {
  let commit!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => (commit = r));
  const heldP = new Promise<void>((r) => (held = r));
  h.gates.push(() => commit());
  return {
    held: heldP,
    hold: async () => {
      held();
      await gate;
    },
    commit,
  };
}

export async function seedExam(h: Harness): Promise<void> {
  await deliver(h, 'exam.created', {
    name: 'Combined Recruitment Examination',
    shortName: 'CRE',
    year: 2026,
    shifts: SHIFTS,
    applicationOpensAt: '2026-10-01T00:00:00Z',
    applicationClosesAt: '2026-11-01T00:00:00Z',
    feePaise: 50_000,
    objectionFeePaise: 10_000,
    questionsPerShift: 150,
    options: ['A', 'B', 'C', 'D'],
    marking: { correct: 100, wrong: -25, blank: 0 },
  });
}

export async function seedCentres(h: Harness, count = 3): Promise<void> {
  await deliver(h, 'centre.upserted', {
    items: Array.from({ length: count }, (_, i) => ({
      centreId: `C-${String(i + 1).padStart(3, '0')}`,
      name: `Government College ${i + 1}`,
      district: `D${String(i + 1).padStart(2, '0')}`,
      address: `${i + 1}, College Road, Town ${i + 1}`,
      seatsPerShift: 500,
      groundSeats: 20,
      scribeSlots: 5,
      status: 'ACTIVE' as const,
    })),
  });
}

export interface CandidateOpts {
  photoVersion?: number;
  name?: (n: number) => string;
  fakeSha?: boolean;
  /** do not put the photo object in the store (to test missing photos) */
  noPhotoObject?: boolean;
  photoSize?: 'small' | 'passport';
}

export function candidateRecord(h: Harness, n: number, o: CandidateOpts = {}) {
  const version = o.photoVersion ?? 1;
  return {
    candidateId: cid(n),
    rollNo: roll(n),
    name: o.name ? o.name(n) : `Candidate Number ${n}`,
    dob: '1999-04-17',
    phone: `98${String(n).padStart(8, '0')}`,
    email: `c${n}@example.test`,
    category: 'GEN',
    needs: { groundFloor: false, scribe: false },
    districtPrefs: ['D01'],
    postPrefs: [],
    submittedAt: '2026-10-05T10:00:00.000Z',
    photo: { key: photoKey(h.examId, n, version), version, sha256: o.fakeSha ? 'not-a-real-sha' : sha256(photoBytes(n, version, o.photoSize)) },
    waived: false,
  };
}

/** application.completed for candidates from..to (inclusive), photos put in the store, in batches like the real producer. */
export async function seedCandidates(h: Harness, from: number, to: number, o: CandidateOpts = {}): Promise<void> {
  const rows = [];
  for (let n = from; n <= to; n++) {
    rows.push(candidateRecord(h, n, o));
    if (!o.noPhotoObject) await h.store.put(h.deps.buckets.photos, photoKey(h.examId, n, o.photoVersion ?? 1), photoBytes(n, o.photoVersion ?? 1, o.photoSize));
  }
  for (let i = 0; i < rows.length; i += 500) await deliver(h, 'application.completed', { items: rows.slice(i, i + 500) });
}

export interface SeatSpec {
  n: number;
  centreId?: string;
  shift?: number;
  seatNo?: number;
  ground?: boolean;
  scribe?: boolean;
  version?: number;
  previous?: { centreId: string; shift: number; seatNo: number } | null;
}

export function seatItem(s: SeatSpec) {
  return {
    candidateId: cid(s.n),
    rollNo: roll(s.n),
    centreId: s.centreId ?? `C-${String(((s.n - 1) % 3) + 1).padStart(3, '0')}`,
    shift: s.shift ?? ((s.n - 1) % 3) + 1,
    seatNo: s.seatNo ?? s.n,
    ground: s.ground ?? false,
    scribe: s.scribe ?? false,
    assignmentVersion: s.version ?? 1,
    fallback: false,
    previous: s.previous ?? null,
  };
}

export async function assignSeats(h: Harness, specs: SeatSpec[], kind: 'FULL' | 'TOPUP' | 'CANCEL_MOVE' | 'MANUAL' = 'FULL'): Promise<void> {
  for (let i = 0; i < specs.length; i += 500) await deliver(h, 'seat.assigned', { runId: `alloc-${randomUUID().slice(0, 6)}`, kind, items: specs.slice(i, i + 500).map(seatItem) });
}

export const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** exam + 3 centres + candidates 1..n with photos and seats: ready to release */
export async function seedWorld(h: Harness, n: number, o: CandidateOpts = {}): Promise<void> {
  await seedExam(h);
  await seedCentres(h, 3);
  await seedCandidates(h, 1, n, o);
  await assignSeats(h, range(1, n).map((k) => ({ n: k })));
}

/* ------------------------------------------------------------------ outbox as the "broker" */
export interface JobRow {
  seq: number;
  routingKey: string;
  priority: number;
  env: Envelope<any>;
}

/** every job message ever enqueued (published or not), oldest first */
export async function allJobs(h: Harness, routingKey?: string): Promise<JobRow[]> {
  const { rows } = await h.db.pool.query(`select seq, routing_key, priority, body from outbox where exchange = $1 and ($2::text is null or routing_key = $2) order by seq`, [JOBS_EXCHANGE, routingKey ?? null]);
  return rows.map((r) => ({ seq: r.seq, routingKey: r.routing_key, priority: r.priority, env: r.body }));
}

/** "the relay publishes and a worker takes them": marks pending job rows published and returns them (highest priority first, FIFO within) */
export async function takeJobs(h: Harness, routingKey?: string): Promise<JobRow[]> {
  const { rows } = await h.db.pool.query(
    `update outbox set published_at = now() where published_at is null and exchange = $1 and ($2::text is null or routing_key = $2) returning seq, routing_key, priority, body`,
    [JOBS_EXCHANGE, routingKey ?? null],
  );
  return rows
    .map((r) => ({ seq: r.seq as number, routingKey: r.routing_key as string, priority: r.priority as number, env: r.body as Envelope<any> }))
    .sort((a, b) => b.priority - a.priority || a.seq - b.seq);
}

export interface RunJobsOptions {
  queue?: 'plan' | 'render';
  hooks?: RenderHooks;
  /** stop after this many jobs (the rest stay "in the broker": taken but not run are returned to the caller) */
  maxJobs?: number;
  /** emulate the kernel's retry tiers for TransientError: redeliver up to this many times */
  maxAttempts?: number;
}

/** Process jobs like workers would, highest priority first, until none are left (jobs may enqueue more jobs). */
export async function runJobs(h: Harness, o: RunJobsOptions = {}): Promise<{ processed: number; order: JobRow[] }> {
  const key = o.queue === 'plan' ? QUEUES.jobsCardsPlan.name : o.queue === 'render' ? QUEUES.jobsCardsRender.name : undefined;
  const order: JobRow[] = [];
  let processed = 0;
  for (;;) {
    const batch = await takeJobs(h, key);
    if (batch.length === 0) break;
    for (const job of batch) {
      if (o.maxJobs !== undefined && processed >= o.maxJobs) {
        // put the rest back as "not yet delivered"
        await h.db.pool.query(`update outbox set published_at = null where seq = $1`, [job.seq]);
        continue;
      }
      order.push(job);
      processed++;
      for (let attempt = 0; ; attempt++) {
        try {
          if (job.routingKey === QUEUES.jobsCardsPlan.name) await handlePlan(h.deps, job.env);
          else if (job.routingKey === QUEUES.jobsCardsRender.name) await handleRender(h.deps, job.env, o.hooks);
          break;
        } catch (e) {
          if (e instanceof TransientError && attempt + 1 < (o.maxAttempts ?? 8)) continue;
          throw e;
        }
      }
    }
    if (o.maxJobs !== undefined && processed >= o.maxJobs) break;
  }
  return { processed, order };
}

/** every event emitted so far (oldest first), optionally of one type */
export async function events<T = any>(h: Harness, type?: string): Promise<Array<Envelope<T>>> {
  const { rows } = await h.db.pool.query(`select body from outbox where exchange <> $1 and body->>'examId' = $3 and ($2::text is null or body->>'type' = $2) order by seq`, [JOBS_EXCHANGE, type ?? null, h.examId]);
  return rows.map((r) => r.body as Envelope<T>);
}

export const q = async (h: Harness, sql: string, params: unknown[] = []) => (await h.db.pool.query(sql, params)).rows;
export const one = async (h: Harness, sql: string, params: unknown[] = []) => (await h.db.pool.query(sql, params)).rows[0];

export async function cardsOf(h: Harness, n: number): Promise<Array<Record<string, any>>> {
  return q(h, `select * from cards where exam_id = $1 and candidate_id = $2 order by version`, [h.examId, cid(n)]);
}
export async function liveCard(h: Harness, n: number): Promise<Record<string, any> | undefined> {
  return one(h, `select * from cards where exam_id = $1 and candidate_id = $2 and status in ('QUEUED','ISSUED')`, [h.examId, cid(n)]);
}

/** every invariant the service reports must hold (throws with the failing checks otherwise) */
export async function expectInvariants(h: Harness): Promise<void> {
  const { computeInvariants } = await import('../../services/admitcards/invariants');
  const r = await computeInvariants(h.deps, h.examId);
  const bad = r.checks.filter((c) => !c.ok);
  if (bad.length) throw new Error(`invariants violated: ${bad.map((b) => `${b.id} ${JSON.stringify(b.detail)}`).join(' | ')}`);
}

/**
 * Put the database in the state it has right after a bulk seed on a shared database: the tables hold the (analysed) history of
 * other exams and autovacuum has not yet caught up with the new one, so the optimizer's statistics do not know it and estimate it
 * at about ONE row. Call before seeding the exam under test; nothing the test inserts afterwards is analysed.
 */
export async function seedStaleStatistics(h: Harness, o: { exams?: number; perExam?: number } = {}): Promise<void> {
  const exams = o.exams ?? 20;
  const perExam = o.perExam ?? 1_000;
  const db = h.db.pool;
  for (const t of ['candidates', 'cards', 'seats', 'centres']) await db.query(`alter table ${t} set (autovacuum_enabled = false)`);
  await db.query(
    `insert into centres (exam_id, centre_id, name, district, address, status, event_at)
     select 'E' || e, 'C-' || lpad(c::text, 3, '0'), 'n', 'D01', 'a', 'ACTIVE', now() from generate_series(1, $1::int) e, generate_series(1, 8) c`,
    [exams],
  );
  await db.query(
    `insert into candidates (exam_id, candidate_id, roll_no, photo_key, photo_version, status, completed)
     select 'E' || e, 'cand-' || e || '-' || i, 'SG26' || lpad(i::text, 6, '0'), 'photo', 1, 'ACTIVE', true from generate_series(1, $1::int) e, generate_series(1, $2::int) i`,
    [exams, perExam],
  );
  await db.query(
    `insert into seats (exam_id, candidate_id, roll_no, centre_id, shift, seat_no, assignment_version)
     select 'E' || e, 'cand-' || e || '-' || i, 'SG26' || lpad(i::text, 6, '0'), 'C-' || lpad((1 + i % 8)::text, 3, '0'), 1 + i % 3, i, 1 from generate_series(1, $1::int) e, generate_series(1, $2::int) i`,
    [exams, perExam],
  );
  await db.query(
    `insert into cards (exam_id, candidate_id, version, token, status, object_key, run_id, ordinal, roll_no, centre_id, shift, seat_no, assignment_version, photo_key, photo_version, issued_at)
     select 'E' || e, 'cand-' || e || '-' || i, 1, 'tok-' || e || '-' || i, 'ISSUED', 'k', 'run-x', i, 'SG26' || lpad(i::text, 6, '0'), 'C-' || lpad((1 + i % 8)::text, 3, '0'), 1 + i % 3, i, 1, 'photo', 1, now()
       from generate_series(1, $1::int) e, generate_series(1, $2::int) i`,
    [exams, perExam],
  );
  for (const t of ['candidates', 'cards', 'seats', 'centres']) await db.query(`analyze ${t}`);
}

/** rows Postgres expects for `select * from <table> where exam_id = <this exam>` (compare with the real count to see stale statistics) */
export async function estimatedRows(h: Harness, table: string): Promise<number> {
  const r = await h.db.pool.query(`explain (format json) select * from ${table} where exam_id = $1`, [h.examId]);
  return r.rows[0]['QUERY PLAN'][0].Plan['Plan Rows'] as number;
}
