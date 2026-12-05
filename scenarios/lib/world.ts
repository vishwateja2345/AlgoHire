/**
 * Shared world-building helpers for the scenarios. Everything here goes through the PUBLIC gateway API (plus the operator
 * controls of `Stack`: clock, chaos, simulators), so the same code runs against docker compose, the local dev stack and a
 * deployed instance.
 *
 *   const exam = await createExam(ctx);                              // 3 shifts over 2 days, 150 questions, ₹500, window closed
 *   const pop  = await seedApplicants(ctx, ctx.pick({ tiny: 300, small: 2000 }));
 *   await generateCentres(ctx);                                      // sized for the seeded population (1.06 x capacity)
 *   const run  = await runAllocation(ctx);                           // waits for ingestion, runs FULL, waits for the result
 *   const { runId } = await releaseCards(ctx);                       // bulk admit card run
 *   await waitForCards(ctx, { expected: pop.count });
 *
 * Conventions
 *  - Every helper takes the scenario context first and defaults to the scenario's own exam (`ctx.examId`).
 *  - Sizes come from `ctx.pick({tiny, small, medium, large, full})`; the defaults documented below follow the same
 *    ladder, `full` being the brief's real numbers (900,000 applicants, 450 centres, 30 districts).
 *  - Data is deterministic from the seed: applicants/centres from a seed drawn from `ctx.rng`, candidate ids from the exam id.
 *  - Faults are real and global (kill/pause a worker, simulator switches, the exam clock): the helpers that inject them
 *    (`setSim`, `setExamClock`, `advanceExamClock`) register their undo with `ctx.onCleanup`.
 *  - The scenario's checks stay in the scenario: helpers only fail when the platform cannot do what was asked.
 */
import { PNG } from 'pngjs';
import { DISTRICTS } from '@ph/contracts';
import type { SimulatorName } from '@ph/contracts';
import { digestOf, errMsg, hash32, sleep, uuid, uuidv5 } from '@ph/kernel';
import { Http, HttpError, until } from './http';
import type { ReqOpts, Res } from './http';
import type { OracleApplicant, OracleCentre, OracleSeat } from './oracle-allocation';
import type { ScenarioCtx } from './runner';

/* ======================================================================================== generic utilities */

/** Runs `fn` over `items` with bounded concurrency; results keep the order of `items`. The first failure stops new work and is rethrown. */
export async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failure: unknown;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failed) return;
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (e) {
        if (!failed) {
          failed = true;
          failure = e;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  if (failed) throw failure;
  return out;
}

/** Like `mapPool` but never throws: every outcome is returned (used to count errors under load). */
export async function mapPoolSettled<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  return mapPool(items, concurrency, async (item, i) => {
    try {
      return { ok: true as const, value: await fn(item, i) };
    } catch (error) {
      return { ok: false as const, error };
    }
  });
}

/** `k` items spread evenly over `items`, always including the first and the last (all of them when k >= length). */
export function sampleSpread<T>(items: readonly T[], k: number): T[] {
  if (k >= items.length) return [...items];
  const out: T[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < k; i++) {
    const idx = k === 1 ? 0 : Math.round((i * (items.length - 1)) / (k - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      out.push(items[idx]!);
    }
  }
  return out;
}

/** Percentile (0..100) of a numeric sample, nearest-rank. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
}

/** Epoch ms of a wall-clock time in India (the board's clock, UTC+05:30). */
export function istMs(date: string, time = '00:00'): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return Date.UTC(y!, m! - 1, d!, hh!, mm!) - 330 * 60_000;
}

/** Calendar date (YYYY-MM-DD) of an instant, in India. */
export const istDate = (ms: number): string => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);

