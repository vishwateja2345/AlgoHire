/**
 * pubworld: everything the "end of the pipeline" scenarios (12 result day, 13 notifications, 14 corrected revision,
 * 17 event versions, 18 rebuild of the merit list) and the lookup load test need, driven ONLY through the public interfaces
 * of the running platform and its simulators:
 *
 *   createWorld   exam -> seeded applicants -> centres -> allocation -> answer key -> sheets uploaded by the scan-hub simulator
 *                 -> scoring; every random choice derives from the scenario seed, so the same seed gives the same people,
 *                 answers, key, seats and faults (only ids derived from the exam id differ between runs)
 *   expectation   the independent oracle (oracle.ts): exact normalisation, merit order, selection, digest
 *   publication   final key + normalisation spec versions -> staged revision on the exam clock -> lookups -> corrections
 *   departments   webhook wiring to the department simulator and a department-side verifier of signed notifications
 *   lookups       an open-loop client that can fire thousands of public lookups across the announced minute
 *
 * Nothing here reads a service's database. The only back door used is the simulators' own ground truth (their _stats/_report/_received).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DISTRICTS, SERVICE_PORTS, SIM_PORTS, serviceUrl } from '@ph/contracts';
import { Rng, errMsg, sleep } from '@ph/kernel';
import { answersFor } from '../../simulators/scan-hub/generate';
import type { SheetSpec } from '../../simulators/scan-hub/generate';
import { Http, HttpError, Stack, until } from './http';
import type { ReqOpts, Res } from './http';
import { normalise, rankMerit, scoreSheet, selectByPreference } from './oracle';
import type { KeyEntry, NormSpec } from './oracle';
import type { ScenarioCtx } from './runner';

/* ------------------------------------------------------------------------------------------------- small utilities */

export async function pmap<T, R>(items: readonly T[], concurrency: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');
export const pct = (sorted: number[], p: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!);
export const round1 = (x: number): number => Math.round(x * 10) / 10;
export const secondsSince = (t0: number): number => round1((Date.now() - t0) / 1000);

/**
 * A client that waits out what a shared, overloaded or restarting platform causes: 429 from the per-address budget of the edge, 502/503/504
 * from a replica that is restarting, resets and timeouts. Used for SETUP and for repeatable reads. Scenario assertions about an outage use a
 * strict client (plain `Http`) instead, which fails at once.
 */
export class PatientHttp extends Http {
  constructor(
    base: string,
    token: string | undefined,
    label = 'patient',
    private readonly budgetMs = 300_000,
  ) {
    super(base, token, label);
  }
  override as(token: string, label = 'user'): PatientHttp {
    return new PatientHttp(this.base, token, label, this.budgetMs);
  }
  override async req<T = any>(method: string, path: string, o: ReqOpts = {}): Promise<Res<T>> {
    const t0 = Date.now();
    let delay = 400;
    for (;;) {
      try {
        return await super.req<T>(method, path, o);
      } catch (e) {
        const transient = e instanceof HttpError ? [429, 502, 503, 504].includes(e.status) : /fetch failed|ECONNRESET|ECONNREFUSED|socket|timeout|timed out|aborted/i.test(String(e));
        if (!transient || Date.now() - t0 > this.budgetMs) throw e;
        await sleep(delay);
        delay = Math.min(Math.round(delay * 1.6), 4000);
      }
    }
  }
}

/** The same stack with patient admin and anonymous clients (clock, simulator and chaos controls then wait out transient failures too). */
export function patientStack(stack: Stack): Stack {
  const s = new Stack(stack.base);
  s.admin = new PatientHttp(stack.base, stack.admin.token, 'admin');
  (s as { anon: Http }).anon = new PatientHttp(stack.base, undefined, 'anon');
  return s;
}

/**
 * Where a CROWD knocks. The public edge limits one address to RATE_LIMIT_PER_MIN (6,000/min) and never believes a client-supplied
 * X-Forwarded-For, so one test machine cannot be a crowd through it. The component built for the crowd is the lookup service (stateless
 * replicas behind a load balancer, read model + Redis), which does see each visitor's own address: when it is reachable the crowd
 * goes there directly (CROWD_LOOKUP_URL, then the stack's URL for it, then localhost:8110); CROWD_TARGET=gateway forces the edge.
 * Whatever the target, the publication gate is evaluated by the lookup service on every request, so the answers are the same.
 */
export async function crowdBase(stack: Pick<Stack, 'base'>): Promise<{ base: string; direct: boolean }> {
  if ((process.env.CROWD_TARGET ?? 'auto') !== 'gateway') {
    const candidates = [process.env.CROWD_LOOKUP_URL, serviceUrl('lookup'), `http://localhost:${SERVICE_PORTS.lookup}`].filter((u): u is string => Boolean(u));
    for (const u of candidates) {
      try {
        const r = await fetch(`${u.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(2500) });
        if (r.ok) return { base: u.replace(/\/$/, ''), direct: true };
      } catch {
        /* not reachable from here */
      }
    }
  }
  return { base: stack.base, direct: false };
}

/** A pass/fail check over MANY items that records one line with the first few offenders (scenarios must not drown the report). */
export function checkAll(ctx: Pick<ScenarioCtx, 'check'>, name: string, problems: string[], total: number): boolean {
  return ctx.check(`${name} (${total - Math.min(total, problems.length)}/${total})`, problems.length === 0, { problems: problems.length, first: problems.slice(0, 5) });
}

/* ----------------------------------------------------------------------------------------------------- environment */

/**
 * The URL of a simulator as the PLATFORM (not this process) reaches it: compose service names inside the compose network,
 * localhost when the platform runs as host processes (scripts/dev-stack.mjs). Override with SERVICE_URL_<NAME>.
 */
export async function simUrlForPlatform(name: string, port: number): Promise<string> {
  const override = process.env[`SERVICE_URL_${name.toUpperCase().replace(/-/g, '_')}`];
  if (override) return override.replace(/\/$/, '');
  if (process.env.SERVICE_HOST_MODE === 'localhost') return `http://localhost:${port}`;
  if (process.env.SCENARIO_PROCESS_CONTROL === 'compose') return `http://${name}:${port}`;
  try {
    await dns.lookup(name);
    return `http://${name}:${port}`;
  } catch {
    return `http://localhost:${port}`;
  }
}

export const DEPT_SIM_PORT = SIM_PORTS['department-endpoint'];

export type ProcessControl = { kind: 'dev-stack'; script: string } | { kind: 'compose' } | { kind: 'none' };

/** How a component can be REALLY stopped from here (not just paused): the dev-stack supervisor, docker compose, or not at all. */
export function detectProcessControl(): ProcessControl {
  const forced = process.env.SCENARIO_PROCESS_CONTROL;
  if (forced === 'none') return { kind: 'none' };
  const script = path.resolve(process.cwd(), 'scripts/dev-stack.mjs');
  if (existsSync('/tmp/ph-dev/supervisor.pid') && existsSync(script) && forced !== 'compose') {
    try {
      process.kill(Number(readFileSync('/tmp/ph-dev/supervisor.pid', 'utf8')), 0);
      return { kind: 'dev-stack', script };
    } catch {
      /* supervisor gone */
    }
  }
  if (forced === 'compose') return { kind: 'compose' };
  return { kind: 'none' };
}

function run(cmd: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, cwd: process.cwd() }, (err, stdout, stderr) => (err ? reject(new Error(`${cmd} ${args.join(' ')}: ${errMsg(err)} ${stderr}`.trim())) : resolve(stdout)));
  });
}

export async function stopComponents(names: string[], pc: ProcessControl): Promise<void> {
  if (pc.kind === 'dev-stack') await run('node', [pc.script, 'down', ...names]);
  else if (pc.kind === 'compose') await run('docker', ['compose', 'stop', ...names]);
}
export async function startComponents(names: string[], pc: ProcessControl): Promise<void> {
  if (pc.kind === 'dev-stack') await run('node', [pc.script, 'up', ...names]);
  else if (pc.kind === 'compose') await run('docker', ['compose', 'start', ...names]);
}

/** Waits until the gateway answers for a component again (used after a real restart). */
export async function waitHealthy(stack: Stack, names: string[], timeoutMs = 90_000): Promise<void> {
  await until(
    `components healthy: ${names.join(', ')}`,
    async () => {
      const r = await stack.admin.get<{ services: Array<{ name: string; ok: boolean }> }>('/api/v1/ops/services');
      const bad = names.filter((n) => !r.body.services.find((s) => s.name === n)?.ok);
      return bad.length === 0;
    },
    { timeoutMs, everyMs: 1000 },
  );
}

/**
 * "Stop" components for a fault window. mode 'chaos' (default, works everywhere): /_chaos/pause = HTTP 503, consumers detached, relay idle.
 * mode 'process' (SCENARIO_STOP_MODE=process): really stop the processes with the dev-stack supervisor / docker compose.
 * Returns the undo function (idempotent). Chaos is global to the shared stack: keep the window short.
 */
export async function stopServices(ctx: ScenarioCtx, targets: string[], mode: 'chaos' | 'process' = (process.env.SCENARIO_STOP_MODE as 'chaos' | 'process') ?? 'chaos'): Promise<{ undo: () => Promise<void>; mode: 'chaos' | 'process' }> {
  const stack = patientStack(ctx.stack);
  const pc = detectProcessControl();
  const effective: 'chaos' | 'process' = mode === 'process' && pc.kind !== 'none' ? 'process' : 'chaos';
  if (mode === 'process' && effective === 'chaos') ctx.log('no process manager found (dev-stack supervisor / docker compose): falling back to chaos pause');
  const components = [...new Set(pc.kind === 'compose' ? targets : targets.map((t) => t.replace(/-worker$/, '')))];
  let stopped = false;
  const undo = async () => {
    if (!stopped) return;
    if (effective === 'process') {
      await startComponents(components, pc);
      await waitHealthy(stack, components, 240_000);
    } else {
      // never leave the shared stack paused: resume, then read the state back
      for (const t of targets) {
        await until(
          `${t} is resumed`,
          async () => {
            await stack.chaos.resume(t);
            return ((await stack.chaos.call(t, 'state')) as { paused?: boolean }).paused === false;
          },
          { timeoutMs: 180_000, everyMs: 1000 },
        );
      }
    }
    stopped = false;
  };
  ctx.onCleanup(undo);
  stopped = true;
  if (effective === 'process') await stopComponents(components, pc);
  else for (const t of targets) await stack.chaos.pause(t);
  return { undo, mode: effective };
}

/* ------------------------------------------------------------------------------------------------------- the world */

export interface Candidate {
  index: number;
  candidateId: string;
  rollNo: string;
  name: string;
  dob: string;
  postPrefs: string[];
  submittedAt: string;
  needs: { groundFloor: boolean; scribe: boolean };
  /** the shift (paper) the candidate was seated in and answered */
  shift: number;
  /** what is marked on the sheet ('-' blank, '*' multi-marked) */
  responses: string;
}

export interface Post {
  postId: string;
  deptId: string;
  title: string;
  vacancies: number;
}

export interface Department {
  deptId: string;
  name: string;
  /** HMAC secret, returned once by the departments service */
  secret: string;
  posts: Post[];
}

export interface Roles {
  controller: Http;
  keyExpert: Http;
  resultsOfficer: Http;
  helpdesk: Http;
}

export interface World {
  ctx: ScenarioCtx;
  /** the scenario's stack with a PATIENT admin client (waits out 429/5xx/timeouts of a shared platform); the unchanged one is `ctx.stack` */
  stack: Stack;
  examId: string;
  /** seed tag of the generated data (people, answers, key, seats) */
  tag: string;
  n: number;
  /** staff clients that wait out transient failures (setup, repeatable reads) */
  roles: Roles;
  /** the same staff identities with plain clients that fail at once: for assertions about an outage */
  strict: Roles;
  /** where mass lookups go (the lookup service directly, one source address per visitor; the edge when that is not reachable) */
  crowd: { base: string; direct: boolean };
  cands: Candidate[];
  byRoll: Map<string, Candidate>;
  /** answer key by shift (1-based): entries "B", "AC" or "!" */
  key: Record<number, KeyEntry[]>;
  keyVersion: number;
  posts: Post[];
  departments: Department[];
  /** spec versions known to this world: version -> the spec that was posted (version 1 is the default, no overrides) */
  specs: Map<number, NormSpec>;
  timings: Record<string, number>;
}

export interface WorldOptions {
  n: number;
  /** total vacancies over all posts (default 15% of n, at least 120; the brief's 3,200 at full scale) */
  vacancies?: number;
  /** number of recruiting departments (default 40, two posts each) */
  departments?: number;
  /** data seed tag (default: from the scenario seed and size) */
  tag?: string;
}

export const DISTRICT_CODES = DISTRICTS.map((d) => d.code);

/** Tokens of the staff roles a scenario acts as (minted by the admin in demo mode): patient clients and plain (strict) ones. */
export async function mintRoles(stack: Stack): Promise<{ roles: Roles; strict: Roles }> {
  const mint = async (claims: { role: string; sub: string }) => (await stack.admin.post<{ token: string }>('/api/v1/auth/mint', claims)).body.token;
  const [controller, keyExpert, resultsOfficer, helpdesk] = await Promise.all([
    mint({ role: 'controller', sub: 'scn-controller' }),
    mint({ role: 'key_expert', sub: 'scn-key-expert' }),
    mint({ role: 'results_officer', sub: 'scn-results-officer' }),
    mint({ role: 'helpdesk', sub: 'scn-helpdesk' }),
  ]);
  const patient = (t: string, label: string) => new PatientHttp(stack.base, t, label);
  const plain = (t: string, label: string) => new Http(stack.base, t, label);
  return {
    roles: { controller: patient(controller, 'controller'), keyExpert: patient(keyExpert, 'key_expert'), resultsOfficer: patient(resultsOfficer, 'results_officer'), helpdesk: patient(helpdesk, 'helpdesk') },
    strict: { controller: plain(controller, 'controller'), keyExpert: plain(keyExpert, 'key_expert'), resultsOfficer: plain(resultsOfficer, 'results_officer'), helpdesk: plain(helpdesk, 'helpdesk') },
  };
}

export function defaultVacancies(n: number): number {
  return n >= 400_000 ? 3_200 : Math.max(120, Math.round(n * 0.15));
}

/** Waits for a thing the platform does in the background and reports how long it took. */
export async function timed<T>(world: Pick<World, 'timings'>, label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    world.timings[label] = (world.timings[label] ?? 0) + (Date.now() - t0);
  }
}

