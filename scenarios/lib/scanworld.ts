/**
 * scanworld: the world the scanning / scoring / objection scenarios (7, 8, 9, 10, 11, 15, 16) run in.
 *
 * Everything here goes through the PUBLIC interfaces of the platform (gateway routes, the simulators' control
 * planes, the ops API). Nothing reads a service database. The pieces:
 *
 *   world       an exam with 3 shifts x 150 questions, applicants with roll numbers and SEATS (created by the real
 *               pipeline: seed -> allocation -> seat.assigned events), staff and hub tokens
 *   attendance  centre attendance batches (device time `recordedAt`) and a side-effect-free "do the services know the seats yet" probe
 *   keys        random answer keys (data, not code), published through the keys API
 *   hubs        sheet batches uploaded by the scan-hub simulator through the real resumable-upload protocol, with its fault switches
 *   waiting     `until`-based waits on observable state (no sleeps for correctness)
 *   truth       the independent oracle (./oracle) applied to what the platform reports: raw marks, exact normalisation, explanations
 *
 * Sheet content is a pure function of (dataSeed, roll number): the same seed uploads the same images whatever the exam id is.
 */
import { DISTRICTS, EXAM_FACTS, SERVICES } from '@ph/contracts';
import { Rng, chunk, errMsg, sleep } from '@ph/kernel';
import { buildSheetBatch, renderSheet, sha256Hex } from '../../simulators/scan-hub/generate';
import type { BatchPlan, ExpectedSheet, SheetSpec } from '../../simulators/scan-hub/generate';
import { Http, HttpError, until } from './http';
import type { Stack } from './http';
import { normalise, scoreSheet } from './oracle';
import type { KeyEntry, NormResult } from './oracle';
import type { ScenarioCtx } from './runner';
import { Client, componentHealth, createExam, exportAssignments, exportCentres, generateCentres, mapPool, runAllocation, seedApplicants } from './world';

export const QUESTIONS = EXAM_FACTS.questionsPerShift;
export const OPTIONS = EXAM_FACTS.options;

/* ------------------------------------------------------------------------------------------ small utilities */

export const pad = (n: number, w = 6): string => String(n).padStart(w, '0');
export const isoOf = (ms: number): string => new Date(ms).toISOString();
export const rate = (n: number, ms: number): number => (ms > 0 ? Math.round((n / ms) * 1000 * 10) / 10 : 0);

/** bounded-concurrency map (shared helper of world.ts) */
export const pmap = mapPool;

/** Retries a request that hit a restarting service (5xx / connection error) a few times. */
export async function patient<T>(fn: () => Promise<T>, attempts = 8, everyMs = 750): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const transient = !(e instanceof HttpError) || e.status >= 500 || e.status === 429;
      if (!transient) throw e;
      await sleep(everyMs * (1 + i / 2));
    }
  }
  throw last;
}

/**
 * The same identity as a patient client (the framework's `Client`): it shares one pacing budget (the public edge allows one address about 100
 * requests a second and answers 429 beyond that; on a fast stack a scenario's own bursts, or the scenario before it, use that budget up) and waits
 * out a 429 / a restarting component instead of failing the step.
 */
const polite = (h: Http): Http => new Client(h.base, h.token, h.label);

/** Tokens come from the identity service, which a fault of another scenario on the shared stack may be restarting right now: ask again. */
export const mintToken = (w: { stack: Stack }, claims: Parameters<Stack['mint']>[0]): Promise<Http> => patient(async () => polite(await w.stack.mint(claims)), 20, 1000);
export const candidateTokensOf = (w: { stack: Stack }, candidateIds: string[]): Promise<Map<string, Http>> =>
  patient(async () => new Map([...(await w.stack.candidateTokens(candidateIds))].map(([id, h]) => [id, polite(h)] as const)), 20, 1000);

/** statuses that are an infrastructure answer, not a verdict (a service being restarted, the gateway shedding load): worth asking again */
const INFRA_STATUSES = new Set([429, 502, 503, 504]);

/**
 * Returns the answer of a request whatever its status (a refusal is data: 409 / 422 ...), but does not mistake a service that is being
 * restarted (502 / 503 / 504, 429, a reset connection) for an answer: scenarios inject faults on a stack that other scenarios share, so the
 * same request is asked again a few times before such a status is reported.
 */
export async function tryReq<T = any>(fn: () => Promise<{ status: number; body: T }>, attempts = 12): Promise<{ status: number; body: T }> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpError) {
        if (!INFRA_STATUSES.has(e.status) || i >= attempts) return { status: e.status, body: e.body as T };
      } else if (i >= attempts) throw e;
      await sleep(Math.min(3000, 400 * i));
    }
  }
}

/* ------------------------------------------------------------------------------------------ staff and hub tokens */

export interface Staff {
  admin: Http;
  reviewer: Http;
  scanningOps: Http;
  keyExpert: Http;
  results: Http;
  finance: Http;
  controller: Http;
  helpdesk: Http;
}

export async function mintStaff(stack: Stack): Promise<Staff> {
  const m = (role: string, sub: string) => patient(async () => polite(await stack.mint({ role, sub, name: `scenario ${role}` })), 20, 1000);
  const [reviewer, scanningOps, keyExpert, results, finance, controller, helpdesk] = await Promise.all([
    m('reviewer', 'reviewer-s1'),
    m('scanning_ops', 'scan-ops-s1'),
    m('key_expert', 'key-expert-s1'),
    m('results_officer', 'results-s1'),
    m('finance', 'finance-s1'),
    m('controller', 'controller-s1'),
    m('helpdesk', 'helpdesk-s1'),
  ]);
  return { admin: polite(stack.admin), reviewer, scanningOps, keyExpert, results, finance, controller, helpdesk };
}

/* ------------------------------------------------------------------------------------------ the world */

export interface Cand {
  /** 0-based applicant index; the roll number is SG26 + (idx + 1) */
  idx: number;
  candidateId: string;
  rollNo: string;
  centreId: string;
  shift: number;
  seatNo: number;
}

export interface CentreInfo {
  centreId: string;
  district: string;
}

export interface World {
  ctx: ScenarioCtx;
  stack: Stack;
  examId: string;
  staff: Staff;
  cands: Cand[];
  byRoll: Map<string, Cand>;
  byCandidate: Map<string, Cand>;
  shifts: number[];
  questions: number;
  centres: CentreInfo[];
  /** seed of everything generated for the sheets (answers, which sheets are unreadable / corrupt / absent) */
  dataSeed: string;
  /** a pseudo exam id for the sheet generator (its output must not depend on the real, time-stamped exam id) */
  genExamId: string;
}

export interface WorldOptions {
  candidates: number;
  centres?: number;
  districts?: number;
  /** seed for the generated sheets; default: the scenario seed */
  dataSeed?: string;
  /** bypass the allocation pipeline wait for the scanning service (default true) */
  waitForScanning?: boolean;
}