/** A stable, distinct client address per simulated person: the edge rate limits per IP, a crowd has many addresses. */
export const ipFor = (i: number): string => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${(i & 255) || 1}`;

/**
 * A client bound to one identity that always presents the same (simulated) source address. Behaves like a patient browser: the
 * public edge allows one address ~100 requests/second (`RATE_LIMIT_PER_MIN`, default 6,000/min); the clients of one scenario run
 * share a pacing budget (SCENARIO_MAX_RPS, default 80, 0 = unlimited) and retry a 429 after a short wait instead of failing.
 */
const MAX_RPS = Number(process.env.SCENARIO_MAX_RPS ?? 80);
let nextSlotAt = 0;
async function pace(): Promise<void> {
  if (!(MAX_RPS > 0)) return;
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + 1000 / MAX_RPS;
  if (at > now) await sleep(at - now);
}

/** A timeout or dropped connection that says which request it was (the bare "operation was aborted due to timeout" names nothing). */
function nameRequest(e: unknown, method: string, path: string): unknown {
  return e instanceof Error && !(e instanceof HttpError) && /aborted due to timeout|timed out|fetch failed|ECONN|socket/i.test(`${e.message} ${String((e as { cause?: unknown }).cause ?? '')}`)
    ? new Error(`${method} ${path}: ${e.message}${(e as { cause?: unknown }).cause ? ` (${String((e as { cause?: unknown }).cause)})` : ''}`, { cause: e })
    : e;
}

/** The edge says a component is restarting or busy (502/503/504), or the connection failed: worth another try (unless the caller asked to see exactly those statuses). */
function transientFailure(e: unknown, accepted: readonly number[] = []): boolean {
  if (e instanceof HttpError) return [502, 503, 504].includes(e.status) && !accepted.includes(e.status);
  return /fetch failed|ECONNRESET|ECONNREFUSED|socket|aborted due to timeout|timed out/i.test(`${(e as Error)?.message ?? e} ${String((e as { cause?: unknown })?.cause ?? '')}`);
}

export class Client extends Http {
  constructor(
    base: string,
    token: string | undefined,
    label: string,
    readonly fixedHeaders: Record<string, string> = {},
  ) {
    super(base, token, label);
  }
  override as(token: string, label = 'user'): Client {
    return new Client(this.base, token, label, this.fixedHeaders);
  }
  /**
   * Behaves like a patient browser: a 429 is retried after a short wait, and so is a 502/503/504 or a dropped connection (for up to 30 s)
   * - but only for a read, or for a write that carries its Idempotency-Key (repeating that is harmless by the platform's design).
   */
  override async req<T = any>(method: string, path: string, o: ReqOpts = {}): Promise<Res<T>> {
    const t0 = Date.now();
    let delay = 500;
    const repeatable = method === 'GET' || Object.keys(o.headers ?? {}).some((k) => k.toLowerCase() === 'idempotency-key');
    for (let attempt = 0; ; attempt++) {
      await pace();
      try {
        return await super.req<T>(method, path, { ...o, headers: { ...this.fixedHeaders, ...(o.headers ?? {}) } });
      } catch (e) {
        if (e instanceof HttpError && e.status === 429 && attempt < 12) {
          await sleep(1000 + attempt * 500);
          continue;
        }
        if (repeatable && transientFailure(e, o.ok) && Date.now() - t0 < 30_000) {
          await sleep(delay);
          delay = Math.min(Math.round(delay * 1.6), 4000);
          continue;
        }
        throw nameRequest(e, method, path);
      }
    }
  }

  /**
   * GET a binary resource (a PDF): status, headers and the exact bytes (the JSON-oriented `get` would decode them as text). Like a
   * person pressing the button again it retries what an overloaded or restarting edge answers (429, 502, 503, 504, a dropped
   * connection) for up to `patienceMs`; every failed attempt is listed in `retried` ("503:CARD_RESTORING", "502", "error:fetch failed"),
   * so a caller can tell a card that was served at once from one that needed help.
   */
  async getBytes(path: string, o: { headers?: Record<string, string>; timeoutMs?: number; patienceMs?: number } = {}): Promise<{ status: number; headers: Headers; bytes: Buffer; retried: string[] }> {
    const headers: Record<string, string> = { ...this.fixedHeaders, ...(o.headers ?? {}) };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const patience = o.patienceMs ?? 30_000;
    const t0 = Date.now();
    const retried: string[] = [];
    let delay = 300;
    for (;;) {
      try {
        const res = await fetch(this.base + path, { headers, signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
        const bytes = Buffer.from(await res.arrayBuffer());
        if (![429, 502, 503, 504].includes(res.status) || Date.now() - t0 > patience) return { status: res.status, headers: res.headers, bytes, retried };
        const code = (res.headers.get('content-type') ?? '').includes('json') ? (() => { try { return JSON.parse(bytes.toString('utf8'))?.error?.code; } catch { return undefined; } })() : undefined;
        retried.push(code ? `${res.status}:${code}` : String(res.status));
      } catch (e) {
        if (Date.now() - t0 > patience) throw e;
        retried.push(`error:${String((e as Error)?.message ?? e).slice(0, 40)}`);
      }
      await sleep(delay);
      delay = Math.min(Math.round(delay * 1.6), 3000);
    }
  }
}

/**
 * A client that waits out the failures a restarting component causes (502/503/504 from the edge, 429 from the per-address budget,
 * connection errors, timeouts) for up to 90 s: the setup of a scenario must not die because an unrelated replica restarted. Used by
 * the world helpers for calls that are safe to repeat (all of them are idempotent by the platform's design). Scenario assertions about
 * an outage use the plain `ctx.stack.admin`, which fails fast.
 */
class Patient extends Http {
  override async req<T = any>(method: string, path: string, o: ReqOpts = {}): Promise<Res<T>> {
    const t0 = Date.now();
    let delay = 400;
    for (;;) {
      try {
        return await super.req<T>(method, path, o);
      } catch (e) {
        const transient = e instanceof HttpError ? [429, 502, 503, 504].includes(e.status) : /fetch failed|ECONNRESET|ECONNREFUSED|socket|timeout|timed out|aborted/i.test(String(e));
        if (!transient || Date.now() - t0 > 90_000) throw nameRequest(e, method, path);
        await sleep(delay);
        delay = Math.min(Math.round(delay * 1.6), 4000);
      }
    }
  }
}
const patients = new WeakMap<object, Patient>();
const anonymousClients = new WeakMap<object, Patient>();
/** The patient admin client of this scenario's stack. */
export const adm = (ctx: ScenarioCtx): Http => {
  let p = patients.get(ctx.stack);
  if (!p) patients.set(ctx.stack, (p = new Patient(ctx.stack.base, ctx.stack.admin.token, 'admin')));
  return p;
};
/** The same patience for the public, unauthenticated endpoints (QR check, public lookups). */
export const anonymous = (ctx: ScenarioCtx): Http => {
  let p = anonymousClients.get(ctx.stack);
  if (!p) anonymousClients.set(ctx.stack, (p = new Patient(ctx.stack.base, undefined, 'anon')));
  return p;
};

/** A deterministic small PNG (so that a "new photo" really has different bytes). */
export function makePhoto(key: string | number): Buffer {
  const h = hash32(`photo:${key}`);
  const png = new PNG({ width: 24, height: 32 });
  const [r, g, b] = [(h >>> 0) & 255, (h >>> 8) & 255, (h >>> 16) & 255];
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const o = (y * png.width + x) * 4;
      const face = (x - 12) ** 2 + (y - 13) ** 2 < 49;
      png.data[o] = face ? 230 : r;
      png.data[o + 1] = face ? 190 : g;
      png.data[o + 2] = face ? 160 : b;
      png.data[o + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

const jsonDigest = (v: unknown): string => digestOf(v);

/* ======================================================================================== world state */

export interface ExamInfo {
  examId: string;
  name: string;
  examDate: string;
  shifts: Array<{ id: number; label: string; date: string; startTime: string; endTime: string }>;
  shiftIds: number[];
  opensAt: string;
  closesAt: string;
  feePaise: number;
  objectionFeePaise: number;
  questionsPerShift: number;
  /** instant the first shift starts (epoch ms) */
  firstShiftStartMs: number;
}

export interface Population {
  readonly examId: string;
  readonly seed: string;
  readonly startIndex: number;
  readonly count: number;
  readonly districts: string[];
  /** candidate id of applicant #i (i = global index, startIndex .. startIndex+count-1) */
  candidateId(i: number): string;
  /** roll number of applicant #i */
  rollNo(i: number): string;
  /** all candidate ids of this population, in roll-number order */
  ids(): string[];
}

export interface CentreSummary {
  centres: number;
  districts: number;
  totalCapacity: number;
  totalSeatsPerShift: number;
  groundSeatsPerShift: number;
  scribeSlotsPerShift: number;
  seatsPerShift: { min: number; max: number };
}

export interface World {
  exam?: ExamInfo;
  /** number of districts (first k of the 30) applicants and centres are drawn from */
  districts: number;
  populations: Population[];
  /** applicants seeded so far (the next seeding continues at this index) */
  seeded: number;
  centres?: CentreSummary;
  /** the exam clock was moved by a helper (its undo is registered once) */
  clockTouched: boolean;
}

const worlds = new WeakMap<ScenarioCtx, World>();

export function worldOf(ctx: ScenarioCtx): World {
  let w = worlds.get(ctx);
  if (!w) {
    w = { districts: ctx.pick({ tiny: 3, small: 5, medium: 10, large: 20, full: 30 }), populations: [], seeded: 0, clockTouched: false };
    worlds.set(ctx, w);
  }
  return w;
}

export const examOf = (ctx: ScenarioCtx): ExamInfo => {
  const e = worldOf(ctx).exam;
  if (!e) throw new Error('createExam(ctx) must run first');
  return e;
};

export const districtCodes = (k: number): string[] => DISTRICTS.slice(0, Math.max(1, Math.min(k, DISTRICTS.length))).map((d) => d.code);

/* ======================================================================================== exam */

export interface CreateExamOpts {
  name?: string;
  /** first exam day = exam clock's today + this many days (default 30) */
  examInDays?: number;
  /** explicit first exam day (YYYY-MM-DD); wins over examInDays */
  examDate?: string;
  /**
   * 'closed' (default): the application window closed yesterday and opened 3 weeks before, like in the weeks before the
   * admit cards; seeded applications are spread over it. 'open': open since yesterday, closes in two weeks (real applications).
   */
  window?: 'closed' | 'open' | { opensAt: string; closesAt: string };
  feePaise?: number;
  objectionFeePaise?: number;
  /** custom shifts (default: S1/S2 on the first day, S3 on the next) */
  shifts?: Array<{ id: number; label?: string; date: string; startTime: string; endTime: string }>;
  /** services to wait for until they know the exam (exam.created has been consumed); default allocation + payments */
  ready?: Array<'allocation' | 'payments'>;
}

/**
 * Creates the scenario's exam (id = ctx.examId): 3 shifts over 2 days, 150 questions per shift, options A-D, +1/-0.25/0,
 * ₹500 fee, ₹100 per objection, application window as requested. Resolves once the services that need the exam know it.
 */
export async function createExam(ctx: ScenarioCtx, opts: CreateExamOpts = {}): Promise<ExamInfo> {
  const { stack } = ctx;
  const nowMs = Date.parse((await stack.clock.get(ctx.examId)).now);
  const day = 86_400_000;
  const examDate = opts.examDate ?? istDate(nowMs + (opts.examInDays ?? 30) * day);
  const w = opts.window ?? 'closed';
  const window =
    typeof w === 'object' ? w : w === 'open' ? { opensAt: new Date(nowMs - day).toISOString(), closesAt: new Date(nowMs + 14 * day).toISOString() } : { opensAt: new Date(nowMs - 22 * day).toISOString(), closesAt: new Date(nowMs - day).toISOString() };
  const body = {
    id: ctx.examId,
    name: opts.name ?? `ParikshaHub scenario exam ${ctx.examId}`,
    shortName: `SCN-${ctx.examId.slice(0, 20)}`.toUpperCase(),
    examDate,
    ...(opts.shifts ? { shifts: opts.shifts } : {}),
    applicationOpensAt: window.opensAt,
    applicationClosesAt: window.closesAt,
    ...(opts.feePaise !== undefined ? { feePaise: opts.feePaise } : {}),
    ...(opts.objectionFeePaise !== undefined ? { objectionFeePaise: opts.objectionFeePaise } : {}),
  };
  let r: Res;
  try {
    r = await adm(ctx).post('/api/v1/exams', body);
  } catch (e) {
    // a retried request after a lost answer: the exam was created by the first attempt
    if (!(e instanceof HttpError && e.status === 409)) throw e;
    r = await adm(ctx).get(`/api/v1/exams/${ctx.examId}`);
  }
  const b = r.body;
  const info: ExamInfo = {
    examId: b.id,
    name: b.name,
    examDate: b.examDate,
    shifts: b.shifts,
    shiftIds: b.shifts.map((s: { id: number }) => s.id),
    opensAt: b.applicationOpensAt,
    closesAt: b.applicationClosesAt,
    feePaise: b.feePaise,
    objectionFeePaise: b.objectionFeePaise,
    questionsPerShift: b.questionsPerShift,
    firstShiftStartMs: Math.min(...b.shifts.map((s: { date: string; startTime: string }) => istMs(s.date, s.startTime))),
  };
  worldOf(ctx).exam = info;
  const ready = opts.ready ?? ['allocation', 'payments'];
  await until(
    `services learn about exam ${ctx.examId}`,
    async () => {
      if (ready.includes('allocation')) {
        const s = (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/allocation/summary`, { query: { centres: 'false' } })).body;
        if (!s.shifts?.length) return false;
      }
      if (ready.includes('payments')) {
        const p = await adm(ctx).get(`/api/v1/exams/${ctx.examId}/payments/policy`, { ok: [404] });
        if (p.status !== 200) return false;
      }
      return true;
    },
    { timeoutMs: 60_000, everyMs: 250 },
  );
  ctx.log(`exam ${ctx.examId}: ${info.shifts.length} shifts from ${info.examDate}, window ${info.opensAt.slice(0, 10)} .. ${info.closesAt.slice(0, 10)}`);
  return info;
}