/**
 * Builds an exam whose sheets are scored: the fastest legitimate path through the public APIs.
 * Applicants come from the (demo-only) seeding endpoint, seats from the real allocation, the key from the keys service,
 * and every sheet travels through the scan-hub simulator -> scanning (OMR) -> scoring like a real one.
 */
export async function createWorld(ctx: ScenarioCtx, o: WorldOptions): Promise<World> {
  const stack = patientStack(ctx.stack);
  const { examId } = ctx;
  const n = o.n;
  const tag = o.tag ?? `pw-${ctx.seed}-${n}`;
  const { roles, strict } = await mintRoles(stack);
  const crowd = await crowdBase(stack);
  const world: World = { ctx, stack, examId, tag, n, roles, strict, crowd, cands: [], byRoll: new Map(), key: {}, keyVersion: 1, posts: [], departments: [], specs: new Map([[1, {}]]), timings: {} };

  await ctx.step(`create exam ${examId} and seed ${n} applicants`, async () => {
    // the short name is part of every message text: unique per exam, so the vendors' (recipient, text) duplicate counters never see two exams as one
    const created = await stack.admin.post('/api/v1/exams', { id: examId, name: `ParikshaHub scenario exam ${examId}`, shortName: examId.toUpperCase().slice(0, 40) }, { ok: [409] });
    // a retried request after a lost answer: the first attempt created the exam
    if (created.status === 409) await stack.admin.get(`/api/v1/exams/${examId}`);
    const centres = Math.min(450, Math.max(6, Math.round(n / 40)));
    const districts = DISTRICT_CODES.slice(0, Math.min(30, Math.max(3, Math.round(centres / 3))));
    const seedBatch = 25_000;
    for (let start = 0; start < n; start += seedBatch) {
      await stack.admin.post(`/api/v1/exams/${examId}/applications/seed`, { count: Math.min(seedBatch, n - start), startIndex: start, seed: tag, districts }, { timeoutMs: 900_000 });
    }
    const raw: Array<{ candidateId: string; rollNo: string; name: string; dob: string; postPrefs: string[]; submittedAt: string; needs: { groundFloor: boolean; scribe: boolean } }> = [];
    let cursor: string | undefined;
    do {
      const r = await stack.admin.get<{ items: typeof raw; nextCursor: string | null }>(`/api/v1/exams/${examId}/applications/export`, { query: { limit: 5000, cursor }, timeoutMs: 120_000 });
      raw.push(...r.body.items);
      cursor = r.body.nextCursor ?? undefined;
    } while (cursor);
    if (raw.length !== n) throw new Error(`seeded ${n} applicants but the export lists ${raw.length}`);
    world.cands = raw.map((c, index) => ({ index, candidateId: c.candidateId, rollNo: c.rollNo, name: c.name, dob: c.dob, postPrefs: c.postPrefs, submittedAt: c.submittedAt, needs: c.needs, shift: 0, responses: '' }));
    world.byRoll = new Map(world.cands.map((c) => [c.rollNo, c]));
  });

  await ctx.step('centres and a deterministic FULL allocation', async () => {
    const centres = Math.min(450, Math.max(6, Math.round(n / 40)));
    const districts = Math.min(30, Math.max(3, Math.round(centres / 3)));
    // every hand-off is an event: the allocation service must know the exam and hold every applicant before a run starts, or it
    // would legitimately seat the (partial) population it sees
    await until('the allocation service knows the exam', async () => ((await stack.admin.get(`/api/v1/exams/${examId}/allocation/summary`, { query: { centres: 'false' } })).body.shifts?.length ? true : false), { timeoutMs: 60_000, everyMs: 250 });
    await stack.admin.post(`/api/v1/exams/${examId}/allocation/centres/generate`, { seed: tag, centres, districts, targetCandidates: n }, { timeoutMs: 120_000 });
    await until(
      `the allocation service ingested ${n} applicants`,
      async () => ((await stack.admin.get(`/api/v1/exams/${examId}/allocation/summary`, { query: { centres: 'false' } })).body.applicants.active >= n ? true : false),
      { timeoutMs: Math.max(180_000, n * 2), everyMs: n > 20_000 ? 2000 : 500 },
    );
    const run = await roles.controller.post(`/api/v1/exams/${examId}/allocation/runs`, { kind: 'FULL', seed: tag });
    await until(
      'allocation run completes',
      async () => {
        const r = await roles.controller.get(`/api/v1/exams/${examId}/allocation/runs/${run.body.runId}`);
        if (r.body.state === 'FAILED') throw new Error(`allocation failed: ${JSON.stringify(r.body.error ?? r.body)}`);
        return ['COMPLETED', 'COMPLETE', 'DONE', 'UNCHANGED'].includes(r.body.state) ? r.body : false;
      },
      { timeoutMs: 600_000, everyMs: 500 },
    );
    const shiftOf = new Map<string, number>();
    let cursor: string | undefined;
    do {
      const r = await roles.controller.get<{ items: Array<{ rollNo: string; shift: number }>; nextCursor: string | null }>(`/api/v1/exams/${examId}/allocation/assignments`, { query: { limit: 5000, cursor }, timeoutMs: 120_000 });
      for (const a of r.body.items) shiftOf.set(a.rollNo, a.shift);
      cursor = r.body.nextCursor ?? undefined;
    } while (cursor);
    for (const c of world.cands) {
      const s = shiftOf.get(c.rollNo);
      if (!s) throw new Error(`${c.rollNo} has no seat after the allocation run`);
      c.shift = s;
    }
  });

  await ctx.step('answer key v1 (provisional, generated from the seed)', async () => {
    await stack.admin.post(`/api/v1/exams/${examId}/keys/versions/generate-demo`, { seed: tag });
    const v = await roles.keyExpert.get<{ shifts: Record<string, string[]> }>(`/api/v1/exams/${examId}/keys/versions/1`);
    for (const [shift, entries] of Object.entries(v.body.shifts)) world.key[Number(shift)] = entries;
  });

  await ctx.step(`${n} sheets uploaded by scan hubs, read by OMR and scored`, async () => {
    const hubs = Math.min(30, Math.max(1, Math.ceil(n / 1500)));
    const sim = stack.sim('scan-hub');
    const byHub = Array.from({ length: hubs }, (): SheetSpec[] => []);
    world.cands.forEach((c, i) => {
      c.responses = answersFor(tag, tag, c.rollNo);
      byHub[i % hubs]!.push({ rollNo: c.rollNo, shift: c.shift, responses: c.responses });
    });
    // Keep each control-plane request under the simulator's 2 MiB JSON body limit.
    const sheetsPerBatch = 8000;
    const uploadDeadline = Date.now() + Math.max(1_800_000, n * 100);
    const uploads = await Promise.allSettled(byHub.map(async (sheets, h) => {
      if (!sheets.length) return;
      const hubId = `H${String(h + 1).padStart(2, '0')}`;
      for (let start = 0; start < sheets.length; start += sheetsPerBatch) {
        const slice = sheets.slice(start, start + sheetsPerBatch);
        const batchId = `${examId}-${hubId}-${start / sheetsPerBatch + 1}`;
        for (let attempt = 1; ; attempt++) {
          const token = (await stack.admin.post<{ token: string }>('/api/v1/auth/mint', { role: 'hub', sub: `hub-${hubId}`, hubId })).body.token;
          const { jobId } = await sim.post('/_control/jobs', { examId, hubId, token, batchId, expectedSheets: slice.length, sheets: slice, chunkBytes: 65_536, concurrency: 12, seed: tag });
          let report;
          try {
            do {
              if (Date.now() > uploadDeadline) throw new Error(`scan hub ${hubId} did not complete ${batchId} before the upload deadline`);
              report = await sim.get(`/_control/jobs/${jobId}`);
              if (!report.done) await sleep(n > 20_000 ? 2000 : 500);
            } while (!report.done);
          } catch (error) {
            await sim.post(`/_control/jobs/${jobId}/cancel`, {}).catch((cancelError) => ctx.log(`could not cancel ${batchId}: ${errMsg(cancelError)}`));
            throw error;
          }
          if (report.state === 'DONE' && report.errors?.length === 0) break;
          if (attempt >= 6 || Date.now() > uploadDeadline) throw new Error(`scan hub ${hubId} could not complete ${batchId}: ${JSON.stringify(report.errors?.slice(0, 3))}`);
          // Retrying the same batch resumes incomplete uploads and skips stored sheets.
          ctx.log(`scan hub ${hubId} will retry ${batchId} (attempt ${attempt + 1}): ${String(report.errors?.[0]).slice(0, 120)}`);
        }
      }
    }));
    const uploadFailures = uploads.flatMap((result) => result.status === 'rejected' ? [errMsg(result.reason)] : []);
    if (uploadFailures.length) throw new Error(`sheet uploads failed: ${uploadFailures.join('; ')}`);
    await until(
      'every sheet is scored against key v1',
      async () => {
        const s = await roles.resultsOfficer.get(`/api/v1/exams/${examId}/scoring/summary`);
        const v = s.body.keyVersions?.[0];
        return v && v.scored >= n && s.body.sheets.eligible === n ? s.body : false;
      },
      { timeoutMs: 1_800_000, everyMs: 500 },
    );
  });

  return world;
}