/** Creates an exam, seeds applicants, generates centres, runs the allocation and loads the seats (through the shared world helpers). */
export async function createWorld(ctx: ScenarioCtx, o: WorldOptions): Promise<World> {
  const { stack, examId } = ctx;
  const n = o.candidates;
  const centresN = o.centres ?? Math.max(3, Math.min(450, Math.ceil(n / 650)));
  const districtsN = Math.min(o.districts ?? Math.min(30, centresN), DISTRICTS.length, centresN);
  const dataSeed = o.dataSeed ?? ctx.seed;
  const staff = await mintStaff(stack);

  await ctx.step(`create exam ${examId} and seed ${n} applicants`, async () => {
    // other engineers rebuild and restart services while scenarios run: every setup call is repeatable, so a restarting service is waited for
    try {
      await patient(() => createExam(ctx));
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 409)) throw e; // an earlier attempt created it and then lost a response
    }
    await patient(() => seedApplicants(ctx, n, { needsRate: 0, waiverRate: 0, districts: districtsN, seed: dataSeed }));
  });

  await ctx.step(`generate ${centresN} centres in ${districtsN} districts and allocate`, async () => {
    await patient(() => generateCentres(ctx, { centres: centresN, districts: districtsN, minSeats: 50, maxSeats: 900, targetCandidates: n, seed: dataSeed }));
    const run = await patient(() => runAllocation(ctx, { expectApplicants: n }));
    if (run.outcome !== 'APPLIED' && run.outcome !== 'UNCHANGED') throw new Error(`allocation did not apply: ${JSON.stringify(run.raw).slice(0, 300)}`);
  });

  const cands: Cand[] = [];
  const centres: CentreInfo[] = [];
  await ctx.step('load seats and centres', async () => {
    for (const a of await patient(() => exportAssignments(ctx))) cands.push({ idx: Number(a.rollNo.replace(/\D/g, '').slice(4)) - 1, candidateId: a.candidateId, rollNo: a.rollNo, centreId: a.centreId, shift: a.shift, seatNo: a.seatNo });
    cands.sort((a, b) => (a.rollNo < b.rollNo ? -1 : 1));
    for (const c of await patient(() => exportCentres(ctx))) centres.push({ centreId: c.centreId, district: c.district });
  });
  if (cands.length !== n) throw new Error(`expected ${n} seated applicants, the allocation reports ${cands.length}`);

  const world: World = {
    ctx,
    stack,
    examId,
    staff,
    cands,
    byRoll: new Map(cands.map((c) => [c.rollNo, c])),
    byCandidate: new Map(cands.map((c) => [c.candidateId, c])),
    shifts: [...new Set(cands.map((c) => c.shift))].sort((a, b) => a - b),
    questions: QUESTIONS,
    centres,
    dataSeed,
    genExamId: `gen-${dataSeed}`,
  };
  if (o.waitForScanning !== false) await waitSeatsKnown(world);
  // whatever the scenario does to the stack, the platform invariants are judged on a stack that has settled
  settleStackBeforeInvariants(world);
  return world;
}

/**
 * Side-effect-free probe: an attendance entry for a real roll sent for a centre that is NOT the roll's centre is
 * REJECTED with a reason that tells whether the scanning service already knows the seat (NOT_SEATED_AT_THIS_CENTRE)
 * or not yet (UNKNOWN_ROLL). Nothing is stored either way.
 */
export async function waitSeatsKnown(w: World, rolls: string[] = w.cands.map((c) => c.rollNo), timeoutMs = 300_000): Promise<void> {
  await w.ctx.step(`wait until the scanning service knows the ${rolls.length} seats`, async () => {
    let pending = rolls;
    await until('scanning knows every seat', async () => {
      const next: string[] = [];
      for (const part of chunk(pending, 5000)) {
        const r = (await w.staff.scanningOps.post(`/api/v1/exams/${w.examId}/attendance`, { centreId: '__probe__', entries: part.map((rollNo) => ({ rollNo, status: 'PRESENT', recordedAt: isoOf(Date.now()) })) })).body as {
          results: Array<{ rollNo: string; result: string; reason?: string }>;
        };
        for (const x of r.results) if (x.reason === 'UNKNOWN_ROLL') next.push(x.rollNo);
      }
      pending = next;
      return pending.length === 0;
    }, { timeoutMs, everyMs: 700 });
  });
}

/* ------------------------------------------------------------------------------------------ attendance */

export interface AttendanceEntry {
  rollNo: string;
  status: 'PRESENT' | 'ABSENT';
  recordedAt: string;
}

export interface AttendanceOutcome {
  received: number;
  applied: number;
  updated: number;
  stale: number;
  rejected: number;
  sheetsReconciled: number;
  results: Array<{ rollNo: string; result: 'APPLIED' | 'UPDATED' | 'STALE' | 'REJECTED'; reason?: string }>;
}

const centreTokens = new Map<string, Http>();
export async function centreToken(w: World, centreId: string): Promise<Http> {
  const key = `${w.examId}:${centreId}`;
  let t = centreTokens.get(key);
  if (!t) centreTokens.set(key, (t = await mintToken(w, { role: 'centre', centreId, sub: `centre-${centreId}`, name: `centre ${centreId}` })));
  return t;
}

/** One attendance request from the centre's own account. */
export async function postAttendance(w: World, centreId: string, entries: AttendanceEntry[]): Promise<AttendanceOutcome> {
  const http = await centreToken(w, centreId);
  return (await patient(() => http.post(`/api/v1/exams/${w.examId}/attendance`, { centreId, entries }, { timeoutMs: 120_000 }))).body as AttendanceOutcome;
}

/** Everybody in `cands` is PRESENT at device time `recordedAt` (batches of 5,000 per centre, a few centres at a time). */
export async function markPresent(w: World, cands: Cand[], recordedAt: string): Promise<{ applied: number; rejected: number }> {
  const byCentre = new Map<string, Cand[]>();
  for (const c of cands) (byCentre.get(c.centreId) ?? byCentre.set(c.centreId, []).get(c.centreId)!).push(c);
  const jobs: Array<{ centreId: string; entries: AttendanceEntry[] }> = [];
  for (const [centreId, list] of byCentre) for (const part of chunk(list, 5000)) jobs.push({ centreId, entries: part.map((c) => ({ rollNo: c.rollNo, status: 'PRESENT' as const, recordedAt })) });
  let applied = 0;
  let rejected = 0;
  await pmap(jobs, 6, async (j) => {
    const r = await postAttendance(w, j.centreId, j.entries);
    applied += r.applied;
    rejected += r.rejected;
  });
  return { applied, rejected };
}

/* ------------------------------------------------------------------------------------------ answer keys */

export type KeySet = Record<number, KeyEntry[]>;

/** A random key: one option per question, about 4% of the questions accept two options (like the demo generator, but ours: the oracle owns the truth). */
export function randomKey(rng: Rng, shifts: number[], questions = QUESTIONS): KeySet {
  const out: KeySet = {};
  for (const shift of shifts) {
    out[shift] = Array.from({ length: questions }, () => {
      const first = rng.pick(OPTIONS);
      if (!rng.chance(0.04)) return first;
      return [first, rng.pick(OPTIONS.filter((o) => o !== first))].sort().join('');
    });
  }
  return out;
}

export const keyToWire = (k: KeySet): Record<string, string[]> => Object.fromEntries(Object.entries(k).map(([s, v]) => [s, [...v]]));

export interface KeyChange {
  shift: number;
  q: number;
  answers?: string;
  drop?: boolean;
}

/** The key after point changes (what the platform must hold after publishing `changes` on top of `base`). */
export function applyKeyChanges(base: KeySet, changes: KeyChange[]): KeySet {
  const out: KeySet = Object.fromEntries(Object.entries(base).map(([s, v]) => [Number(s), [...v]]));
  for (const c of changes) out[c.shift]![c.q - 1] = c.drop ? '!' : [...new Set(c.answers!.toUpperCase().split(''))].sort().join('');
  return out;
}