/* ======================================================================================== seeded applicants */

export interface SeedOpts {
  /** share with accessibility needs (default 0.03: ground floor and/or scribe) */
  needsRate?: number;
  /** share claiming a fee waiver (default 0.08) */
  waiverRate?: number;
  /** districts the preferences are drawn from: the first k districts, or explicit codes (default: the world's district count) */
  districts?: number | string[];
  /** generator seed (default: drawn from ctx.rng, so it is a function of the scenario seed) */
  seed?: string;
  /** slice size per request (default 25,000) */
  slice?: number;
}

/**
 * Seeds `n` COMPLETE synthetic applicants through the applications seed endpoint (the documented demo back door: it bypasses
 * the payment flow). Candidate #i is `uuidv5(<examId>:cand:<i>)`, roll number `SG26` + (i + 1) zero-padded. Repeated calls
 * continue the numbering (second population = next indices). The result tells how to compute any candidate's id/roll without a
 * lookup. Needs rates are realistic by default: ~3% with a ground-floor and/or scribe need, ~8% claiming a fee waiver.
 */
export async function seedApplicants(ctx: ScenarioCtx, n: number, opts: SeedOpts = {}): Promise<Population> {
  const w = worldOf(ctx);
  const districts = Array.isArray(opts.districts) ? opts.districts : districtCodes(typeof opts.districts === 'number' ? opts.districts : w.districts);
  const seed = opts.seed ?? `w${ctx.rng.int(0, 2 ** 30)}`;
  const startIndex = w.seeded;
  const slice = opts.slice ?? 25_000;
  const needsRate = opts.needsRate ?? 0.03;
  const waiverRate = opts.waiverRate ?? 0.08;
  for (let done = 0; done < n; done += slice) {
    const count = Math.min(slice, n - done);
    await adm(ctx).post(
      `/api/v1/exams/${ctx.examId}/applications/seed`,
      { count, seed, startIndex: startIndex + done, needsRate, waiverRate, districts },
      { timeoutMs: 600_000 },
    );
    if (n > slice) ctx.log(`seeded ${done + count}/${n} applicants`);
  }
  const examId = ctx.examId;
  const pop: Population = {
    examId,
    seed,
    startIndex,
    count: n,
    districts,
    candidateId: (i) => uuidv5(`${examId}:cand:${i}`),
    rollNo: (i) => `SG26${String(i + 1).padStart(6, '0')}`,
    ids: () => Array.from({ length: n }, (_, k) => uuidv5(`${examId}:cand:${startIndex + k}`)),
  };
  w.populations.push(pop);
  w.seeded += n;
  w.districts = Math.max(w.districts, districts.length);
  ctx.log(`seeded ${n} applicants (seed ${seed}, ${districts.length} districts, needs ${needsRate}, waivers ${waiverRate})`);
  return pop;
}

export interface ApplicantRecord {
  candidateId: string;
  rollNo: string;
  name: string | null;
  dob: string | null;
  category: string | null;
  needs: { groundFloor: boolean; scribe: boolean };
  districtPrefs: string[];
  postPrefs: string[];
  submittedAt: string | null;
  status: string;
  feeStatus: string;
}

/** Every application with a roll number, in roll-number order (demo export of the applications service, 5,000 per page). */
export async function exportApplicants(ctx: ScenarioCtx): Promise<ApplicantRecord[]> {
  const out: ApplicantRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await adm(ctx).get(`/api/v1/exams/${ctx.examId}/applications/export`, { query: { limit: 5000, cursor } });
    out.push(...(r.body.items as ApplicantRecord[]));
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor as string;
  }
  return out;
}

/* ======================================================================================== candidates (tokens) */