/** Recruiting departments (two posts each, vacancies summing to the target). Secrets are returned once, here. */
export async function defineDepartments(world: World, o: { departments?: number; vacancies?: number } = {}): Promise<Department[]> {
  const count = o.departments ?? 40;
  const total = o.vacancies ?? defaultVacancies(world.n);
  const r = await world.stack.admin.post<{ departments: Array<{ deptId: string; name: string; secret?: string; posts: Array<{ postId: string; title: string; vacancies: number }> }> }>(
    `/api/v1/exams/${world.examId}/departments/generate`,
    { count, seed: world.tag, totalVacancies: total },
  );
  world.departments = r.body.departments.map((d) => ({
    deptId: d.deptId,
    name: d.name,
    secret: d.secret ?? '',
    posts: d.posts.map((p) => ({ postId: p.postId, deptId: d.deptId, title: p.title, vacancies: p.vacancies })),
  }));
  world.posts = world.departments.flatMap((d) => d.posts);
  return world.departments;
}

/* ----------------------------------------------------------------------------------------------------- the oracle */

export interface ExpectedRow {
  rollNo: string;
  candidateId: string;
  shift: number;
  rawX100: number;
  correct: number;
  wrong: number;
  blank: number;
  normalisedX100: number;
  rank: number;
  position: number;
  postId: string | null;
}

export interface Expectation {
  spec: NormSpec;
  /** sorted by position */
  rows: ExpectedRow[];
  byRoll: Map<string, ExpectedRow>;
  /** sha256 of the canonical tuples [rollNo, rank, position, normalisedX100, wrong, postId|null] in position order (what a revision's digest is) */
  digest: string;
  shiftStats: Record<number, { n: number; mean: number; sd: number }>;
  overall: { n: number; mean: number; sd: number };
  selectedCount: number;
}

/** Marks, normalisation (exact), merit order and selection of the whole exam, computed independently of every service. */
export function expectation(world: Pick<World, 'cands' | 'key' | 'posts'>, spec: NormSpec = {}): Expectation {
  const scored = world.cands.map((c) => ({ c, s: scoreSheet(c.responses, world.key[c.shift]!) }));
  const norm = normalise(
    scored.map((x) => ({ id: x.c.candidateId, shift: x.c.shift, rawX100: x.s.rawX100 })),
    spec,
  );
  const ranked = rankMerit(
    scored.map((x) => ({ id: x.c.candidateId, normalisedX100: norm.normalisedX100.get(x.c.candidateId)!, wrong: x.s.wrong, dob: x.c.dob, submittedAt: x.c.submittedAt, rollNo: x.c.rollNo, postPrefs: x.c.postPrefs })),
  );
  const vacancies: Record<string, number> = {};
  for (const p of world.posts) vacancies[p.postId] = p.vacancies;
  const chosen = selectByPreference(ranked, vacancies);
  const bySheet = new Map(scored.map((x) => [x.c.candidateId, x]));
  const rows: ExpectedRow[] = ranked.map((r) => {
    const x = bySheet.get(r.id)!;
    return {
      rollNo: x.c.rollNo,
      candidateId: x.c.candidateId,
      shift: x.c.shift,
      rawX100: x.s.rawX100,
      correct: x.s.correct,
      wrong: x.s.wrong,
      blank: x.s.blank,
      normalisedX100: r.normalisedX100,
      rank: r.rank,
      position: r.position,
      postId: chosen.get(r.id) ?? null,
    };
  });
  return {
    spec,
    rows,
    byRoll: new Map(rows.map((r) => [r.rollNo, r])),
    digest: sha256Hex(JSON.stringify(rows.map((r) => [r.rollNo, r.rank, r.position, r.normalisedX100, r.wrong, r.postId]))),
    shiftStats: norm.shiftStats,
    overall: norm.overall,
    selectedCount: chosen.size,
  };
}