/** Version 1 of the key (provisional) through the key experts' API. */
export async function publishFirstKey(w: World, key: KeySet, extra: { objectionDeadline?: string } = {}): Promise<{ version: number }> {
  const r = await patient(() => w.staff.keyExpert.post(`/api/v1/exams/${w.examId}/keys/versions`, { shifts: keyToWire(key), reason: 'provisional key (scenario)', ...extra }));
  return r.body as { version: number };
}

/** A revised version through point changes; REVISED versions also decide every FILED objection. `force` publishes over a FINAL version (the finalisation stays on record). */
export async function publishRevision(w: World, changes: KeyChange[], reason: string, extra: { objectionDeadline?: string; force?: boolean } = {}): Promise<{ version: number; changes: Array<{ shift: number; q: number; before: string; after: string }>; decisions: { decided: number; upheld: number; rejected: number } | null }> {
  const r = await patient(() => w.staff.keyExpert.post(`/api/v1/exams/${w.examId}/keys/versions`, { changes, reason, status: 'REVISED', ...extra }));
  return r.body as any;
}

/* ------------------------------------------------------------------------------------------ sheets: plans, truth */

export interface SheetPlanOptions {
  seed?: string;
  unreadable?: number;
  corrupt?: number;
  absent?: number;
  includeAbsentSheets?: boolean;
  blankRate?: number;
  multiMarkRate?: number;
}

/** Deterministic sheets (and the ground truth about them) for `cands`: the same generator the scan-hub simulator uses. */
export function planSheets(w: World, cands: Cand[], o: SheetPlanOptions = {}): BatchPlan {
  return buildSheetBatch({
    examId: w.genExamId,
    rollNos: cands.map((c) => ({ rollNo: c.rollNo, shift: c.shift })),
    seed: o.seed ?? w.dataSeed,
    unreadableCount: o.unreadable ?? 0,
    corruptCount: o.corrupt ?? 0,
    absentCount: o.absent ?? 0,
    includeAbsentSheets: o.includeAbsentSheets,
    blankRate: o.blankRate,
    multiMarkRate: o.multiMarkRate,
  });
}

/** What a perfect human reading of an image says (the generator knows what it drew). */
export const answersOf = (plan: BatchPlan, rollNo: string): string => plan.expected[rollNo]!.responses;

/** SHA-256 of the exact bytes the hub uploads for `spec` (equals the `imageSha256` the platform must report). */
export const imageShaOf = (spec: SheetSpec, seed: string): string => sha256Hex(renderSheet(spec, seed));

/* ------------------------------------------------------------------------------------------ hubs */

export interface HubJobBody {
  hubId: string;
  batchId: string;
  sheets: SheetSpec[];
  expectedSheets?: number;
  chunkBytes?: number;
  breakAfterBytes?: number;
  breakEverySheets?: number;
  autoResume?: boolean;
  duplicateBatch?: boolean;
  asHubId?: string;
  asBatchId?: string;
  shuffle?: boolean;
  seed?: string;
  complete?: boolean;
  concurrency?: number;
  maxRetries?: number;
}

export interface HubReport {
  jobId: string;
  state: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'CANCELLED';
  done: boolean;
  sheetsPlanned: number;
  uploaded: number;
  duplicates: number;
  conflicts: number;
  replaced: number;
  retries: number;
  resumed: number;
  bytesSent: number;
  restarts: number;
  drops: number;
  errors: string[];
  passes: Array<{ label: string; hubId: string; batchId: string; uploaded: number; duplicates: number; conflicts: number; skippedAlreadyStored: number; completed: boolean | null; completeError?: string; batch?: Record<string, any> }>;
  durationMs: number | null;
  sheetsPerSecond: number | null;
}

export const hubIdOf = (n: number): string => `HUB-${pad(n, 2)}`;

/**
 * Starts a hub job in the scan-hub simulator; the simulator talks to the platform with a real `hub` token.
 * `SCENARIO_HUB_PLATFORM_URL` points the simulated hubs at another address of the gateway (the edge limits requests per client address, so a
 * machine that runs many scenarios and load tests can give the hubs an address of their own).
 */
export async function startHubJob(w: World, b: HubJobBody): Promise<string> {
  const hub = await mintToken(w, { role: 'hub', hubId: b.hubId, sub: `hub-${b.hubId}`, name: `scan hub ${b.hubId}` });
  const platformUrl = process.env.SCENARIO_HUB_PLATFORM_URL;
  // a hub over a poor network is patient: a service that is being restarted (by a fault of this scenario or of another one on the shared stack) takes
  // seconds, and the simulator's default of 12 retries would give up on it
  const r = await patient(() => w.stack.sim('scan-hub').post('/_control/jobs', { examId: w.examId, token: hub.token, chunkBytes: 4096, autoResume: true, concurrency: 4, maxRetries: 60, ...(platformUrl ? { platformUrl } : {}), ...b }));
  return (r as { jobId: string }).jobId;
}

export async function hubReport(w: World, jobId: string): Promise<HubReport> {
  return (await w.stack.sim('scan-hub').get(`/_control/jobs/${jobId}`)) as HubReport;
}