/** Candidate clients (token + a distinct source address each) for candidates that exist in the exam. Minted by the admin in demo mode. */
export async function mintCandidates(ctx: ScenarioCtx, ids: readonly string[], opts: { ipOffset?: number } = {}): Promise<Map<string, Client>> {
  const out = new Map<string, Client>();
  const base = ctx.stack.base;
  const offset = opts.ipOffset ?? 0;
  for (let i = 0; i < ids.length; i += 2000) {
    const slice = ids.slice(i, i + 2000);
    const r = await adm(ctx).post('/api/v1/auth/mint', { candidateIds: slice }, { timeoutMs: 120_000 });
    slice.forEach((id, k) => out.set(id, new Client(base, (r.body.tokens as Record<string, string>)[id], `cand:${id.slice(0, 8)}`, { 'x-forwarded-for': ipFor(offset + i + k + 1) })));
  }
  return out;
}

export async function mintCandidate(ctx: ScenarioCtx, id: string, ipIndex = 1): Promise<Client> {
  return (await mintCandidates(ctx, [id], { ipOffset: ipIndex - 1 })).get(id)!;
}

/* ======================================================================================== real applications (the candidate's own flow) */

export interface RealApplicant {
  index: number;
  candidateId: string;
  rollNo: string;
  name: string;
  http: Client;
  profile: Record<string, unknown>;
}

export interface ApplyOpts {
  needs?: { groundFloor: boolean; scribe: boolean };
  waiverClaim?: { category: 'BPL' | 'PWD' | 'EX_SERVICEMAN'; certificateNo: string };
  districtPrefs?: string[];
  /** stop before submitting (draft only) */
  submit?: boolean;
}

/**
 * One candidate applies the way a person does: sign in (demo-minted token for a fresh candidate id), save the draft profile,
 * upload a photo, submit -> roll number. The exam's window must be open (createExam({ window: 'open' })).
 */
export async function applyCandidate(ctx: ScenarioCtx, index: number, opts: ApplyOpts = {}): Promise<RealApplicant> {
  const examId = ctx.examId;
  const candidateId = uuidv5(`${examId}:real:${index}`);
  const http = await mintCandidate(ctx, candidateId, 100_000 + index);
  const rng = ctx.rng;
  const dob = `${rng.int(1995, 2004)}-${String(rng.int(1, 12)).padStart(2, '0')}-${String(rng.int(1, 28)).padStart(2, '0')}`;
  const name = `Applicant ${String(index).padStart(5, '0')}`;
  const prefs = opts.districtPrefs ?? districtCodes(Math.max(3, worldOf(ctx).districts)).slice(0, 3);
  const profile = {
    name,
    dob,
    phone: `9${String(rng.int(0, 999_999_999)).padStart(9, '0')}`,
    email: `real${index}@example.test`,
    category: rng.pick(['GEN', 'OBC', 'SC', 'ST', 'EWS'] as const),
    needs: opts.needs ?? { groundFloor: false, scribe: false },
    districtPrefs: prefs,
    postPrefs: ['dept-01-P1'],
    ...(opts.waiverClaim ? { waiverClaim: opts.waiverClaim } : {}),
  };
  await http.put(`/api/v1/exams/${examId}/applications/me`, profile);
  await http.put(`/api/v1/exams/${examId}/applications/me/photo`, undefined, { raw: makePhoto(`${examId}:${index}:1`), headers: { 'content-type': 'image/png' } });
  let rollNo = '';
  if (opts.submit !== false) rollNo = (await http.post(`/api/v1/exams/${examId}/applications/me/submit`, {})).body.rollNo as string;
  return { index, candidateId, rollNo, name, http, profile };
}

export async function applyCandidates(ctx: ScenarioCtx, n: number, opts: ApplyOpts & { startIndex?: number; concurrency?: number } = {}): Promise<RealApplicant[]> {
  const start = opts.startIndex ?? 0;
  return mapPool(Array.from({ length: n }, (_, i) => start + i), opts.concurrency ?? 8, (i) => applyCandidate(ctx, i, opts));
}

/* ======================================================================================== payments */

export interface PaymentIntentView {
  id: string;
  purpose: string;
  status: string;
  amountPaise: number;
  orderId: string | null;
  checkoutUrl: string | null;
  attempt?: number;
}

export interface FeeAttempt {
  /** HTTP status of POST fee: 201 created, 200 existing, 202 pending verification (gateway timed out) */
  httpStatus: number;
  intent: PaymentIntentView;
  message?: string;
}

/** The candidate clicks "pay fee" (a fresh Idempotency-Key per click, like a browser retrying). */
export async function clickPayFee(who: { http: Http }, examId: string, idempotencyKey: string = uuid()): Promise<FeeAttempt> {
  const r = await who.http.post(`/api/v1/exams/${examId}/payments/fee`, {}, { headers: { 'idempotency-key': idempotencyKey } });
  return { httpStatus: r.status, intent: r.body.intent as PaymentIntentView, message: r.body.message as string | undefined };
}

/** At the bank: the customer pays (or the payment fails). The demo route is what the checkout page calls. */
export async function payAtBank(ctx: ScenarioCtx, orderId: string, outcome: 'success' | 'fail' = 'success'): Promise<Res> {
  return ctx.stack.anon.post(`/api/v1/demo/pay/${encodeURIComponent(orderId)}`, { outcome }, { ok: [404, 409] });
}

/** The candidate's own view of their payments (obligations, intents, ledger lines, refunds). */
export async function paymentsOf(who: { http: Http }, examId: string): Promise<any> {
  return (await who.http.get(`/api/v1/exams/${examId}/payments/me`)).body;
}

/** Finance's ledger lines of one candidate. */
export async function ledgerOf(ctx: ScenarioCtx, candidateId: string): Promise<Array<{ kind: string; amountPaise: number; intentId: string | null; ref: string; purpose: string; reason: string | null }>> {
  const out: any[] = [];
  let cursor: number | undefined;
  for (;;) {
    const r = await adm(ctx).get(`/api/v1/exams/${ctx.examId}/payments/ledger`, { query: { candidateId, limit: 1000, cursor } });
    out.push(...r.body.entries);
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor;
  }
  return out;
}

/** What the simulated bank really did for a receipt (= payment intent id): the independent ground truth. */
export async function gatewayTruth(ctx: ScenarioCtx, receipt: string): Promise<{ orders: string[]; captures: number; capturedPaise: number; refundedPaise: number }> {
  const stats = await ctx.stack.sim('payment-gateway').stats();
  return stats.receipts?.[receipt] ?? { orders: [], captures: 0, capturedPaise: 0, refundedPaise: 0 };
}

export interface PayResult {
  candidateId: string;
  intentId: string;
  status: string;
  orderId: string | null;
  httpStatus: number;
  paid: boolean;
}

/**
 * Drives many applicants through "click pay -> pay at the bank". With `pay: false` only the intents are created.
 * Callbacks are the simulator's business (delivered to the payments webhook on the exam clock). Waits for the order to exist
 * (a gateway timeout answers 202 PENDING; the platform recovers the order on its own) before paying at the bank.
 */