/** Candidates whose rank, normalised marks or selection differ between two expectations (what a revision calls "changed"). */
export function changedBetween(prev: Expectation, next: Expectation): string[] {
  const out: string[] = [];
  for (const r of next.rows) {
    const p = prev.byRoll.get(r.rollNo);
    if (!p || p.rank !== r.rank || p.normalisedX100 !== r.normalisedX100 || p.postId !== r.postId) out.push(r.rollNo);
  }
  return out;
}

/** The selected rolls of every post (sorted by position), for department notices. */
export function selectedByPost(exp: Expectation): Map<string, ExpectedRow[]> {
  const m = new Map<string, ExpectedRow[]>();
  for (const r of exp.rows) if (r.postId) m.set(r.postId, [...(m.get(r.postId) ?? []), r]);
  return m;
}

/* ------------------------------------------------------------------------------------------------ publication */

export interface NormRun {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  state: string;
  eligible: number | null;
  inputDigest: string | null;
}

/** Spec version n+1 (versioned data, with a mandatory reason). Overrides pin a shift's mean/sd in MARKS. */
export async function postSpec(world: World, spec: NormSpec, reason: string): Promise<number> {
  const r = await world.roles.resultsOfficer.post<{ version: number }>(`/api/v1/exams/${world.examId}/scoring/normalisation/specs`, { spec, reason });
  world.specs.set(r.body.version, spec);
  return r.body.version;
}

/** Makes the latest key version final (idempotent). */
export async function finaliseKey(world: World, version = world.keyVersion): Promise<void> {
  await world.roles.keyExpert.post(`/api/v1/exams/${world.examId}/keys/versions/${version}/finalise`, {});
  // scoring learns it from key.finalised: a final normalisation asked for earlier would be refused
  await until(
    `scoring knows key v${version} is final`,
    async () => {
      const s = await world.roles.resultsOfficer.get(`/api/v1/exams/${world.examId}/scoring/summary`);
      return s.body.finalKeyVersion === version && s.body.pendingScoring === 0;
    },
    { timeoutMs: 300_000, everyMs: 300 },
  );
}

/** A FINAL normalisation run for (latest key, spec version): refused by scoring unless the key is final and scanning is complete. Waits for DONE. */
export async function finalNormalisation(world: World, specVersion?: number): Promise<NormRun> {
  const ro = world.roles.resultsOfficer;
  const r = await ro.post<{ normRunId: string; reasons?: string[] }>(`/api/v1/exams/${world.examId}/scoring/normalisation/runs`, { final: true, ...(specVersion ? { specVersion } : {}) }, { ok: [409] });
  if (r.status === 409) throw new Error(`final normalisation refused: ${JSON.stringify(r.body.reasons ?? r.body)}`);
  return until(
    `normalisation run ${r.body.normRunId} is DONE`,
    async () => {
      const x = await ro.get<NormRun>(`/api/v1/exams/${world.examId}/scoring/normalisation/runs/${r.body.normRunId}`);
      if (x.body.state === 'FAILED') throw new Error(`normalisation failed: ${JSON.stringify(x.body)}`);
      return x.body.state === 'DONE' ? x.body : false;
    },
    { timeoutMs: 600_000, everyMs: 300 },
  );
}

export interface Manifest {
  revision: number;
  kind: 'INITIAL' | 'CORRECTION';
  status: string;
  live: boolean;
  visible: boolean;
  publishAt: string;
  publishedAt: string | null;
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  count: number | null;
  digest: string | null;
  reason: string | null;
  previousRevision: number | null;
  changedCount: number;
  lookupReady: boolean;
  supersededBy: number | null;
  createdAt: string;
  stagedAt: string | null;
}

export async function getRevision(world: World, revision: number): Promise<Manifest> {
  return (await world.roles.resultsOfficer.get<Manifest>(`/api/v1/exams/${world.examId}/results/revisions/${revision}`)).body;
}

export interface StagedRevision {
  manifest: Manifest;
  /** wall-clock ms from asking for the revision until the lookup service held every row and acknowledged it */
  stagingMs: number;
}

/**
 * Asks for a numbered revision (publication gate -> staging job -> sealed rows in the lookup service) and waits until the read model
 * acknowledges it. Never advances the clock: whether the revision is visible depends only on publishAt versus the exam clock.
 */
export async function stageRevision(world: World, o: { normRunId: string; publishAt: string; reason?: string }): Promise<StagedRevision> {
  const t0 = Date.now();
  const post = () => world.roles.resultsOfficer.post<Manifest & { blockers?: string[]; error?: { code?: string; details?: { blockers?: string[] } } }>(`/api/v1/exams/${world.examId}/results/revisions`, { normRunId: o.normRunId, publishAt: o.publishAt, ...(o.reason ? { reason: o.reason } : {}) }, { ok: [409, 422] });
  let r = await post();
  // The marks travel from scoring to the results service as events. Staged right after the normalisation, the preflight may still be counting them
  // ("MARKS_INCOMPLETE: 0 of 200 received"): that is the gate doing its job, so wait for the events and ask again (any other refusal is final).
  const marksStillComing = (b: typeof r.body): boolean => b?.error?.code === 'PREFLIGHT_FAILED' && (b.error.details?.blockers ?? []).length > 0 && (b.error.details?.blockers ?? []).every((x) => x.startsWith('MARKS_INCOMPLETE'));
  for (let i = 0; i < 240 && r.status === 409 && marksStillComing(r.body); i++) {
    await sleep(1000);
    r = await post();
  }
  if (r.status !== 202) throw new Error(`staging refused (${r.status}): ${JSON.stringify(r.body).slice(0, 600)}`);
  const revision = r.body.revision;
  const manifest = await until(
    `revision ${revision} staged and acknowledged by the lookup service`,
    async () => {
      const m = await getRevision(world, revision);
      if (m.status === 'WITHDRAWN') throw new Error(`revision ${revision} was withdrawn while staging`);
      return m.lookupReady && m.digest ? m : false;
    },
    { timeoutMs: 900_000, everyMs: 200 },
  );
  return { manifest, stagingMs: Date.now() - t0 };
}

/** Waits until the results service has RECORDED the revision as published (it only records: the minute itself needs nobody). */
export async function waitPublished(world: World, revision: number, timeoutMs = 120_000): Promise<Manifest> {
  return until(`revision ${revision} recorded as published`, async () => ((await getRevision(world, revision)).status === 'PUBLISHED' ? getRevision(world, revision) : false), { timeoutMs, everyMs: 200 });
}

/** The exam clock "now" in ms, from the platform (not from this machine). */
export async function examNowMs(world: World): Promise<number> {
  return Date.parse((await world.stack.clock.get(world.examId)).now);
}

/* ------------------------------------------------------------------------------------------------------ lookups */

export interface LookupBody {
  rollNo: string;
  name: string;
  revision: number;
  publishedAt: string;
  kind: string | null;
  keyVersion: number;
  specVersion: number;
  marks: { rawX100: number; correct: number; wrong: number; blank: number; normalisedX100: number; shift: number };
  rank: number;
  selection: { deptId: string; postId: string; postTitle: string } | null;
  revisions: Array<{
    revision: number;
    publishedAt: string;
    kind: string | null;
    reason: string | null;
    normalisedX100: number;
    rank: number;
    selection: { deptId: string; postId: string } | null;
    change: { prevRevision: number; prevRank: number | null; prevNormalisedX100: number | null; prevSelection: unknown } | null;
  }>;
  explain: null | {
    prev: { keyVersion: number; specVersion: number; rawX100: number; normalisedX100: number };
    rawDeltaX100: number;
    normalisedDeltaX100: number;
    reasons: unknown[];
    normalisation: null | { shift: number; prevShiftMean: number; prevShiftSd: number; shiftMean: number; shiftSd: number };
  };
  sheet: { available: boolean };
}

const ALLOWED_DOC_KEYS = new Set(['rollNo', 'name', 'revision', 'publishedAt', 'kind', 'keyVersion', 'specVersion', 'marks', 'rank', 'selection', 'revisions', 'explain', 'sheet']);
const ALLOWED_425_KEYS = new Set(['code', 'publishAt', 'error']);

export interface RawLookup {
  rollNo: string;
  status: number;
  body: any;
  headers: Record<string, string>;
  /** local wall clock when the request was started / the response was complete */
  startMs: number;
  endMs: number;
  wrongDob: boolean;
  error?: string;
}