/** Waits for the simulated hub to finish (DONE) or fail; the report says what really happened. */
export async function awaitHubJob(w: World, jobId: string, timeoutMs = 1_800_000): Promise<HubReport> {
  const t0 = Date.now();
  let forgotten = 0;
  for (;;) {
    try {
      const r = await hubReport(w, jobId);
      forgotten = 0;
      if (r.done) return r;
    } catch (e) {
      // the simulator keeps its jobs in memory: a 404 three times in a row means it was restarted and the job is gone
      if (e instanceof HttpError && e.status === 404 && ++forgotten >= 3) throw new Error(`the scan-hub simulator no longer knows job ${jobId} (restarted?)`);
      if (!(e instanceof HttpError) && !(e instanceof Error)) throw e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for hub job ${jobId.slice(0, 8)}`);
    await sleep(400);
  }
}

/** Runs several hub jobs concurrently (30 hubs upload at the same time) and returns their reports. */
export async function runHubJobs(w: World, bodies: HubJobBody[], timeoutMs?: number): Promise<HubReport[]> {
  const ids = await pmap(bodies, 8, (b) => startHubJob(w, b));
  return Promise.all(ids.map((id) => awaitHubJob(w, id, timeoutMs)));
}

/**
 * Cuts `specs` into hub batches the way the agency does: each centre's sheets go through the hub of its district, in batches of at most
 * `batchSize` sheets (the control plane takes about 5 MB per job).
 */
export function hubBatches(w: World, specs: SheetSpec[], o: { prefix: string; batchSize?: number } = { prefix: 'b' }): HubJobBody[] {
  const district = new Map(w.centres.map((c) => [c.centreId, c.district]));
  const hubNo = (d: string): number => Number(d.replace(/\D/g, '')) || 1;
  const byHub = new Map<string, SheetSpec[]>();
  for (const s of specs) {
    const c = w.byRoll.get(s.rollNo)!;
    const hub = hubIdOf(hubNo(district.get(c.centreId) ?? 'D01'));
    (byHub.get(hub) ?? byHub.set(hub, []).get(hub)!).push(s);
  }
  const out: HubJobBody[] = [];
  for (const [hubId, list] of byHub) {
    chunk(list, o.batchSize ?? 8000).forEach((part, k) => out.push({ hubId, batchId: `${o.prefix}-${hubId}-${k + 1}`, sheets: part }));
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ observation */

export interface ScanSummary {
  attendance: { present: number; absent: number };
  sheets: { total: number; byStatus: Record<string, number>; voided: number };
  review: { openByKind: Record<string, number>; byKind: Record<string, { open: number; claimed: number; resolved: number }> };
  batches: Record<string, number>;
  hubs: Array<{ hubId: string; batches: number; sheetsStored: number; duplicatesIgnored: number }>;
  coverage: { complete: boolean; reasons: string[]; presentCount: number; absentCount: number; sheetsStored: number; presentWithoutSheet: number; readPending: number; unreadableOpen: number; corruptOpen: number; flaggedOpen: number; conflictOpen: number; notAllocatedOpen: number; voided: number; presentAwaitingRescan: number };
}

export const scanSummary = async (w: World): Promise<ScanSummary> => (await patient(() => w.staff.scanningOps.get(`/api/v1/exams/${w.examId}/scanning/summary`))).body as ScanSummary;

export interface ScoringSummary {
  sheets: { known: number; read: number; eligible: number; ineligible: number; flagged: number; voided: number; unscorableResponses: number };
  keyVersions: Array<{ version: number; status: string; final: boolean; scored: number; pending: number }>;
  latestKeyVersion: number | null;
  finalKeyVersion: number | null;
  pendingScoring: number;
  rescoreRuns: Array<{ runId: string; keyVersion: number; state: string; total: number; chunksTotal: number; chunksDone: number }>;
  normalisationRuns: Array<{ normRunId: string; keyVersion: number; specVersion: number; final: boolean; state: string; eligible: number | null; inputDigest: string | null }>;
}

export const scoringSummary = async (w: World): Promise<ScoringSummary> => (await patient(() => w.staff.results.get(`/api/v1/exams/${w.examId}/scoring/summary`))).body as ScoringSummary;

/** Polls scoring until `ok(summary)` or the timeout and returns the last summary either way (the check that follows reports what was seen). */
export async function settleScoring(w: World, ok: (s: ScoringSummary) => boolean, timeoutMs = 60_000): Promise<ScoringSummary> {
  const t0 = Date.now();
  let last = await scoringSummary(w);
  while (!ok(last) && Date.now() - t0 < timeoutMs) {
    await sleep(500);
    last = await scoringSummary(w);
  }
  return last;
}

/** Every stored sheet has been through the reader (nothing left RECEIVED) and `stored` sheets exist. */
export async function waitSheetsProcessed(w: World, stored: number, timeoutMs = 900_000): Promise<ScanSummary> {
  return w.ctx.step(`wait until ${stored} stored sheets are read by the OMR workers`, () =>
    until(`${stored} sheets stored and read`, async () => {
      const s = await patient(() => scanSummary(w));
      return s.sheets.total >= stored && (s.sheets.byStatus.RECEIVED ?? 0) === 0 ? s : undefined;
    }, { timeoutMs, everyMs: 700 }),
  );
}

/** Scoring knows `known` sheets and has scored `scored` of them at `version`. */
export async function waitScored(w: World, version: number, scored: number, timeoutMs = 900_000): Promise<ScoringSummary> {
  return w.ctx.step(`wait until ${scored} sheets are scored against key v${version}`, () =>
    until(`${scored} sheets scored at v${version}`, async () => {
      const s = await scoringSummary(w);
      const v = s.keyVersions.find((k) => k.version === version);
      return v && v.scored >= scored ? s : undefined;
    }, { timeoutMs, everyMs: 700 }),
  );
}

/** All events of some types of this exam from the ledger (the append-only history), oldest first. */
export async function ledgerEvents<P = any>(w: World, types: string[]): Promise<Array<{ seq: number; id: string; type: string; occurredAt: string; key: string | null; payload: P }>> {
  const out: Array<{ seq: number; id: string; type: string; occurredAt: string; key: string | null; payload: P }> = [];
  let after = 0;
  for (;;) {
    const r = (await patient(() => w.staff.admin.get('/api/v1/history/events', { query: { examId: w.examId, types: types.join(','), afterSeq: after, limit: 500 } }))).body as { events: typeof out; nextAfterSeq: number };
    out.push(...r.events);
    if (r.events.length < 500) break;
    after = r.nextAfterSeq;
  }
  return out;
}

export async function ledgerStats(w: World): Promise<Record<string, number>> {
  const r = (await patient(() => w.staff.admin.get('/api/v1/history/stats', { query: { examId: w.examId } }))).body as { byType: Array<{ type: string; n: number }> };
  const out: Record<string, number> = {};
  for (const t of r.byType) out[t.type] = (out[t.type] ?? 0) + t.n;
  return out;
}

/* ------------------------------------------------------------------------------------------ the oracle, applied */

export interface OracleSheet {
  rollNo: string;
  shift: number;
  responses: string;
}

/** Raw marks (x100) of every sheet under a key, by the oracle. */
export function oracleRaw(sheets: OracleSheet[], key: KeySet): Map<string, ReturnType<typeof scoreSheet>> {
  return new Map(sheets.map((s) => [s.rollNo, scoreSheet(s.responses, key[s.shift]!)]));
}

/** Exact normalisation of those marks, by the oracle (BigInt, round half up at 2 dp). */
export function oracleNormalise(sheets: OracleSheet[], raw: Map<string, ReturnType<typeof scoreSheet>>): NormResult {
  return normalise(sheets.map((s) => ({ id: s.rollNo, shift: s.shift, rawX100: raw.get(s.rollNo)!.rawX100 })));
}

/** One reason of an explanation, computed from the two keys (independent of the platform's domain code). */
export interface OracleReason {
  q: number;
  kind: 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED';
  before: string;
  after: string;
  yourAnswer: string;
  deltaX100: number;
}

const pointsFor = (resp: string, key: string): number => (key === '!' ? 100 : resp === '-' || resp === '*' || resp === undefined ? 0 : key.includes(resp) ? 100 : -25);

export function oracleReasons(responses: string, prevKey: KeyEntry[], nextKey: KeyEntry[]): OracleReason[] {
  const out: OracleReason[] = [];
  for (let i = 0; i < prevKey.length; i++) {
    const before = prevKey[i]!;
    const after = nextKey[i]!;
    if (before === after) continue;
    const resp = responses[i] ?? '-';
    const delta = pointsFor(resp, after) - pointsFor(resp, before);
    if (delta === 0) continue;
    let kind: OracleReason['kind'];
    if (after === '!') kind = 'DROPPED';
    else if (before !== '!' && [...before].every((c) => after.includes(c)) && after.length > before.length) kind = 'ALTERNATE_ACCEPTED';
    else kind = 'ANSWER_CHANGED';
    out.push({ q: i + 1, kind, before, after, yourAnswer: resp === '*' ? '*' : resp, deltaX100: delta });
  }
  return out;
}

export interface NormRunView {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  state: string;
  eligible: number | null;
  inputDigest: string | null;
  failReason: string | null;
  batches: { emitted: number; total: number | null };
  statistics?: { unit: string; overall: { n: number; mean: number; sd: number }; shifts: Record<string, { n: number; mean: number; sd: number }> } | null;
}

/** The normalisation run of a key version (provisional unless `final`), once it is DONE (all marks.published batches emitted). */
export async function waitNormRun(w: World, keyVersion: number, o: { final?: boolean; eligible?: number; normRunId?: string; timeoutMs?: number } = {}): Promise<NormRunView> {
  return w.ctx.step(`wait for the ${o.final ? 'FINAL' : 'provisional'} normalisation run of key v${keyVersion}`, () =>
    until(`normalisation run of v${keyVersion} DONE`, async () => {
      const r = (await patient(() => w.staff.results.get(`/api/v1/exams/${w.examId}/scoring/normalisation/runs`))).body as { runs: NormRunView[] };
      const run = r.runs.find((x) => (o.normRunId ? x.normRunId === o.normRunId : x.keyVersion === keyVersion && x.final === (o.final ?? false) && (o.eligible === undefined || x.eligible === o.eligible)) && x.state === 'DONE');
      if (!run) {
        const failed = r.runs.find((x) => x.keyVersion === keyVersion && x.final === (o.final ?? false) && x.state === 'FAILED');
        if (failed) throw new Error(`normalisation run ${failed.normRunId} FAILED: ${failed.failReason}`);
        return undefined;
      }
      return (await w.staff.results.get(`/api/v1/exams/${w.examId}/scoring/normalisation/runs/${run.normRunId}`)).body as NormRunView;
    }, { timeoutMs: o.timeoutMs ?? 600_000, everyMs: 800 }),
  );
}

export interface PublishedMark {
  candidateId: string;
  rollNo: string;
  shift: number;
  sheetId: string;
  imageKey: string;
  imageSha256: string;
  rawX100: number;
  correct: number;
  wrong: number;
  blank: number;
  bonus: number;
  normalisedX100: number;
  explain: null | {
    prev: { keyVersion: number; specVersion: number; rawX100: number; normalisedX100: number };
    rawDeltaX100: number;
    normalisedDeltaX100: number;
    reasons: OracleReason[];
    normalisation: null | Record<string, number>;
  };
}

/**
 * Every mark of a normalisation run as announced in `marks.published` (read from the ledger: one entry per sheet, ordered by roll number).
 * The ledger is a consumer like any other and may lag a moment behind the scoring service that says the run is DONE: wait (up to `timeoutMs`)
 * until it holds as many marks as the run has eligible sheets, then report whatever it holds (a mismatch is the caller's check to fail).
 */
export async function marksOfRun(w: World, normRunId: string, o: { timeoutMs?: number } = {}): Promise<{ marks: PublishedMark[]; events: number; duplicates: number }> {
  const eligible = ((await patient(() => w.staff.results.get(`/api/v1/exams/${w.examId}/scoring/normalisation/runs/${normRunId}`))).body as NormRunView).eligible;
  const t0 = Date.now();
  for (;;) {
    const r = await readMarksOfRun(w, normRunId);
    if (eligible === null || r.marks.length >= eligible || Date.now() - t0 > (o.timeoutMs ?? 120_000)) return r;
    await sleep(1000);
  }
}

async function readMarksOfRun(w: World, normRunId: string): Promise<{ marks: PublishedMark[]; events: number; duplicates: number }> {
  const evs = await ledgerEvents<{ normRunId: string; keyVersion: number; specVersion: number; final: boolean; items: PublishedMark[] }>(w, ['marks.published']);
  const marks = new Map<string, PublishedMark>();
  let events = 0;
  let duplicates = 0;
  for (const e of evs) {
    if (e.payload.normRunId !== normRunId) continue;
    events++;
    for (const it of e.payload.items) {
      if (marks.has(it.rollNo)) duplicates++;
      marks.set(it.rollNo, it);
    }
  }
  return { marks: [...marks.values()].sort((a, b) => (a.rollNo < b.rollNo ? -1 : 1)), events, duplicates };
}

/**
 * Compares the platform's per-sheet raw and normalised marks with the oracle; returns the mismatches (empty = identical).
 * It is a comparison of two SETS: a sheet the oracle scored that has no published mark is a mismatch too (an empty list of marks is not "identical").
 */
export function diffMarks(marks: PublishedMark[], raw: Map<string, ReturnType<typeof scoreSheet>>, norm: NormResult): Array<{ rollNo: string; field: string; platform: unknown; oracle: unknown }> {
  const bad: Array<{ rollNo: string; field: string; platform: unknown; oracle: unknown }> = [];
  const seen = new Set<string>();
  for (const m of marks) {
    seen.add(m.rollNo);
    const r = raw.get(m.rollNo);
    if (!r) {
      bad.push({ rollNo: m.rollNo, field: 'unexpected sheet', platform: m.rawX100, oracle: null });
      continue;
    }
    const n = norm.normalisedX100.get(m.rollNo);
    const checks: Array<[string, unknown, unknown]> = [
      ['rawX100', m.rawX100, r.rawX100],
      ['correct', m.correct, r.correct],
      ['wrong', m.wrong, r.wrong],
      ['blank', m.blank, r.blank],
      ['bonus', m.bonus, r.bonus],
      ['normalisedX100', m.normalisedX100, n],
    ];
    for (const [field, platform, oracle] of checks) if (platform !== oracle) bad.push({ rollNo: m.rollNo, field, platform, oracle });
    if (bad.length > 25) break;
  }
  if (bad.length <= 25) for (const [rollNo, r] of raw) if (!seen.has(rollNo)) bad.push({ rollNo, field: 'missing mark', platform: null, oracle: r.rawX100 });
  return bad;
}

/** Status of one stored sheet as the scanning staff see it. */
export interface SheetView {
  sheetId: string;
  rollNo: string;
  shift: number | null;
  status: string;
  readBy: string | null;
  imageSha256: string;
  voided?: boolean;
  voidReason?: string | null;
  reason?: string | null;
  hubId?: string;
  batchId?: string;
  openReviewItems?: number;
}

export const sheetView = async (w: World, rollNo: string): Promise<SheetView> => (await patient(() => w.staff.scanningOps.get(`/api/v1/exams/${w.examId}/sheets/${rollNo}`))).body as SheetView;

/**
 * Every sheet in `specs` is stored, in the status `statuses` allows, with exactly the image hash the hub uploaded.
 * Checks all of them up to `max`, otherwise a deterministic sample (so the check stays cheap at 3 lakh sheets).
 */
export async function verifyStoredSheets(
  w: World,
  specs: SheetSpec[],
  o: { max?: number; seed?: string; statuses?: string[]; renderSeed?: string } = {},
): Promise<{ checked: number; missing: string[]; wrongImage: string[]; wrongStatus: string[] }> {
  const max = o.max ?? 400;
  let pick = specs;
  if (specs.length > max) pick = new Rng(`${o.seed ?? w.dataSeed}:verify`).shuffle([...specs]).slice(0, max);
  const missing: string[] = [];
  const wrongImage: string[] = [];
  const wrongStatus: string[] = [];
  await pmap(pick, 12, async (spec) => {
    let v: SheetView | null = null;
    try {
      v = await sheetView(w, spec.rollNo);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    }
    if (!v) return void missing.push(spec.rollNo);
    if (v.imageSha256 !== imageShaOf(spec, o.renderSeed ?? 'scan-hub')) wrongImage.push(spec.rollNo);
    if (o.statuses && !o.statuses.includes(v.status)) wrongStatus.push(`${spec.rollNo}:${v.status}`);
  });
  return { checked: pick.length, missing, wrongImage, wrongStatus };
}

/* ------------------------------------------------------------------------------------------ killing workers (scenarios 9, 11) */

/**
 * Watches a worker that is being killed on purpose. The kernel's chaos controls SIGKILL it; the supervisor (dev stack) or the restart policy
 * (docker) brings it back as a NEW process, which is how a kill is recognised: the instance id in `/_chaos/state` changes.
 * `drive` polls until the work is done, noticing each restart and letting the scenario arm the next kill.
 */
export class KillProbe {
  readonly kills: string[] = [];
  private instance = '';

  constructor(
    private readonly w: World,
    readonly worker: string,
  ) {}

  private state = async (): Promise<{ instance: string; handled: number; crashAfter: number | null }> => (await this.w.stack.chaos.call(this.worker, 'state')) as { instance: string; handled: number; crashAfter: number | null };

  static async start(w: World, worker: string): Promise<KillProbe> {
    const p = new KillProbe(w, worker);
    p.instance = (await p.state()).instance;
    return p;
  }

  private async sawRestart(strict: boolean): Promise<boolean> {
    const st = strict ? await this.state() : await this.state().catch(() => undefined);
    if (!st || st.instance === this.instance) return false;
    this.kills.push(`${this.instance} -> ${st.instance}`);
    this.w.ctx.log(`${this.worker} was killed and came back (${this.kills.length})`);
    this.instance = st.instance;
    return true;
  }

  /** Polls `done` every 250 ms; after each restart calls `onRestart(number of kills so far)` (arm the next kill). */
  async drive(o: { done: () => Promise<boolean>; onRestart?: (kills: number) => Promise<void>; timeoutMs?: number }): Promise<void> {
    const deadline = Date.now() + (o.timeoutMs ?? 15 * 60_000);
    for (;;) {
      if (Date.now() > deadline) throw new Error(`the work did not complete within ${Math.round((o.timeoutMs ?? 900_000) / 60_000)} minutes after ${this.kills.length} kill(s) of ${this.worker}`);
      const finished = await o.done().catch(() => false); // the API of a killed service is down: that is the fault, not an error
      if (await this.sawRestart(false)) {
        if (finished) break; // it died and came back before we looked: the work still finished
        await o.onRestart?.(this.kills.length);
      } else if (finished) break;
      await sleep(250);
    }
    // the last look may have hit a connection the gateway still held to the dead process: ask again before concluding nothing was killed
    await patient(async () => void (await this.sawRestart(true)));
  }
}

/* ------------------------------------------------------------------------------------------ first scoring pass, key revisions (scenarios 10, 11) */

export interface ScoredWorld {
  w: World;
  plan: BatchPlan;
  key: KeySet;
  /** the provisional normalisation run of key version 1 */
  v1Run: NormRunView;
  /** chunks the first scoring pass was cut into (the revision's pass has the same number) */
  v1Chunks: number;
  uploadMs: number;
}

/**
 * A world whose sheets were uploaded and read BEFORE any key existed, then scored by the first key: the first scoring pass is a real
 * saga (chunks, `rescore.completed`, the automatic provisional normalisation), and its chunk count tells how a revision will be cut.
 */
export async function scoreFirstKey(ctx: ScenarioCtx, n: number): Promise<ScoredWorld> {
  const w = await createWorld(ctx, { candidates: n });
  const key = randomKey(ctx.rng, w.shifts);
  await ctx.step('everybody is marked present', async () => {
    const r = await markPresent(w, w.cands, new Date().toISOString());
    ctx.eq('every seat accepted its attendance entry', r.rejected, 0);
  });
  const plan = planSheets(w, w.cands);
  const t0 = Date.now();
  await ctx.step(`the hubs upload ${n} sheets`, async () => {
    const reports = await runHubJobs(w, hubBatches(w, plan.sheets, { prefix: 'night' }).map((b) => ({ ...b, concurrency: 8, chunkBytes: 8192 })));
    ctx.check(
      'every hub stored all its sheets and declared its batches complete',
      reports.every((r) => r.state === 'DONE' && r.errors.length === 0 && r.uploaded === r.sheetsPlanned && r.passes.every((p) => p.completed === true)),
      reports.map((r) => ({ state: r.state, errors: r.errors, uploaded: r.uploaded, planned: r.sheetsPlanned })),
    );
  });
  await waitSheetsProcessed(w, n);
  const uploadMs = Date.now() - t0;
  ctx.log(`ingest + OMR reading: ${n} sheets in ${(uploadMs / 1000).toFixed(1)}s = ${rate(n, uploadMs)} sheets/s`);
  await ctx.step('publish the provisional key: the first scoring pass', async () => {
    await publishFirstKey(w, key);
  });
  const done = await waitRescoreRun(w, 1);
  ctx.eq('the first pass scored every sheet (no sheet unscored)', [done.run.chunksDone === done.run.chunksTotal, done.summary.keyVersions[0]!.scored], [true, n]);
  const v1Run = await waitNormRun(w, 1, { final: false, eligible: n });
  return { w, plan, key, v1Run, v1Chunks: done.run.chunksTotal, uploadMs };
}

/** Waits until the re-score run of a key version has finished all its chunks (state SCORED or DONE). */
export async function waitRescoreRun(w: World, version: number, timeoutMs = 1_200_000): Promise<{ run: ScoringSummary['rescoreRuns'][number]; summary: ScoringSummary }> {
  return w.ctx.step(`wait for the re-score run of key v${version}`, () =>
    until(`re-score run of v${version} finished`, async () => {
      const s = await scoringSummary(w);
      const run = s.rescoreRuns.find((r) => r.keyVersion === version);
      return run && (run.state === 'SCORED' || run.state === 'DONE') && run.chunksDone === run.chunksTotal ? { run, summary: s } : undefined;
    }, { timeoutMs, everyMs: 700 }),
  );
}

export interface Revision {
  changes: KeyChange[];
  next: KeySet;
  /** what each change is, by the oracle's classification */
  touched: Array<{ shift: number; q: number; kind: 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED'; before: string; after: string }>;
}

/**
 * A revised key that changes 3 answers (two plainly, one by also accepting a second option) and drops 1 question, all in the
 * first two shifts: the third shift's paper is untouched, so its sheets are entirely unaffected.
 */
export function chooseRevision(rng: Rng, key: KeySet, shifts: number[]): Revision {
  const [s1, s2] = shifts;
  const taken = new Set<string>();
  const pickQ = (shift: number, single: boolean): number => {
    for (;;) {
      const q = rng.int(1, QUESTIONS);
      if (taken.has(`${shift}:${q}`)) continue;
      if (single && key[shift]![q - 1]!.length !== 1) continue;
      taken.add(`${shift}:${q}`);
      return q;
    }
  };
  const other = (entry: string): string => rng.pick(OPTIONS.filter((o) => !entry.includes(o)));
  const q1 = pickQ(s1!, true);
  const q2 = pickQ(s1!, true);
  const q3 = pickQ(s2!, true);
  const q4 = pickQ(s2!, false);
  const changes: KeyChange[] = [
    { shift: s1!, q: q1, answers: other(key[s1!]![q1 - 1]!) },
    { shift: s1!, q: q2, answers: [key[s1!]![q2 - 1]!, other(key[s1!]![q2 - 1]!)].sort().join('') },
    { shift: s2!, q: q3, answers: other(key[s2!]![q3 - 1]!) },
    { shift: s2!, q: q4, drop: true },
  ];
  const next = applyKeyChanges(key, changes);
  const touched = changes.map((c) => {
    const before = key[c.shift]![c.q - 1]!;
    const after = next[c.shift]![c.q - 1]!;
    const kind = after === '!' ? ('DROPPED' as const) : after.length > before.length && [...before].every((x) => after.includes(x)) ? ('ALTERNATE_ACCEPTED' as const) : ('ANSWER_CHANGED' as const);
    return { shift: c.shift, q: c.q, kind, before, after };
  });
  return { changes, next, touched };
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));

/** Statistics a normalisation run reports (n, mean, SD per shift and overall, in marks) against the oracle's exact ones. */
export function diffStats(run: NormRunView, oracle: NormResult): string[] {
  const bad: string[] = [];
  const st = run.statistics;
  if (!st) return ['the run has no statistics'];
  if (st.overall.n !== oracle.overall.n || !near(st.overall.mean, oracle.overall.mean) || !near(st.overall.sd, oracle.overall.sd)) bad.push(`overall ${JSON.stringify(st.overall)} vs ${JSON.stringify(oracle.overall)}`);
  for (const [shift, o] of Object.entries(oracle.shiftStats)) {
    const p = st.shifts[shift];
    if (!p || p.n !== o.n || !near(p.mean, o.mean) || !near(p.sd, o.sd)) bad.push(`shift ${shift} ${JSON.stringify(p)} vs ${JSON.stringify(o)}`);
  }
  return bad;
}

export interface ExplainVerdict {
  bad: Array<{ rollNo: string; what: string; platform?: unknown; oracle?: unknown }>;
  affected: number;
  unaffected: number;
  kinds: Record<string, number>;
  rawDeltaSum: number;
}

/**
 * "Why did my marks change?" checked for every sheet: the explanation published with the revised mark must name exactly the key changes
 * that moved THIS candidate's marks (kind, before, after, what they answered, the change each caused), the deltas must add up to the raw
 * change, and the previous marks it points at must be the ones the earlier run published.
 */
export function verifyExplanations(a: {
  marks: PublishedMark[];
  sheets: OracleSheet[];
  prevKey: KeySet;
  nextKey: KeySet;
  prevKeyVersion: number;
  prevRaw: Map<string, ReturnType<typeof scoreSheet>>;
  nextRaw: Map<string, ReturnType<typeof scoreSheet>>;
  prevNorm: NormResult;
  nextNorm: NormResult;
}): ExplainVerdict {
  const out: ExplainVerdict = { bad: [], affected: 0, unaffected: 0, kinds: {}, rawDeltaSum: 0 };
  const sheetOf = new Map(a.sheets.map((s) => [s.rollNo, s]));
  for (const m of a.marks) {
    const s = sheetOf.get(m.rollNo)!;
    const delta = a.nextRaw.get(m.rollNo)!.rawX100 - a.prevRaw.get(m.rollNo)!.rawX100;
    const reasons = oracleReasons(s.responses, a.prevKey[s.shift]!, a.nextKey[s.shift]!);
    if (reasons.reduce((x, r) => x + r.deltaX100, 0) !== delta) out.bad.push({ rollNo: m.rollNo, what: 'oracle reasons do not add up (oracle bug)' });
    if (delta !== 0) out.affected++;
    else out.unaffected++;
    out.rawDeltaSum += delta;
    const e = m.explain;
    if (!e) {
      out.bad.push({ rollNo: m.rollNo, what: 'no explanation published' });
      continue;
    }
    const expectNorm = a.nextNorm.normalisedX100.get(m.rollNo)! - a.prevNorm.normalisedX100.get(m.rollNo)!;
    const sum = e.reasons.reduce((x, r) => x + r.deltaX100, 0);
    if (e.prev.keyVersion !== a.prevKeyVersion) out.bad.push({ rollNo: m.rollNo, what: 'prev.keyVersion', platform: e.prev.keyVersion, oracle: a.prevKeyVersion });
    if (e.prev.rawX100 !== a.prevRaw.get(m.rollNo)!.rawX100) out.bad.push({ rollNo: m.rollNo, what: 'prev.rawX100', platform: e.prev.rawX100, oracle: a.prevRaw.get(m.rollNo)!.rawX100 });
    if (e.prev.normalisedX100 !== a.prevNorm.normalisedX100.get(m.rollNo)) out.bad.push({ rollNo: m.rollNo, what: 'prev.normalisedX100', platform: e.prev.normalisedX100, oracle: a.prevNorm.normalisedX100.get(m.rollNo) });
    if (e.rawDeltaX100 !== delta) out.bad.push({ rollNo: m.rollNo, what: 'rawDeltaX100', platform: e.rawDeltaX100, oracle: delta });
    if (sum !== e.rawDeltaX100) out.bad.push({ rollNo: m.rollNo, what: 'reasons do not add up to the raw delta', platform: sum, oracle: e.rawDeltaX100 });
    if (e.normalisedDeltaX100 !== expectNorm) out.bad.push({ rollNo: m.rollNo, what: 'normalisedDeltaX100', platform: e.normalisedDeltaX100, oracle: expectNorm });
    const same =
      e.reasons.length === reasons.length &&
      e.reasons.every((r, i) => r.q === reasons[i]!.q && r.kind === reasons[i]!.kind && r.before === reasons[i]!.before && r.after === reasons[i]!.after && r.yourAnswer === reasons[i]!.yourAnswer && r.deltaX100 === reasons[i]!.deltaX100);
    if (!same) out.bad.push({ rollNo: m.rollNo, what: 'reasons', platform: e.reasons, oracle: reasons });
    for (const r of reasons) out.kinds[r.kind] = (out.kinds[r.kind] ?? 0) + 1;
    if (out.bad.length > 20) break;
  }
  // a sheet whose mark was never published has no explanation to verify: that is a failure, not an empty list
  const explained = new Set(a.marks.map((m) => m.rollNo));
  if (out.bad.length <= 20) for (const s of a.sheets) if (!explained.has(s.rollNo)) out.bad.push({ rollNo: s.rollNo, what: 'no mark was published for this sheet' });
  return out;
}

/* ------------------------------------------------------------------------------------------ misc observation */

export interface ReviewItem {
  id: string;
  kind: 'UNREADABLE' | 'CORRUPT' | 'ABSENT_CONFLICT' | 'CONFLICTING_UPLOAD' | 'NOT_ALLOCATED';
  state: 'OPEN' | 'CLAIMED' | 'RESOLVED';
  rollNo: string;
  sheetId: string;
  detail: Record<string, unknown>;
  resolution: Record<string, unknown> | null;
  resolvedBy: string | null;
}

/** Pages through the review queue. */
export async function reviewItems(w: World, q: { kind?: ReviewItem['kind']; state?: 'OPEN' | 'CLAIMED' | 'RESOLVED' | 'UNRESOLVED' } = {}): Promise<ReviewItem[]> {
  const out: ReviewItem[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = (await patient(() => w.staff.reviewer.get(`/api/v1/exams/${w.examId}/review/items`, { query: { ...q, limit: 500, cursor } }))).body as { items: ReviewItem[]; nextCursor: string | null };
    out.push(...r.items);
    if (!r.nextCursor) return out;
    cursor = r.nextCursor;
  }
}

export interface Alert {
  id: string;
  kind: string;
  severity: string;
  service: string;
  subject: string;
  message: string;
  ref: Record<string, unknown>;
  createdAt: string;
}

export async function alerts(w: World): Promise<Alert[]> {
  return ((await patient(() => w.staff.admin.get(`/api/v1/exams/${w.examId}/notifications/alerts`, { query: { limit: 500 } }))).body as { alerts: Alert[] }).alerts;
}

/* ------------------------------------------------------------------------------------------ the stack, between faults */

/**
 * The runner ends every scenario by asking EVERY service for its invariants, and a service that does not answer counts as a failure. Faults are real
 * and the stack is shared (a restart caused by this scenario's own kill, or by another scenario's chaos, may still be going on): wait (bounded) until all
 * services answer their health check again, so that the check that follows judges the data and not a restart in progress. Returns who is still down.
 */
export async function waitServicesUp(w: World, timeoutMs = 120_000): Promise<string[]> {
  const services: readonly string[] = SERVICES.filter((s) => s !== 'gateway');
  const t0 = Date.now();
  for (;;) {
    let down: string[];
    try {
      down = (await componentHealth(w.ctx)).filter((c) => services.includes(c.name) && !c.ok).map((c) => c.name);
    } catch {
      down = ['(the ops API)'];
    }
    if (down.length === 0 || Date.now() - t0 > timeoutMs) return down;
    await sleep(1000);
  }
}

/** Registers the wait above as the scenario's last act before the platform invariants are checked. */
export function settleStackBeforeInvariants(w: World): void {
  w.ctx.finalChecks(async () => {
    const down = await waitServicesUp(w);
    if (down.length > 0) w.ctx.log(`NOTE: still down before the invariant check: ${down.join(', ')}`);
  });
}

export const errText = errMsg;

/* ------------------------------------------------------------------------------------------ small shared helpers for scenarios */

export const sortedRolls = (rolls: Iterable<string>): string[] => [...rolls].sort();

/** the exam clock, in epoch ms */
export async function examNow(w: World): Promise<number> {
  return Date.parse((await w.stack.clock.get(w.examId)).now);
}

/** What the oracle needs to know about some of the sheets of a plan (the ground truth: what the candidate marked). */
export function oracleSheets(w: World, plan: BatchPlan, rolls: Iterable<string>): OracleSheet[] {
  return [...rolls].map((rollNo) => ({ rollNo, shift: w.byRoll.get(rollNo)!.shift, responses: plan.expected[rollNo]!.responses }));
}

/** The scanned image as a person looks at it (binary: `Http` only does text). A service that is being restarted is asked again. */
export async function fetchImage(w: World, as: Http, rollNo: string): Promise<{ status: number; bytes: Buffer }> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(`${as.base}/api/v1/exams/${w.examId}/sheets/${rollNo}/image`, { headers: { authorization: `Bearer ${as.token}` }, signal: AbortSignal.timeout(30_000) });
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!INFRA_STATUSES.has(res.status) || i >= 8) return { status: res.status, bytes };
    } catch (e) {
      if (i >= 8) throw e;
    }
    await sleep(Math.min(3000, 400 * i));
  }
}

/** Asks the results desk for a normalisation run; the answer is returned whatever its status (a refusal is data). */
export async function requestNormRun(w: World, body: { keyVersion?: number; specVersion?: number; final?: boolean }): Promise<{ status: number; body: any }> {
  return tryReq(() => w.staff.results.post(`/api/v1/exams/${w.examId}/scoring/normalisation/runs`, body));
}

/** Declares a key version final and waits until scoring knows (it learns by event). */
export async function finaliseKey(w: World, version: number): Promise<void> {
  await patient(() => w.staff.keyExpert.post(`/api/v1/exams/${w.examId}/keys/versions/${version}/finalise`, {}));
  await until(`scoring knows key v${version} is final`, async () => (await scoringSummary(w)).finalKeyVersion === version, { timeoutMs: 120_000, everyMs: 500 });
}

/* ------------------------------------------------------------------------------------------ the publication gate (invariant 6) */

/** What the results desk answered when asked to stage a result revision. */
export interface GateAnswer {
  status: number;
  /** "CODE: message" lines of a refusal (409 PREFLIGHT_FAILED) */
  blockers: string[];
  /** the codes alone: NO_FINAL_KEY, PENDING_SCORING, NORM_RUN_NOT_FINAL, SCANNING_INCOMPLETE ... */
  codes: string[];
  /** the revision number when the gate was open (202) */
  revision?: number;
  body: any;
}

/**
 * Invariant 6 at the boundary: asks the results officer to STAGE a result revision for a minute two days ahead of the exam clock. That is the
 * publication gate ("a result is published only when every sheet has been scored against the final key"). A refusal is data, not an error: it
 * names every reason. When the gate is open the revision is staged for a minute nobody can see yet; the caller takes it back with
 * `withdrawRevision` so the exam is left as it was.
 */
export async function stageRevision(w: World, o: { normRunId?: string; reason?: string } = {}): Promise<GateAnswer> {
  const publishAt = isoOf((await examNow(w)) + 2 * 86_400_000);
  // a reason is mandatory for every revision after the first (a staged-and-withdrawn test revision still counts as a revision)
  const r = await tryReq(() => w.staff.results.post(`/api/v1/exams/${w.examId}/results/revisions`, { publishAt, reason: 'scenario check of the publication gate', ...o }));
  const blockers: string[] = Array.isArray(r.body?.blockers) ? r.body.blockers : [];
  return { status: r.status, blockers, codes: blockers.map((b) => b.split(':')[0]!), revision: r.status === 202 ? (r.body.revision as number) : undefined, body: r.body };
}

export async function listRevisions(w: World): Promise<Array<{ revision: number; status: string; visible: boolean }>> {
  return ((await patient(() => w.staff.results.get(`/api/v1/exams/${w.examId}/results/revisions`))).body as { revisions: Array<{ revision: number; status: string; visible: boolean }> }).revisions;
}

export async function withdrawRevision(w: World, revision: number, reason: string): Promise<void> {
  await tryReq(() => w.staff.results.post(`/api/v1/exams/${w.examId}/results/revisions/${revision}/withdraw`, { reason }));
}

/**
 * Asks the gate again and again until `ok(answer)` or the timeout (some blockers are transient: marks still arriving at the results service);
 * a revision that got staged on the way is withdrawn at once. Returns the last answer either way, so the caller's check reports what was seen.
 */
export async function settleGate(w: World, ok: (a: GateAnswer) => boolean, timeoutMs = 120_000): Promise<GateAnswer> {
  const t0 = Date.now();
  for (;;) {
    const a = await stageRevision(w);
    if (a.revision !== undefined) await withdrawRevision(w, a.revision, 'scenario check: the gate was only being tested, nothing is to be published');
    if (ok(a) || Date.now() - t0 > timeoutMs) return a;
    await sleep(1500);
  }
}

/** Gate codes that say "the marks are not final yet": scoring is incomplete, or the normalisation is not the final, fresh one. */
export const SCORING_SIDE_CODES: ReadonlySet<string> = new Set([
  'NO_FINAL_KEY',
  'FINAL_KEY_NOT_LATEST',
  'PENDING_SCORING',
  'RESCORE_RUNNING',
  'SCORING_UNREACHABLE',
  'NO_NORM_RUN',
  'NORM_RUN_NOT_DONE',
  'NORM_RUN_NOT_FINAL',
  'NORM_RUN_WRONG_KEY',
  'NORM_RUN_STALE',
  'NORM_RUN_MISMATCH',
  'NORM_RUN_NOT_RECEIVED',
  'MARKS_INCOMPLETE',
  'KEY_STATE_LAGGING',
]);

/** Everything the publication gate can say about scoring and scanning (as opposed to application data or posts). */
export const GATE_CODES_OF_THE_MARKS: ReadonlySet<string> = new Set([...SCORING_SIDE_CODES, 'SCANNING_INCOMPLETE', 'SCANNING_UNREACHABLE', 'SCANNING_COVERAGE_INVALID', 'SCORING_COVERAGE_INVALID']);