export async function payFees(ctx: ScenarioCtx, who: readonly RealApplicant[], opts: { outcome?: 'success' | 'fail'; pay?: boolean; concurrency?: number; orderTimeoutMs?: number } = {}): Promise<PayResult[]> {
  const examId = ctx.examId;
  return mapPool(who, opts.concurrency ?? 8, async (a) => {
    const first = await clickPayFee(a, examId);
    let intent = first.intent;
    if (opts.pay !== false && !intent.orderId) {
      intent = await until(
        `order of ${a.rollNo} exists`,
        async () => {
          const me = await paymentsOf(a, examId);
          return (me.intents as PaymentIntentView[]).find((i) => i.id === first.intent.id && i.orderId) ?? false;
        },
        { timeoutMs: opts.orderTimeoutMs ?? 60_000, everyMs: 300 },
      );
    }
    let paid = false;
    if (opts.pay !== false && intent.orderId) paid = (await payAtBank(ctx, intent.orderId, opts.outcome ?? 'success')).status === 200;
    return { candidateId: a.candidateId, intentId: intent.id, status: intent.status, orderId: intent.orderId, httpStatus: first.httpStatus, paid };
  });
}

/** Waits until the candidate's application is COMPLETE (fee captured or waived and the application service reacted). */
export async function waitApplicationComplete(who: { http: Http }, examId: string, timeoutMs = 60_000): Promise<any> {
  return until(
    'application COMPLETE',
    async () => {
      const a = (await who.http.get(`/api/v1/exams/${examId}/applications/me`)).body;
      return a.status === 'COMPLETE' ? a : false;
    },
    { timeoutMs, everyMs: 300 },
  );
}

/* ======================================================================================== centres and allocation */

export interface CentreOpts {
  /** number of centres (default by scale: 8 / 16 / 60 / 200 / 450) */
  centres?: number;
  /** number of districts (default: the world's, by scale 3 / 5 / 10 / 20 / 30) */
  districts?: number;
  /** seats per shift before scaling to the population (shape only; defaults are the brief's 200..1,200) */
  minSeats?: number;
  maxSeats?: number;
  /** size the total capacity to ~1.06 x this many candidates (default: every applicant seeded so far) */
  targetCandidates?: number;
  seed?: string;
}

/**
 * 450-centre shaped data scaled down: the same generator the demo uses, capacity ~1.06 x the population (tight, like the real
 * 9 lakh candidates vs ~9.4 lakh seats), 4-8% ground-floor seats and 2-4% scribe units per slot, centres spread over the districts
 * the applicants were seeded for. At `full` this is the 450 centres / 30 districts / 200..1,200 seats of the brief.
 */
export async function generateCentres(ctx: ScenarioCtx, opts: CentreOpts = {}): Promise<CentreSummary> {
  const w = worldOf(ctx);
  const body = {
    seed: opts.seed ?? `c${ctx.rng.int(0, 2 ** 30)}`,
    centres: opts.centres ?? ctx.pick({ tiny: 8, small: 16, medium: 60, large: 200, full: 450 }),
    districts: opts.districts ?? w.districts,
    minSeats: opts.minSeats ?? 200,
    maxSeats: opts.maxSeats ?? 1200,
    targetCandidates: opts.targetCandidates ?? Math.max(1, w.seeded),
  };
  const r = await adm(ctx).post(`/api/v1/exams/${ctx.examId}/allocation/centres/generate`, body, { timeoutMs: 120_000 });
  const s = r.body;
  const summary: CentreSummary = {
    centres: s.centres,
    districts: s.districts,
    totalCapacity: s.totalCapacity,
    totalSeatsPerShift: s.totalSeatsPerShift,
    groundSeatsPerShift: s.groundSeatsPerShift,
    scribeSlotsPerShift: s.scribeSlotsPerShift,
    seatsPerShift: s.seatsPerShift,
  };
  w.centres = summary;
  ctx.log(`${summary.centres} centres in ${summary.districts} districts, capacity ${summary.totalCapacity} for ${body.targetCandidates} candidates`);
  return summary;
}

export interface CentreRecord {
  centreId: string;
  name: string;
  district: string;
  address: string;
  status: string;
  seatsPerShift: number;
  groundSeats: number;
  scribeSlots: number;
  shifts: Array<{ shift: number; capacity: number; groundCapacity: number; scribeCapacity: number; assigned: number; groundAssigned: number; scribeAssigned: number }>;
}

export async function exportCentres(ctx: ScenarioCtx): Promise<CentreRecord[]> {
  return (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/allocation/centres`, { query: { limit: 5000 } })).body.items as CentreRecord[];
}

export interface AssignmentRecord {
  candidateId: string;
  rollNo: string;
  centreId: string;
  shift: number;
  seatNo: number;
  ground: boolean;
  scribe: boolean;
  fallback: boolean;
  assignmentVersion: number;
  runId: string;
}

/** Every assignment (controller view), paged by candidate id 5,000 at a time. */
export async function exportAssignments(ctx: ScenarioCtx, filter: { centreId?: string; shift?: number } = {}): Promise<AssignmentRecord[]> {
  const out: AssignmentRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await adm(ctx).get(`/api/v1/exams/${ctx.examId}/allocation/assignments`, { query: { limit: 5000, cursor, ...filter } });
    out.push(...(r.body.items as AssignmentRecord[]));
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor as string;
  }
  return out;
}

/** Ids of the applicants the allocation service reports as unseated (capacity or accessibility), paged. */
export async function exportUnallocated(ctx: ScenarioCtx): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await adm(ctx).get(`/api/v1/exams/${ctx.examId}/allocation/unallocated`, { query: { limit: 5000, cursor } });
    out.push(...(r.body.items as Array<{ candidateId: string }>).map((i) => i.candidateId));
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor as string;
  }
  return out;
}

/* what the independent oracle (oracle-allocation.ts) needs, from what the platform exports */
export const toOracleApplicant = (a: ApplicantRecord): OracleApplicant => ({ candidateId: a.candidateId, rollNo: a.rollNo, submittedAt: a.submittedAt ?? '', prefs: a.districtPrefs, groundFloor: a.needs.groundFloor, scribe: a.needs.scribe });
export const toOracleCentre = (c: CentreRecord): OracleCentre => ({ centreId: c.centreId, district: c.district, status: c.status, seatsPerShift: c.seatsPerShift, groundSeats: c.groundSeats, scribeSlots: c.scribeSlots });
export const toOracleSeat = (s: AssignmentRecord): OracleSeat & { assignmentVersion: number } => ({ candidateId: s.candidateId, centreId: s.centreId, shift: s.shift, seatNo: s.seatNo, ground: s.ground, scribe: s.scribe, fallback: s.fallback, assignmentVersion: s.assignmentVersion });

/** The digest the allocation service publishes for a list of assignments, computed independently from the exported rows. */
export function assignmentsDigest(rows: ReadonlyArray<Pick<AssignmentRecord, 'candidateId' | 'centreId' | 'shift' | 'seatNo'>>): string {
  const tuples = rows.map((r) => [r.candidateId, r.centreId, r.shift, r.seatNo] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return jsonDigest(tuples);
}

export interface AllocationRun {
  runId: string;
  kind: string;
  state: string;
  outcome: string | null;
  inputDigest: string | null;
  outputDigest: string | null;
  stats: Record<string, any>;
  error: string | null;
  /** server-side duration of the run (ms) */
  durationMs: number | null;
  /** client-side wall time from request to completion (ms) */
  wallMs: number;
  raw: any;
}

export interface AllocationOpts {
  kind?: 'FULL' | 'TOPUP';
  seed?: string;
  replace?: boolean;
  /** applicants that must have reached the allocation service before the run starts (default: all seeded) */
  expectApplicants?: number;
  timeoutMs?: number;
  /** accept a run that ends FAILED (default: throw) */
  allowFailure?: boolean;
}

/** Waits until the allocation service has ingested `expected` active applicants (events are asynchronous). */
export async function waitForApplicants(ctx: ScenarioCtx, expected: number, timeoutMs?: number): Promise<number> {
  const limit = timeoutMs ?? Math.max(120_000, expected * 2);
  return until(
    `allocation ingested ${expected} applicants`,
    async () => {
      const s = (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/allocation/summary`, { query: { centres: 'false' } })).body;
      return s.applicants.active >= expected ? (s.applicants.active as number) : false;
    },
    { timeoutMs: limit, everyMs: expected > 20_000 ? 2000 : 500 },
  );
}