const AGENTS = new Map<string, http.Agent>();
function agentFor(base: string, sockets: number): http.Agent {
  const key = `${base}:${sockets}`;
  let a = AGENTS.get(key);
  if (!a) AGENTS.set(key, (a = new http.Agent({ keepAlive: true, maxSockets: sockets, maxFreeSockets: Math.min(sockets, 256) })));
  return a;
}
/** Closes the keep-alive sockets of the lookup clients (a scenario must not leave the process hanging). */
export function closeLookupAgents(): void {
  for (const a of AGENTS.values()) a.destroy();
  AGENTS.clear();
}

/** Transport-level failures that never produced an answer (the edge closes every connection, so a crowd opens thousands of them). */
export const transport = { retried: 0, failed: 0 };

/** Connection-level errors (reset, broken pipe, refused, timeout) carry no answer: a real client simply asks again. */
const isTransportError = (e: string): boolean => /ECONNRESET|EPIPE|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|timeout|aggregate|^$/i.test(e);

const errText = (e: unknown): string => {
  const x = e as { code?: string; message?: string; name?: string; errors?: unknown[] };
  return x?.code ?? (x?.message || x?.name || (Array.isArray(x?.errors) ? 'AggregateError' : 'error'));
};

/**
 * One public lookup (roll number + DOB). Every call pretends to come from a different visitor (X-Forwarded-For): the edge rate-limits per address.
 * A connection error is retried (up to 2 times, counted in `transport`): it is not an answer, so it is neither a right nor a wrong one.
 */
export async function lookupOnce(base: string, examId: string, rollNo: string, dob: string, o: { visitor: string; sockets?: number; timeoutMs?: number; wrongDob?: boolean; retries?: number }): Promise<RawLookup> {
  let r = await lookupAttempt(base, examId, rollNo, dob, o);
  for (let k = 0; k < (o.retries ?? 2) && r.error && isTransportError(r.error); k++) {
    transport.retried++;
    await sleep(25 * (k + 1));
    r = await lookupAttempt(base, examId, rollNo, dob, o);
  }
  if (r.error) transport.failed++;
  return r;
}

function lookupAttempt(base: string, examId: string, rollNo: string, dob: string, o: { visitor: string; sockets?: number; timeoutMs?: number; wrongDob?: boolean }): Promise<RawLookup> {
  return new Promise((resolve) => {
    const u = new URL(base);
    const payload = JSON.stringify({ rollNo, dob });
    const startMs = Date.now();
    const done = (r: Partial<RawLookup>) => resolve({ rollNo, status: 0, body: null, headers: {}, startMs, endMs: Date.now(), wrongDob: o.wrongDob ?? false, ...r });
    const req = http.request(
      {
        // "localhost" may resolve to ::1 first while the edge listens on IPv4 only: under load the dual-stack fallback itself fails
        host: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname,
        port: u.port || 80,
        path: `/api/v1/exams/${examId}/results/lookup`,
        method: 'POST',
        agent: agentFor(base, o.sockets ?? 256),
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-forwarded-for': o.visitor, accept: 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: unknown = text;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            /* keep text */
          }
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
          done({ status: res.statusCode ?? 0, body, headers });
        });
        res.on('error', (e) => done({ error: errText(e) }));
      },
    );
    req.setTimeout(o.timeoutMs ?? 20_000, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => done({ error: errText(e) }));
    req.end(payload);
  });
}

/** A deterministic pseudo-address per request, so thousands of lookups look like thousands of visitors. */
export const visitorAddress = (i: number): string => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${(i & 255) || 1}`;

/** Why a 200 body is wrong for this candidate, or [] when it equals the oracle (and leaks nothing else). */
export function lookupProblems(body: LookupBody, c: Candidate, exp: ExpectedRow, w: { revision: number; publishAt: string; keyVersion?: number; specVersion?: number }): string[] {
  const p: string[] = [];
  const bad = (what: string) => p.push(`${c.rollNo}: ${what}`);
  if (!body || typeof body !== 'object') return [`${c.rollNo}: body is not an object`];
  for (const k of Object.keys(body)) if (!ALLOWED_DOC_KEYS.has(k)) bad(`unexpected field "${k}"`);
  if (body.rollNo !== c.rollNo) bad(`rollNo ${body.rollNo}`);
  if (body.name !== c.name) bad(`name ${body.name}`);
  if (body.revision !== w.revision) bad(`revision ${body.revision} != ${w.revision}`);
  if (body.publishedAt !== w.publishAt) bad(`publishedAt ${body.publishedAt} != ${w.publishAt}`);
  if (w.keyVersion !== undefined && body.keyVersion !== w.keyVersion) bad(`keyVersion ${body.keyVersion}`);
  if (w.specVersion !== undefined && body.specVersion !== w.specVersion) bad(`specVersion ${body.specVersion}`);
  const m = body.marks;
  if (!m) bad('no marks');
  else {
    if (m.rawX100 !== exp.rawX100) bad(`rawX100 ${m.rawX100} != ${exp.rawX100}`);
    if (m.correct !== exp.correct || m.wrong !== exp.wrong || m.blank !== exp.blank) bad(`correct/wrong/blank ${m.correct}/${m.wrong}/${m.blank} != ${exp.correct}/${exp.wrong}/${exp.blank}`);
    if (m.normalisedX100 !== exp.normalisedX100) bad(`normalisedX100 ${m.normalisedX100} != ${exp.normalisedX100}`);
    if (m.shift !== exp.shift) bad(`shift ${m.shift} != ${exp.shift}`);
  }
  if (body.rank !== exp.rank) bad(`rank ${body.rank} != ${exp.rank}`);
  if ((body.selection?.postId ?? null) !== exp.postId) bad(`selection ${body.selection?.postId ?? null} != ${exp.postId}`);
  if (!Array.isArray(body.revisions) || body.revisions.length === 0 || body.revisions[body.revisions.length - 1]!.revision !== w.revision) bad('revision history does not end with the current revision');
  if (JSON.stringify(body).includes(c.dob)) bad('the response echoes the date of birth');
  if (body.sheet?.available !== true || JSON.stringify(body).toLowerCase().includes('imagekey')) bad('sheet marker missing or image key exposed');
  return p;
}

/** What a closed gate may say: the announced minute and nothing else (no marks, name, rank, headers or cacheable validators). */
export function closedGateProblems(r: RawLookup, c: Candidate, publishAt: string): string[] {
  const p: string[] = [];
  const bad = (what: string) => p.push(`${c.rollNo}: ${what}`);
  if (r.status !== 425) return [`${c.rollNo}: status ${r.status} instead of 425`];
  const b = r.body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') return [`${c.rollNo}: 425 body is not JSON`];
  for (const k of Object.keys(b)) if (!ALLOWED_425_KEYS.has(k)) bad(`425 body field "${k}"`);
  if (b.code !== 'NOT_YET_PUBLISHED') bad(`code ${String(b.code)}`);
  if (b.publishAt !== publishAt) bad(`publishAt ${String(b.publishAt)} != ${publishAt}`);
  const text = JSON.stringify(b).toLowerCase();
  for (const needle of [c.name.toLowerCase(), 'normalised', 'rank', 'marks', 'rawx100']) if (needle && text.includes(needle)) bad(`425 body mentions "${needle}"`);
  const cc = (r.headers['cache-control'] ?? '').toLowerCase();
  if (!cc.includes('no-store')) bad(`cache-control "${cc}" is cacheable`);
  for (const h of ['etag', 'last-modified', 'age', 'expires', 'set-cookie', 'x-cache', 'link']) if (r.headers[h] !== undefined) bad(`header ${h} present`);
  const headerText = Object.values(r.headers).join('\n').toLowerCase();
  for (const needle of [c.name.toLowerCase(), c.rollNo.toLowerCase(), c.dob]) if (needle && headerText.includes(needle)) bad('a header carries candidate data');
  return p;
}

export interface BurstOptions {
  base: string;
  examId: string;
  /** candidates to cycle through (shuffled once, then repeatedly) */
  cands: Candidate[];
  concurrency: number;
  /** wall-clock ms at which the burst stops launching new requests */
  untilMs: number;
  rng: Rng;
  /** share of requests that carry a wrong date of birth (answered like an unknown candidate, never with data); at most 4 per roll number (the edge locks a roll after repeated wrong proofs) */
  wrongDobShare?: number;
  /** each worker waits this many ms between requests (0 = as fast as the answers come) */
  pauseMs?: number;
  /** stop after this many requests in total (0 = until untilMs) */
  maxRequests?: number;
  /** also stop as soon as this says so (checked before every request): lets a stream run until it has seen enough answers, however slow the platform is */
  stop?: () => boolean;
  /** offsets the pseudo visitor addresses so concurrent bursts never share one */
  visitorBase?: number;
}

/**
 * Closed-loop workers firing lookups until `untilMs`. Every answer is handed to `onResult` (and not kept): the caller judges it against the clock.
 * Returns how many requests were made.
 */
export async function burst(o: BurstOptions, onResult: (r: RawLookup, c: Candidate) => void): Promise<number> {
  let seq = 0;
  const order = o.rng.shuffle([...o.cands]);
  const wrongSent = new Map<string, number>();
  const wrongDob = (dob: string): string => (dob.slice(0, 4) === '1990' ? '1991' : '1990') + dob.slice(4);
  await Promise.all(
    Array.from({ length: o.concurrency }, async () => {
      while (Date.now() < o.untilMs && (!o.maxRequests || seq < o.maxRequests) && !o.stop?.()) {
        const i = seq++;
        const c = order[i % order.length]!;
        let wrong = (o.wrongDobShare ?? 0) > 0 && i >= order.length && ((i * 2654435761) >>> 0) % 1000 < (o.wrongDobShare ?? 0) * 1000;
        if (wrong) {
          const k = wrongSent.get(c.rollNo) ?? 0;
          if (k >= 4) wrong = false;
          else wrongSent.set(c.rollNo, k + 1);
        }
        const r = await lookupOnce(o.base, o.examId, c.rollNo, wrong ? wrongDob(c.dob) : c.dob, { visitor: visitorAddress((o.visitorBase ?? 1) + i), sockets: o.concurrency + 8, wrongDob: wrong });
        onResult(r, c);
        if (o.pauseMs) await sleep(o.pauseMs);
      }
    }),
  );
  return seq;
}

/** One lookup of every candidate (bounded concurrency): used for the exhaustive before/after sweeps. */
export async function sweep(base: string, examId: string, cands: Candidate[], concurrency: number, visitorBase = 1): Promise<RawLookup[]> {
  return pmap(cands, concurrency, (c, i) => lookupOnce(base, examId, c.rollNo, c.dob, { visitor: visitorAddress(visitorBase + i), sockets: concurrency + 8 }));
}

export function latencyStats(rs: ReadonlyArray<Pick<RawLookup, 'startMs' | 'endMs'>>): { n: number; p50: number; p95: number; p99: number; max: number } {
  const l = rs.map((r) => r.endMs - r.startMs).sort((a, b) => a - b);
  return { n: l.length, p50: pct(l, 50), p95: pct(l, 95), p99: pct(l, 99), max: l[l.length - 1] ?? 0 };
}

/* --------------------------------------------------------------------------------------------- platform probes */

/** Keys matching a pattern in the platform's Redis (read-only), or null when Redis is not reachable from here. Used to prove "nothing is cached while the gate is closed". */
export async function redisKeys(pattern: string, stackBase: string): Promise<string[] | null> {
  const base = new URL(stackBase);
  const defaultStack = ['localhost', '127.0.0.1'].includes(base.hostname) && base.port === '8080';
  const redisUrl = process.env.REDIS_URL ?? (defaultStack ? 'redis://localhost:6379' : null);
  if (!redisUrl) return null;
  const { default: Redis } = await import('ioredis');
  const r = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500, retryStrategy: () => null });
  r.on('error', () => undefined);
  try {
    await r.connect();
    const out: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await r.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
      cursor = next;
      out.push(...keys);
    } while (cursor !== '0' && out.length < 100_000);
    return out;
  } catch {
    return null;
  } finally {
    r.disconnect();
  }
}

/** Status of an endpoint of a stopped service: 503/502 or no connection at all, never a normal answer. */
export async function statusOf(http: Http, p: string): Promise<number> {
  try {
    return (await http.get(p, { ok: [400, 401, 403, 404, 409, 425, 500, 502, 503, 504], timeoutMs: 10_000 })).status;
  } catch (e) {
    return e instanceof HttpError ? e.status : 0;
  }
}

/** Counts of events of an exam by (type, version) from the ledger: proof that something was (or was not) emitted. */
export async function ledgerCounts(world: Pick<World, 'stack' | 'examId'>): Promise<Record<string, number>> {
  const r = await world.stack.admin.get<{ byType: Array<{ type: string; version: number; n: number }> }>('/api/v1/history/stats', { query: { examId: world.examId } });
  const out: Record<string, number> = {};
  for (const x of r.body.byType) out[`${x.type}.v${x.version}`] = x.n;
  return out;
}

/* --------------------------------------------------------------------------------------------------- campaigns */

export interface CampaignParams {
  windowSeconds?: number;
  smsReceiptTimeoutSec?: number;
  waReceiptTimeoutSec?: number;
  smsRatePerSec?: number;
  waRatePerSec?: number;
  kind?: 'RESULT' | 'RESULT_REVISED';
}

/** Creates/updates the notification campaign of a revision BEFORE it is published (window, receipt time-outs are scaled down for scenarios). */
export async function configureCampaign(world: World, revision: number, p: CampaignParams): Promise<any> {
  const r = await world.roles.resultsOfficer.post(`/api/v1/exams/${world.examId}/notifications/campaigns`, { revision, ...p });
  return r.body.campaign;
}

export async function campaignOf(world: World, revision: number): Promise<any | null> {
  const list = await world.roles.resultsOfficer.get<{ campaigns: Array<{ id: string; revision: number }> }>(`/api/v1/exams/${world.examId}/notifications/campaigns`);
  const c = list.body.campaigns.find((x) => x.revision === revision);
  if (!c) return null;
  return (await world.roles.resultsOfficer.get(`/api/v1/exams/${world.examId}/notifications/campaigns/${c.id}`)).body;
}

/**
 * Waits until the campaign of a revision is COMPLETE. `timeoutMs` is how long it may go WITHOUT PROGRESS (any change of its counters: sent, delivered,
 * fallen back, reached): a slow, starved machine is not a failure, a campaign that stopped moving is. An absolute cap (45 minutes, or three times
 * the stall budget when that is longer) still ends the wait.
 */
export async function waitCampaignComplete(world: World, revision: number, timeoutMs: number): Promise<any> {
  const capMs = Math.max(45 * 60_000, 3 * timeoutMs);
  const t0 = Date.now();
  let lastMove = t0;
  let signature = '';
  let lastErr: unknown;
  let seen: any = null;
  for (;;) {
    try {
      const c = await campaignOf(world, revision);
      seen = c;
      if (c && c.state === 'COMPLETE') return c;
      const sig = c ? JSON.stringify([c.state, c.reached, c.pending, c.fallbacks, c.targets, c.actual]) : 'no campaign yet';
      if (sig !== signature) {
        signature = sig;
        lastMove = Date.now();
      }
    } catch (e) {
      lastErr = e;
    }
    const now = Date.now();
    const state = seen ? `state ${seen.state}, reached ${seen.reached}, pending ${seen.pending}` : 'no campaign';
    if (now - lastMove > timeoutMs) throw new Error(`no progress for ${Math.round(timeoutMs / 1000)}s waiting for: notification campaign of revision ${revision} completes (${state})${lastErr ? ` (last error: ${(lastErr as Error).message})` : ''}`);
    if (now - t0 > capMs) throw new Error(`timed out after ${Math.round(capMs / 1000)}s waiting for: notification campaign of revision ${revision} completes (${state}; it was still making progress)`);
    await sleep(1000);
  }
}

/** The window the capacity planner is given so that the exam asks for the brief's 500 messages/second at any size (9 lakh in 30 minutes = 1,800 s). */
export const windowFor = (targets: number): number => Math.max(1, Math.ceil(targets / 500));

/* ----------------------------------------------------------------------------------------------- departments */

export interface DeptWiring {
  /** the id the department simulator knows a department by (unique per exam, so scenarios never touch each other's switches) */
  alias: (deptId: string) => string;
  baseUrl: string;
  setDown: (deptId: string, down: boolean) => Promise<void>;
  received: (deptId: string) => Promise<DeptReceived>;
}

export interface DeptReceived {
  examId: string;
  deptId: string;
  events: Array<{ eventId: string; seq: number; revision: number | null; kind: string | null; deliveries: number; firstReceivedAt: string }>;
  received: number;
  deliveries: number;
  duplicates: number;
  signatureFailures: number;
  staleTimestamps: number;
  unverified: number;
  malformed: number;
  outOfOrder: number;
  gaps: number[];
  maxSeq: number;
  rejectedWhileDown: number;
}

const EMPTY_RECEIVED = (examId: string, deptId: string): DeptReceived => ({ examId, deptId, events: [], received: 0, deliveries: 0, duplicates: 0, signatureFailures: 0, staleTimestamps: 0, unverified: 0, malformed: 0, outOfOrder: 0, gaps: [], maxSeq: 0, rejectedWhileDown: 0 });

/**
 * Points every department of the world at the department simulator (one unique endpoint per department and exam) and hands the simulator
 * each department's HMAC secret, exactly as a real department would configure its own server.
 */
export async function wireDepartments(world: World): Promise<DeptWiring> {
  const baseUrl = await simUrlForPlatform('department-endpoint', DEPT_SIM_PORT);
  const alias = (deptId: string) => `${world.examId}.${deptId}`.slice(0, 64);
  const sim = world.stack.sim('department-endpoint');
  const secrets: Record<string, string> = {};
  for (const d of world.departments) secrets[alias(d.deptId)] = d.secret;
  await sim.configure({ secrets });
  await pmap(world.departments, 8, (d) =>
    world.stack.admin.put(`/api/v1/exams/${world.examId}/departments/${d.deptId}`, { name: d.name, webhookUrl: `${baseUrl}/hook/${alias(d.deptId)}`, posts: [] }),
  );
  return {
    alias,
    baseUrl,
    setDown: async (deptId, down) => {
      await world.stack.admin.put(`/api/v1/ops/sim/department-endpoint/_control/dept/${encodeURIComponent(alias(deptId))}`, { down });
    },
    received: async (deptId) => {
      const r = await sim.get('/_received', { deptId: alias(deptId), examId: world.examId });
      return (r.deptId ? r : EMPTY_RECEIVED(world.examId, deptId)) as DeptReceived;
    },
  };
}

export interface FeedEntry {
  seq: number;
  eventId: string;
  kind: 'SELECTION_LIST' | 'SELECTION_REVISION';
  revision: number;
  reason: string;
  timestamp: number;
  signature: string | null;
  rawBody: string;
  body: DeptNoticeBody;
  delivery: { state: 'PENDING' | 'DELIVERED' | 'DEAD'; attempts: number; deliveredAt: string | null; lastStatus: number | null; lastError: string | null };
}

export interface DeptNoticeBody {
  eventId: string;
  seq: number;
  kind: string;
  exam: string;
  revision: number;
  reason: string;
  publishedAt: string;
  department: { id: string; name: string };
  posts: Array<{ postId: string; title: string; vacancies: number; selected: Array<{ rollNo: string; name: string; rank: number; normalisedX100: number }>; added: string[]; removed: string[] }>;
  digest: string;
}

/** The department's pull API: every notification after a cursor, in order, each with the signed bytes. */
export async function pullFeed(http: Http, examId: string, deptId: string, afterSeq = 0): Promise<{ headSeq: number; entries: FeedEntry[] }> {
  const out: FeedEntry[] = [];
  let cursor = afterSeq;
  let head = 0;
  for (;;) {
    const r = await http.get<{ headSeq: number; nextAfterSeq: number; hasMore: boolean; entries: FeedEntry[] }>(`/api/v1/exams/${examId}/departments/${deptId}/feed`, { query: { afterSeq: cursor, limit: 100 } });
    out.push(...r.body.entries);
    head = r.body.headSeq;
    if (!r.body.hasMore) break;
    cursor = r.body.nextAfterSeq;
  }
  return { headSeq: head, entries: out };
}

/**
 * What a department does with a signed notification (the documented procedure, implemented here independently of the platform):
 * recompute v1=hex(HMAC-SHA256(secret, timestamp + "." + rawBody)), compare in constant time, reject a timestamp more than 5 minutes
 * from its own clock, and check the body's digest.
 */
export function verifyNotification(secret: string, e: { timestamp: number | string; signature: string | null; rawBody: string }, nowSeconds: number, maxSkewSeconds = 300): { ok: boolean; why?: string } {
  if (!e.signature) return { ok: false, why: 'no signature' };
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${e.timestamp}.${e.rawBody}`).digest('hex')}`);
  const given = Buffer.from(e.signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, why: 'signature mismatch' };
  if (Math.abs(nowSeconds - Number(e.timestamp)) > maxSkewSeconds) return { ok: false, why: `timestamp ${e.timestamp} is ${Math.abs(nowSeconds - Number(e.timestamp))} s from now` };
  return { ok: true };
}

/** sha256 of JSON [[postId, [[rollNo, rank, normalisedX100], ...sorted by (rank, rollNo)]], ...posts sorted by postId] (documented in the department contract). */
export function noticeDigest(posts: DeptNoticeBody['posts']): string {
  const canon = [...posts]
    .sort((a, b) => (a.postId < b.postId ? -1 : a.postId > b.postId ? 1 : 0))
    .map((p) => [p.postId, [...p.selected].sort((a, b) => a.rank - b.rank || (a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0)).map((s) => [s.rollNo, s.rank, s.normalisedX100])]);
  return sha256Hex(JSON.stringify(canon));
}

/** What a department's notice must say about a revision, from the oracle: per post the selected list (merit order) and the delta against the previous revision. */
export function expectedNotice(world: Pick<World, 'posts'>, dept: Department, exp: Expectation, prev: Expectation | null): DeptNoticeBody['posts'] {
  const now = selectedByPost(exp);
  const before = prev ? selectedByPost(prev) : new Map<string, ExpectedRow[]>();
  return [...dept.posts]
    .sort((a, b) => (a.postId < b.postId ? -1 : 1))
    .map((p) => {
      const sel = now.get(p.postId) ?? [];
      const was = new Set((before.get(p.postId) ?? []).map((r) => r.rollNo));
      const is = new Set(sel.map((r) => r.rollNo));
      return {
        postId: p.postId,
        title: p.title,
        vacancies: p.vacancies,
        selected: sel.map((r) => ({ rollNo: r.rollNo, name: '', rank: r.rank, normalisedX100: r.normalisedX100 })),
        added: sel.filter((r) => !was.has(r.rollNo)).map((r) => r.rollNo).sort(),
        removed: [...was].filter((r) => !is.has(r)).sort(),
      };
    });
}

/** Departments whose selection (any post) differs between two expectations: the ones a correction really affects. */
export function affectedDepartments(world: Pick<World, 'posts' | 'departments'>, prev: Expectation, next: Expectation): string[] {
  const a = selectedByPost(prev);
  const b = selectedByPost(next);
  const out = new Set<string>();
  for (const p of world.posts) {
    const x = (a.get(p.postId) ?? []).map((r) => r.rollNo).sort().join(',');
    const y = (b.get(p.postId) ?? []).map((r) => r.rollNo).sort().join(',');
    if (x !== y) out.add(p.deptId);
  }
  return [...out].sort();
}

/* ------------------------------------------------------------------------------- composite publication flows */

/** A wrong normalisation spec for one shift: the mean pinned too high and the spread too narrow (what a bad parameter sheet looks like). */
export function wrongSpecFor(exp: Expectation, shift: number, k = 1): NormSpec {
  const s = exp.shiftStats[shift]!;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return { overrides: { [String(shift)]: { mean: r2(s.mean + 3 * k), sd: r2(Math.max(0.5, s.sd * (k === 1 ? 0.6 : 0.4))) } } };
}

export interface Published {
  specVersion: number;
  spec: NormSpec;
  exp: Expectation;
  run: NormRun;
  manifest: Manifest;
  publishAt: string;
  stagingMs: number;
}

/**
 * Departments, final key, (optionally) a normalisation spec, a FINAL run, a staged revision and the exam clock moved past its minute.
 * Returns once the results service has recorded the publication. The campaign of the revision is configured with scaled-down receipt time-outs.
 */
export async function publishRevision(
  world: World,
  o: { spec?: NormSpec; specReason?: string; reason?: string; publishInMs?: number; advanceClock?: boolean; campaign?: boolean; waitRecorded?: boolean } = {},
): Promise<Published> {
  const { ctx } = world;
  let specVersion = Math.max(...world.specs.keys());
  if (o.spec) specVersion = await postSpec(world, o.spec, o.specReason ?? 'normalisation spec for this revision');
  const spec = world.specs.get(specVersion) ?? {};
  const run = await finalNormalisation(world, specVersion);
  const exp = expectation(world, spec);
  const now = await examNowMs(world);
  const publishAt = new Date(Math.ceil((now + (o.publishInMs ?? 3_600_000)) / 1000) * 1000).toISOString();
  const staged = await stageRevision(world, { normRunId: run.normRunId, publishAt, reason: o.reason });
  const revision = staged.manifest.revision;
  if (o.campaign !== false) await configureCampaign(world, revision, { windowSeconds: windowFor(world.n), smsReceiptTimeoutSec: 4, waReceiptTimeoutSec: 25 });
  ctx.log(`revision ${revision} (${staged.manifest.kind}) staged in ${staged.stagingMs} ms: digest ${staged.manifest.digest!.slice(0, 12)}…, ${staged.manifest.changedCount} changed`);
  let manifest = staged.manifest;
  if (o.advanceClock !== false) {
    await world.stack.clock.setTo(world.examId, new Date(Date.parse(publishAt) + 1000).toISOString());
    if (o.waitRecorded !== false) manifest = await waitPublished(world, revision);
  }
  return { specVersion, spec, exp, run, manifest, publishAt, stagingMs: staged.stagingMs };
}

/** Looks up (a sample of) every candidate and compares each answer with the oracle; the documents are returned for further checks. */
export async function verifyLookups(
  world: World,
  exp: Expectation,
  w: { revision: number; publishAt: string; keyVersion?: number; specVersion?: number },
  o: { max?: number; concurrency?: number; visitorBase?: number } = {},
): Promise<{ problems: string[]; docs: Map<string, LookupBody>; total: number }> {
  const max = o.max ?? 30_000;
  const cands = world.cands.length <= max ? world.cands : world.ctx.rng.shuffle([...world.cands]).slice(0, max);
  const rs = await sweep(world.crowd.base, world.examId, cands, o.concurrency ?? 48, o.visitorBase ?? 20_000_000);
  const problems: string[] = [];
  const docs = new Map<string, LookupBody>();
  rs.forEach((r, i) => {
    const c = cands[i]!;
    if (r.status !== 200) return void problems.push(`${c.rollNo}: status ${r.status} ${r.error ?? ''}`);
    docs.set(c.rollNo, r.body as LookupBody);
    problems.push(...lookupProblems(r.body as LookupBody, c, exp.byRoll.get(c.rollNo)!, w));
  });
  return { problems, docs, total: cands.length };
}

/* ------------------------------------------------------------------------------------------------ merit lists */

export interface MeritRow {
  position: number;
  rank: number;
  rollNo: string;
  name: string;
  normalisedX100: number;
  rawX100: number;
  wrong: number;
  shift: number;
  selection: { deptId: string; postId: string; postTitle: string } | null;
}

/** Every row of a published revision's merit list, paged by position (results desk API). */
export async function readMerit(world: World, revision: number): Promise<{ rows: MeritRow[]; digest: string; count: number; valid: boolean; supersededBy: number | null }> {
  const rows: MeritRow[] = [];
  let cursor = 0;
  let head: { digest: string; count: number; valid: boolean; supersededBy: number | null } | null = null;
  for (;;) {
    const r = await world.roles.resultsOfficer.get<{ digest: string; count: number; valid: boolean; supersededBy: number | null; items: MeritRow[]; nextCursor: number | null }>(`/api/v1/exams/${world.examId}/results/merit`, {
      query: { revision, limit: 1000, cursor },
      timeoutMs: 120_000,
    });
    head = { digest: r.body.digest, count: r.body.count, valid: r.body.valid, supersededBy: r.body.supersededBy };
    rows.push(...r.body.items);
    if (r.body.nextCursor === null || r.body.items.length === 0) break;
    cursor = r.body.nextCursor;
  }
  return { rows, ...head! };
}

/** The selection lists of a revision as postId -> roll numbers (merit order). */
export async function readSelections(world: World, revision: number): Promise<Map<string, string[]>> {
  const r = await world.roles.resultsOfficer.get<{ departments: Array<{ posts: Array<{ postId: string; selected: Array<{ rollNo: string }> }> }> }>(`/api/v1/exams/${world.examId}/results/selections`, { query: { revision }, timeoutMs: 120_000 });
  const m = new Map<string, string[]>();
  for (const d of r.body.departments) for (const p of d.posts) m.set(p.postId, p.selected.map((s) => s.rollNo));
  return m;
}

/** A revision's digest recomputed from the rows a reader sees (what the sealed digest must equal): sha256 of [rollNo, rank, position, normalisedX100, wrong, postId|null] in position order. */
export function meritDigestOf(rows: readonly MeritRow[]): string {
  return sha256Hex(JSON.stringify(rows.map((r) => [r.rollNo, r.rank, r.position, r.normalisedX100, r.wrong, r.selection?.postId ?? null])));
}

/** Differences between a merit list read from the platform and the oracle's expectation ([] = identical, every row). */
export function meritProblems(rows: readonly MeritRow[], exp: Expectation): string[] {
  const p: string[] = [];
  if (rows.length !== exp.rows.length) p.push(`${rows.length} rows, oracle has ${exp.rows.length}`);
  rows.forEach((r, i) => {
    const e = exp.rows[i];
    if (!e) return;
    if (r.rollNo !== e.rollNo || r.rank !== e.rank || r.position !== e.position || r.normalisedX100 !== e.normalisedX100 || r.rawX100 !== e.rawX100 || r.wrong !== e.wrong || r.shift !== e.shift || (r.selection?.postId ?? null) !== e.postId) {
      p.push(`row ${i + 1}: ${JSON.stringify([r.rollNo, r.rank, r.position, r.normalisedX100, r.wrong, r.selection?.postId ?? null])} != oracle ${JSON.stringify([e.rollNo, e.rank, e.position, e.normalisedX100, e.wrong, e.postId])}`);
    }
  });
  return p;
}


/* ---------------------------------------------------------------------------------------- notifications truth */

export interface InboxNotification {
  id: string;
  kind: string;
  text: string;
  state: 'PENDING' | 'REACHED';
  reachedChannel: string | null;
  channels: Array<{ channel: 'SMS' | 'WHATSAPP' | 'INAPP'; state: string; sentAt: string | null; receiptAt: string | null }>;
}

/** Every candidate's in-app inbox (the candidate's own view of what they were sent and how it went), keyed by candidate id. */
export async function readInboxes(world: World, cands: Candidate[], concurrency = 32): Promise<Map<string, InboxNotification[]>> {
  const tokens = await world.stack.candidateTokens(cands.map((c) => c.candidateId));
  const out = new Map<string, InboxNotification[]>();
  await pmap(cands, concurrency, async (c) => {
    const r = await tokens.get(c.candidateId)!.get<{ notifications: InboxNotification[] }>(`/api/v1/exams/${world.examId}/notifications/me`, { query: { limit: 50 } });
    out.set(c.candidateId, r.body.notifications);
  });
  return out;
}

export interface VendorMessage {
  notificationId: string;
  channel: 'SMS' | 'WHATSAPP';
  to: string;
  textHash: string;
  /** the vendor's acceptance instant (wall clock ms): ground truth for rates */
  at: number;
}

const CLIENT_REF = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(SMS|WHATSAPP)$/;

/**
 * What a vendor REALLY delivered (its own ground truth, not what the platform believes), restricted to the notifications we care about.
 * The report covers every exam that used the simulator, so the caller says which notification ids are theirs.
 */
export async function vendorDelivered(stack: Stack, sim: 'sms-vendor' | 'whatsapp-vendor', mine: ReadonlySet<string>): Promise<VendorMessage[]> {
  const s = stack.sim(sim);
  const out: VendorMessage[] = [];
  let cursor = '0';
  for (;;) {
    const r = (await s.get('/_report', { limit: 5000, cursor })) as { items: Array<{ to: string; messages: Array<{ clientRef: string; textHash: string; at: string }> }>; nextCursor: string | null };
    for (const it of r.items) {
      for (const m of it.messages) {
        const x = CLIENT_REF.exec(m.clientRef);
        if (x && mine.has(x[1]!)) out.push({ notificationId: x[1]!, channel: x[2] as 'SMS' | 'WHATSAPP', to: it.to, textHash: m.textHash, at: Date.parse(m.at) });
      }
    }
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return out;
}

/** Largest number of timestamps inside any window of `windowMs` (sliding): the vendor-side rate that a cap is about. */
export function peakPerWindow(timestamps: number[], windowMs = 1000): number {
  const t = [...timestamps].sort((a, b) => a - b);
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < t.length; hi++) {
    while (t[hi]! - t[lo]! >= windowMs) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

export interface CapacityMath {
  smsPlanned: number;
  waPlanned: number;
  smsShare: number;
  waShare: number;
  smsSeconds: number;
  waSeconds: number;
  feasible: boolean;
  minimumWindowSeconds: number;
  allSmsSeconds: number;
}

/** The planner's arithmetic written out independently (brief: 100 SMS/s x 1,800 s = 180,000 = 20% of 9 lakh; both lanes in parallel, 10% headroom for fallbacks). */
export function capacityMath(targets: number, windowSeconds: number, smsRate = 100, waRate = 500, safety = 0.9): CapacityMath {
  const smsShare = Math.floor(smsRate * windowSeconds * safety);
  const waShare = Math.floor(waRate * windowSeconds * safety);
  const smsPlanned = Math.min(targets, smsShare);
  const waPlanned = targets - smsPlanned;
  return {
    smsPlanned,
    waPlanned,
    smsShare,
    waShare,
    smsSeconds: Math.ceil(smsPlanned / smsRate),
    waSeconds: Math.ceil(waPlanned / waRate),
    feasible: waPlanned <= waShare,
    minimumWindowSeconds: Math.ceil(targets / ((smsRate + waRate) * safety)),
    allSmsSeconds: Math.ceil(targets / smsRate),
  };
}

/* ------------------------------------------------------------------------------------- ad hoc context (tools) */

/** A minimal ScenarioCtx for tools that reuse the world builders outside a scenario run (the lookup load test builds its own published exam). */
export function adhocCtx(stack: Stack, examId: string, seed: string, scale: string, log: (m: string) => void = (m) => console.log(`  ${m}`)): ScenarioCtx {
  const cleanups: Array<() => Promise<void>> = [];
  const ctx: ScenarioCtx = {
    stack,
    examId,
    seed,
    scale,
    rng: new Rng(`adhoc:${seed}`),
    pick: (sizes, { useCandidateCount = true } = {}) => {
      const explicit = Number(scale);
      if (useCandidateCount && Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.round(explicit));
      return (sizes as Record<string, number>)[scale] ?? sizes.tiny;
    },
    log,
    step: async (name, fn) => {
      const t0 = Date.now();
      log(`> ${name}`);
      try {
        return await fn();
      } finally {
        log(`  (${round1((Date.now() - t0) / 1000)} s)`);
      }
    },
    check: (name, ok, detail) => {
      log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 200)}`}`);
      return ok;
    },
    eq: (name, actual, expected) => ctx.check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected }),
    onCleanup: (fn) => void cleanups.push(fn),
    finalChecks: () => undefined,
  };
  return ctx;
}