/** Starts an allocation run and waits for it. FULL by default; waits for the applicants to have been ingested first. */
export async function runAllocation(ctx: ScenarioCtx, opts: AllocationOpts = {}): Promise<AllocationRun> {
  const expected = opts.expectApplicants ?? worldOf(ctx).seeded;
  if (expected > 0) await waitForApplicants(ctx, expected);
  const t0 = Date.now();
  const kind = opts.kind ?? 'FULL';
  const start = (await adm(ctx).post(`/api/v1/exams/${ctx.examId}/allocation/runs`, { kind, seed: opts.seed ?? 'ssrb', replace: opts.replace ?? false })).body as { runId: string };
  const run = await until(
    `allocation run ${start.runId} finishes`,
    async () => {
      const r = (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/allocation/runs/${start.runId}`)).body;
      return r.state === 'COMPLETED' || r.state === 'FAILED' ? r : false;
    },
    { timeoutMs: opts.timeoutMs ?? Math.max(180_000, expected * 5), everyMs: expected > 20_000 ? 1000 : 300 },
  );
  const out: AllocationRun = {
    runId: run.runId,
    kind: run.kind,
    state: run.state,
    outcome: run.outcome ?? null,
    inputDigest: run.inputDigest ?? null,
    outputDigest: run.outputDigest ?? null,
    stats: run.stats ?? {},
    error: run.error ?? null,
    durationMs: run.durationMs ?? null,
    wallMs: Date.now() - t0,
    raw: run,
  };
  if (out.state === 'FAILED' && !opts.allowFailure) throw new Error(`allocation run ${out.runId} failed: ${JSON.stringify(out.error)}`);
  ctx.log(`allocation ${kind} ${out.outcome ?? out.state}: ${out.stats.assigned ?? '?'} seated in ${out.durationMs ?? '?'} ms (wall ${out.wallMs} ms)`);
  return out;
}

/* ======================================================================================== admit cards */

export interface CardRunView {
  runId: string;
  state: 'PLANNING' | 'RUNNING' | 'COMPLETED';
  planned: number;
  total: number;
  done: number;
  failed: number;
  pending: number;
  ratePerSec: number;
  avgRatePerSec: number;
  createdAt: string;
  completedAt: string | null;
  durationMs: number | null;
}

export async function cardRun(ctx: ScenarioCtx, runId: string): Promise<CardRunView> {
  return (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/cards/runs/${runId}`)).body as CardRunView;
}

export interface CardVersionView {
  version: number;
  status: 'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN';
  token: string;
  runId: string | null;
  ordinal: number | null;
  urgent: boolean;
  seat: { centreId: string; shift: number; seatNo: number; ground: boolean; scribe: boolean; assignmentVersion: number };
  photoVersion: number;
  objectKey: string;
  sizeBytes: number | null;
  issuedAt: string | null;
  invalidatedAt: string | null;
  reason: string | null;
  parkedFailed: boolean;
}

/** The helpdesk/controller view of one candidate's cards: every version with token, status, seat snapshot, photo version. */
export async function cardHistory(ctx: ScenarioCtx, candidateId: string): Promise<{ candidateId: string; liveVersion: number | null; versions: CardVersionView[]; seat: any; candidate: any }> {
  return (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/cards/candidates/${candidateId}`)).body;
}

/** What the public QR check says about a token (no authentication; the body carries no personal data). Waits out a restarting edge. */
export async function verifyToken(ctx: ScenarioCtx, token: string): Promise<{ valid: boolean; status: string; cardVersion?: number; reason?: string; invalidatedAt?: string; centre?: { name: string; district: string }; shift?: { label: string; date: string; startTime: string } }> {
  return (await anonymous(ctx).get(`/api/v1/verify/${encodeURIComponent(token)}`)).body;
}

/** The lookup read model's own counts (cards by state, runs, ...): independent of the admit card service. */
export async function readModelStatus(ctx: ScenarioCtx): Promise<any> {
  return (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/readmodel/status`)).body;
}

export async function cardSummary(ctx: ScenarioCtx): Promise<{
  cards: Record<'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN', number>;
  live: number;
  queued: { waiting: number; parkedFailed: number; urgentWaiting: number };
  runs: { open: number; total: number };
}> {
  return (await adm(ctx).get(`/api/v1/exams/${ctx.examId}/cards/summary`)).body;
}

/**
 * Waits until the admit card service has applied every `application.completed` and `seat.assigned` batch of this exam (events are
 * asynchronous), so that a release plans every card at once. It reads the batches from the ledger and checks the LAST candidate of
 * each batch in the admit card service: a batch is applied atomically (one transaction per message), so one member present
 * means the whole batch is - no reliance on broker statistics, and exact however the messages were interleaved.
 * `expectSeated` is the number of seated candidates the ledger must show before it is believed; `afterSeq` ignores older events.
 */
export async function waitForCardInputs(ctx: ScenarioCtx, o: { expectSeated: number; afterSeq?: number; timeoutMs?: number }): Promise<void> {
  const timeout = o.timeoutMs ?? Math.max(120_000, o.expectSeated * 5);
  await until(
    'admit card service has applied every candidate and seat batch',
    async () => {
      const completed: Array<{ candidateId: string }> = [];
      const seated: Array<{ candidateId: string; assignmentVersion: number; centreId: string; seatNo: number }> = [];
      let seatedItems = 0;
      await forEachHistoryEvent(
        ctx,
        ['application.completed', 'seat.assigned'],
        (e) => {
          const items = e.payload.items as Array<{ candidateId: string; assignmentVersion?: number; centreId?: string; seatNo?: number }>;
          if (!items?.length) return;
          const last = items[items.length - 1]!;
          if (e.type === 'application.completed') completed.push({ candidateId: last.candidateId });
          else {
            seatedItems += items.length;
            seated.push({ candidateId: last.candidateId, assignmentVersion: last.assignmentVersion!, centreId: last.centreId!, seatNo: last.seatNo! });
          }
        },
        { afterSeq: o.afterSeq },
      );
      if (seatedItems < o.expectSeated) return false; // the ledger itself has not caught up yet
      const checks = await mapPool([...completed.map((c) => ({ ...c, seat: null as null | (typeof seated)[number] })), ...seated.map((s) => ({ candidateId: s.candidateId, seat: s }))], 16, async (c) => {
        const r = await adm(ctx).get(`/api/v1/exams/${ctx.examId}/cards/candidates/${c.candidateId}`, { ok: [404] });
        if (r.status !== 200) return false;
        if (!c.seat) return r.body.candidate !== null;
        return r.body.seat !== null && r.body.seat.assignmentVersion >= c.seat.assignmentVersion;
      });
      return checks.every(Boolean);
    },
    { timeoutMs: timeout, everyMs: 500 },
  );
}

/**
 * The broker's management numbers lag by a few seconds, so "quiet" means: nothing ready or unacked in two readings spaced
 * long enough for the statistics to refresh.
 */
export async function waitQueueQuiet(ctx: ScenarioCtx, queueNames: readonly string[], timeoutMs = 120_000): Promise<void> {
  let quietSince = 0;
  await until(
    `queues quiet: ${queueNames.join(', ')}`,
    async () => {
      const q = await ctx.stack.queues();
      const busy = q.queues.filter((x) => queueNames.includes(x.name) && x.ready + x.unacked > 0);
      if (busy.length > 0) {
        quietSince = 0;
        return false;
      }
      if (quietSince === 0) quietSince = Date.now();
      return Date.now() - quietSince >= 5500;
    },
    { timeoutMs, everyMs: 1000 },
  );
}

/** Releases the admit cards of the exam (bulk run) and returns its run id. Retries while the service has not yet received exam.created. */
export async function releaseCards(ctx: ScenarioCtx): Promise<{ runId: string; alreadyPlanning: boolean }> {
  return until(
    'release admit cards',
    async () => {
      const r = await ctx.stack.admin.post(`/api/v1/exams/${ctx.examId}/cards/release`, {}, { ok: [409, 502, 503] });
      return r.status === 202 ? (r.body as { runId: string; alreadyPlanning: boolean }) : false;
    },
    { timeoutMs: 120_000, everyMs: 500 },
  );
}

/** Waits for the card run to finish and for `expected` cards to be ISSUED. Logs progress. */
export async function waitForCards(ctx: ScenarioCtx, o: { runId?: string; expected: number; timeoutMs?: number }): Promise<CardRunView | undefined> {
  const timeout = o.timeoutMs ?? Math.max(240_000, o.expected * 120);
  let lastLog = 0;
  let seen = '';
  try {
    await until(
      `${o.expected} admit cards ISSUED`,
      async () => {
        const s = await cardSummary(ctx);
        seen = `${s.cards.ISSUED} issued, ${s.cards.QUEUED} queued, ${s.queued.parkedFailed} parked failed, ${s.runs.open} run(s) still open`;
        if (Date.now() - lastLog > 5000) {
          lastLog = Date.now();
          ctx.log(`cards issued ${s.cards.ISSUED}/${o.expected} (queued ${s.cards.QUEUED})`);
        }
        return s.cards.ISSUED >= o.expected && s.cards.QUEUED === 0 ? s : false;
      },
      { timeoutMs: timeout, everyMs: 500 },
    );
  } catch (e) {
    throw new Error(`${errMsg(e)} (last seen: ${seen || 'nothing'})`, { cause: e });
  }
  if (!o.runId) return undefined;
  return until(
    `card run ${o.runId} completes`,
    async () => {
      const r = await cardRun(ctx, o.runId!);
      return r.state === 'COMPLETED' ? r : false;
    },
    { timeoutMs: 60_000, everyMs: 300 },
  );
}

/* ======================================================================================== notifications (platform inbox + vendor ground truth) */

/** The notification the platform keeps for "admit card version v of this candidate" (the documented dedupe key is `card:<candidate>:v<n>`). */
export const cardNoticeId = (candidateId: string, version: number): string => uuidv5(`notif:card:${candidateId}:v${version}`);

export interface InboxNotice {
  id: string;
  kind: string;
  text: string;
  state: 'PENDING' | 'REACHED' | string;
  createdAt: string;
  reachedAt: string | null;
  reachedChannel: 'SMS' | 'WHATSAPP' | 'INAPP' | null;
  channels: Array<{ channel: 'SMS' | 'WHATSAPP' | 'INAPP'; state: string; sentAt: string | null; receiptAt: string | null }>;
}

/** The candidate's own in-app inbox: every notification addressed to them with the channels tried so far. */
export async function inboxOf(who: Http, examId: string): Promise<InboxNotice[]> {
  return (await who.get(`/api/v1/exams/${examId}/notifications/me`, { query: { limit: 200 } })).body.notifications as InboxNotice[];
}

/**
 * Client references (`<notification id>:<channel>`) of the messages a vendor simulator REALLY delivered to one phone number: the
 * ground truth of "who was reached", independent of what the platform believes. Silently dropped messages are not in it.
 */
export async function vendorDelivered(ctx: ScenarioCtx, vendor: 'sms-vendor' | 'whatsapp-vendor', phone: string): Promise<string[]> {
  const r = await ctx.stack.sim(vendor).get(`/_delivered/${encodeURIComponent(phone)}`);
  return (r.messages as Array<{ clientRef: string }>).map((m) => m.clientRef);
}

/* ======================================================================================== simulators, clock, chaos */

/** What the simulators do when nobody is injecting faults: restored (key by key) after a scenario touched them. */
export const SIM_DEFAULTS: Partial<Record<SimulatorName, Record<string, unknown>>> = {
  'payment-gateway': {
    createTimeoutCount: 0,
    createTimeoutMs: 8_000,
    createFailCount: 0,
    callbacksPerCapture: 1,
    duplicateDelaySec: 3_600,
    dropFirstCallback: false,
    statusLagSec: 0,
    statusDisagree: 'none',
    doubleCapture: false,
    refundTimeoutCount: 0,
    refundFailCount: 0,
    refundPendingSec: 0,
    latencyMs: 0,
    orderTtlSec: 86_400,
  },
  'sms-vendor': { dropRate: 0.02, failReceiptRate: 0, rateLimitPerSec: 100, outage: false, timeoutAfterAcceptCount: 0, failNextCount: 0, failStatus: 503, latencyMs: 0, dlrDelayMs: 300, dlrDelayJitterMs: 1700, dlrEnabled: true, seed: 'sms-sim', costPerMessagePaise: 18 },
  'whatsapp-vendor': { dropRate: 0.001, rateLimitPerSec: 500, outage: false, timeoutAfterAcceptCount: 0, failNextCount: 0, failStatus: 503, latencyMs: 0, dlrDelayMs: 3_000, dlrDelayJitterMs: 17_000, dlrEnabled: true },
};

/**
 * Sets simulator switches and registers the undo. The undo puts the keys you touched back to the simulator's defaults
 * (SIM_DEFAULTS; for a simulator without a table, to the values found before). It never calls `_reset`: simulators are shared, and
 * forgetting every order/message would destroy what a scenario running next to you still needs.
 */
export async function setSim(ctx: ScenarioCtx, name: SimulatorName, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sim = ctx.stack.sim(name);
  const before = (await sim.control()) as Record<string, unknown>;
  const defaults = SIM_DEFAULTS[name];
  const restore: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) restore[k] = defaults && k in defaults ? defaults[k] : before[k];
  ctx.onCleanup(async () => void (await sim.configure(restore)));
  return (await sim.configure(patch)) as Record<string, unknown>;
}

function undoClockOnce(ctx: ScenarioCtx): void {
  const w = worldOf(ctx);
  if (w.clockTouched) return;
  w.clockTouched = true;
  ctx.onCleanup(async () => void (await ctx.stack.clock.reset(ctx.examId)));
}

/** Moves this scenario's exam clock forward (everything that is scheduled "on the exam clock" - callbacks, retries, windows - follows). */
export async function advanceExamClock(ctx: ScenarioCtx, seconds: number): Promise<void> {
  undoClockOnce(ctx);
  await ctx.stack.clock.advance(ctx.examId, seconds);
}

/** Sets the exam clock to an instant (ISO-8601). */
export async function setExamClock(ctx: ScenarioCtx, iso: string): Promise<void> {
  undoClockOnce(ctx);
  await ctx.stack.clock.setTo(ctx.examId, iso);
}

export interface ComponentHealth {
  name: string;
  ok: boolean;
  kind?: string;
  error?: string;
}

/** Health of every component as seen by the gateway (services, worker deployments, simulators). */
export async function componentHealth(ctx: ScenarioCtx): Promise<ComponentHealth[]> {
  return (await ctx.stack.admin.get('/api/v1/ops/services')).body.services as ComponentHealth[];
}

/** Waits until a component answers its health check again (the supervisor / compose restarts a killed one). */
export async function waitComponentUp(ctx: ScenarioCtx, name: string, timeoutMs = 120_000): Promise<void> {
  await until(
    `${name} is up`,
    async () => {
      const c = (await componentHealth(ctx)).find((x) => x.name === name);
      return c?.ok ? true : false;
    },
    { timeoutMs, everyMs: 500 },
  );
}

/** Waits until a component does NOT answer (it was killed). Returns false when it never went down within the timeout. */
export async function waitComponentDown(ctx: ScenarioCtx, name: string, timeoutMs = 15_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const c = (await componentHealth(ctx).catch(() => [])).find((x) => x.name === name);
    if (c && !c.ok) return true;
    await sleep(200);
  }
  return false;
}

/** The process instance (`name@host:pid`) answering for a component: it changes when the component was killed and restarted. */
export async function componentInstance(ctx: ScenarioCtx, name: string): Promise<string | undefined> {
  const r = await ctx.stack.admin.get('/api/v1/ops/services');
  return (r.body.services as Array<{ name: string; instance?: string }>).find((s) => s.name === name)?.instance;
}

/**
 * Waits until a killed component answers again as a NEW process (instance differs from `oldInstance`). Gives up early with
 * `false` when `unless` says there is no point in waiting (e.g. the work finished before the kill landed).
 */
export async function waitRestarted(ctx: ScenarioCtx, name: string, oldInstance: string | undefined, o: { timeoutMs?: number; unless?: () => Promise<boolean> } = {}): Promise<boolean> {
  const t0 = Date.now();
  const timeout = o.timeoutMs ?? 90_000;
  for (;;) {
    const inst = await componentInstance(ctx, name).catch(() => undefined);
    if (inst && inst !== oldInstance) return true;
    if (o.unless && (await o.unless().catch(() => false))) return false;
    if (Date.now() - t0 > timeout) return false;
    await sleep(250);
  }
}

/** Every event of the given types of this exam, in history order (the ledger's replay API, 2,000 per page). */
export async function historyEvents(ctx: ScenarioCtx, types: readonly string[], o: { afterSeq?: number } = {}): Promise<Array<{ seq: number; id: string; type: string; occurredAt: string; payload: any }>> {
  const out: Array<{ seq: number; id: string; type: string; occurredAt: string; payload: any }> = [];
  await forEachHistoryEvent(ctx, types, (e) => void out.push(e), o);
  return out;
}

/** Streams the ledger's events of this exam in order without holding them all (a 900,000-card run has ~2,000 `card.issued` events of up to 500 items). */
export async function forEachHistoryEvent(ctx: ScenarioCtx, types: readonly string[], fn: (e: { seq: number; id: string; type: string; occurredAt: string; payload: any }) => void, o: { afterSeq?: number } = {}): Promise<number> {
  let after = o.afterSeq ?? 0;
  let count = 0;
  for (;;) {
    const r = await adm(ctx).get('/api/v1/history/events', { query: { examId: ctx.examId, types: types.join(','), afterSeq: after, limit: 2000 }, timeoutMs: 120_000 });
    const events = r.body.events as Array<{ seq: number; id: string; type: string; occurredAt: string; payload: any }>;
    for (const e of events) fn(e);
    count += events.length;
    if (events.length < 2000) break;
    after = r.body.nextAfterSeq as number;
  }
  return count;
}

/**
 * One cheap look at a worker process: its own chaos endpoint answers (no fan-out to every service, unlike `componentInstance`), with the
 * instance id of the process, how many messages it has handled while armed (the kernel counter is cumulative: arm relative to it) and its state.
 */
export async function chaosState(ctx: ScenarioCtx, target: string): Promise<{ instance?: string; handled: number; crashAfter: number | null; paused: boolean }> {
  return (await ctx.stack.chaos.call(target, 'state')) as { instance?: string; handled: number; crashAfter: number | null; paused: boolean };
}

/**
 * SIGKILL `target` after `n` more handled messages. The kernel's crash counter is cumulative, so the threshold is
 * relative to what the process has already handled. Registers a disarm for the cleanup.
 */
export async function crashAfterMessages(ctx: ScenarioCtx, target: string, n: number, where: 'before-handler' | 'after-handler' = 'after-handler'): Promise<void> {
  const s = await chaosState(ctx, target);
  await ctx.stack.chaos.crashAfter(target, s.handled + n, where);
  ctx.onCleanup(async () => void (await ctx.stack.chaos.call(target, 'disarm').catch(() => undefined)));
}

/** Pauses a component (it behaves like a stopped service) and registers the resume. */
export async function pauseComponent(ctx: ScenarioCtx, target: string): Promise<void> {
  await ctx.stack.chaos.pause(target);
  ctx.onCleanup(async () => void (await ctx.stack.chaos.resume(target).catch(() => undefined)));
}

/* ======================================================================================== composite builders */

export interface SeatedWorld {
  exam: ExamInfo;
  pop: Population;
  centres: CentreSummary;
  allocation: AllocationRun;
}

/**
 * The common starting point of the post-allocation scenarios: an exam, `n` seeded applicants, centres sized for them and one FULL
 * allocation (so seat.assigned events exist). With `forCards` it also waits until the admit card service holds every sampled
 * candidate with a seat, so a release plans everyone.
 */
export async function buildSeatedWorld(ctx: ScenarioCtx, n: number, opts: { needsRate?: number; waiverRate?: number; exam?: CreateExamOpts; centres?: CentreOpts; forCards?: boolean } = {}): Promise<SeatedWorld> {
  const exam = await createExam(ctx, opts.exam);
  const pop = await seedApplicants(ctx, n, { needsRate: opts.needsRate, waiverRate: opts.waiverRate });
  const centres = await generateCentres(ctx, opts.centres);
  const allocation = await runAllocation(ctx, { expectApplicants: n });
  if (opts.forCards) await waitForCardInputs(ctx, { expectSeated: n });
  return { exam, pop, centres, allocation };
}

/* ======================================================================================== misc */

export { HttpError, errMsg };
