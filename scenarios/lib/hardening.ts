/**
 * Shared toolbox of the three "hardening" scenarios (19 privacy and authorisation, 20 rolling outages and back-pressure,
 * 21 randomised chaos soak). Everything here talks to the platform ONLY through its public interfaces: the gateway
 * (HTTP), the operator API behind it (chaos, simulators, queues, invariants, clock) and, for the few checks that are about
 * the trust boundary itself, a direct call to a service port (exactly what an attacker inside the network would try).
 *
 *   raw HTTP            rawReq / Limiter / mapLimit        never throws on 4xx/5xx, measures time, honours the edge rate limit
 *   token forging       forgeToken / tamperToken / algNoneToken
 *   route discovery     discoverRoutes / gatewayServiceOf / bindPath   the route tables of every service (not a hand-written list)
 *   leak detection      Needle / findLeaks / internalsIn
 *   world building      buildWorld and its stage helpers   a whole exam, application to published result, in seconds
 *   component control   ComponentCtl                         stop / start / kill / pause any single component, restored on cleanup
 *   quiescence          waitQuiet / dlqOfExam / rssOf
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import { PNG } from 'pngjs';
import { GATEWAY_ROUTES, SERVICES, SERVICE_PORTS, SIMULATORS, SIM_PORTS } from '@ph/contracts';
import type { Role } from '@ph/contracts';
import { Rng, errMsg, sha256, sleep, uuid, uuidv5 } from '@ph/kernel';
import { buildSheetBatch } from '../../simulators/scan-hub/generate';
import type { BatchPlan } from '../../simulators/scan-hub/generate';
import { Http, HttpError, SERVICE_TOKEN, Stack, until } from './http';
import { normalise, rankMerit, scoreSheet, selectByPreference } from './oracle';
import type { ScenarioCtx } from './runner';

export const ROOT = process.env.PH_ROOT ?? process.cwd();
/** The shared stack can be heavily loaded (many runners, a laptop): every wait for background work scales with this factor. */
export const PATIENCE = Math.max(1, Number(process.env.HARDENING_PATIENCE ?? 3));
export const T = (ms: number): number => Math.round(ms * PATIENCE);
export const JWT_SECRET = process.env.JWT_SECRET ?? 'dev-only-jwt-secret-change-me';
export { SERVICE_TOKEN };

/* ================================================================================================ raw HTTP */

export interface Raw {
  /** 0 when the connection itself failed (refused, reset, timed out) */
  status: number;
  headers: Headers;
  text: string;
  /** parsed body when it is JSON, else null */
  json: any;
  bytes: Buffer;
  /** wall-clock milliseconds, response headers to last byte included */
  ms: number;
  error?: string;
}

export interface RawOpts {
  token?: string;
  headers?: Record<string, string>;
  /** JSON-serialised unless it is already a string */
  body?: unknown;
  raw?: Buffer | Uint8Array | string;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  /** a 429 is the answer under test, do not wait and retry it */
  noRetry429?: boolean;
  noThrottle?: boolean;
  /** ride out a component another runner is restarting: connection errors and 502/503 envelopes are retried (never for checks about outages) */
  retryInfra?: boolean;
}

/** Smooth request pacing: the gateway has a per-address flood guard that every concurrent runner shares. */
export class Limiter {
  private next = 0;
  constructor(private readonly perSec: number) {}
  async take(): Promise<void> {
    const gap = 1000 / this.perSec;
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + gap;
    if (at > now) await sleep(at - now);
  }
}

export const edgeLimiter = new Limiter(Number(process.env.HARDENING_RPS ?? 60));

const isEdge429 = (r: Raw) => r.status === 429 && r.json?.error?.code === 'RATE_LIMITED' && /too many requests from this address/i.test(String(r.json?.error?.message));

/** The clean "come back in a moment" answers of a platform that is stopped, paused, overloaded or waiting for a dependency. */
export const UNAVAILABLE_CODES: readonly string[] = ['UPSTREAM_UNAVAILABLE', 'SERVICE_PAUSED', 'BUSY', 'BROKER_MGMT_UNAVAILABLE', 'UNAVAILABLE', 'GATEWAY_UNAVAILABLE', 'ALLOCATION_BUSY'];
export const isUnavailable = (r: Raw): boolean => (r.status === 502 || r.status === 503) && UNAVAILABLE_CODES.includes(r.json?.error?.code);
/** A server-side fault: a 5xx that is not one of the clean "retry shortly" answers (a stack trace in the making, an INTERNAL, a bare 502 from a proxy). */
export const isServerFault = (r: Raw): boolean => r.status >= 500 && !isUnavailable(r);

export async function rawReq(base: string, method: string, p: string, o: RawOpts = {}): Promise<Raw> {
  const q = o.query ? `?${new URLSearchParams(Object.entries(o.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString()}` : '';
  const headers: Record<string, string> = { accept: 'application/json', ...(o.headers ?? {}) };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: string | Buffer | Uint8Array | undefined;
  if (o.raw !== undefined) body = o.raw as Buffer;
  else if (o.body !== undefined) {
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    body = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
  }
  // a component some other runner restarts at the same moment is waited for (bounded): what is tested is the answer, not the availability
  const infraDeadline = Date.now() + T(30_000);
  for (let attempt = 0; ; attempt++) {
    if (!o.noThrottle) await edgeLimiter.take();
    const t0 = performance.now();
    try {
      const res = await fetch(base + p + q, { method, headers, body: body as RequestInit['body'], signal: AbortSignal.timeout(o.timeoutMs ?? 30_000), redirect: 'manual' });
      const bytes = Buffer.from(await res.arrayBuffer());
      const text = bytes.toString('utf8');
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* not JSON */
      }
      const out: Raw = { status: res.status, headers: res.headers, text, json, bytes, ms: performance.now() - t0 };
      if (isEdge429(out) && !o.noRetry429 && attempt < 8) {
        await sleep(2000 + attempt * 1000);
        continue;
      }
      if (o.retryInfra && Date.now() < infraDeadline && isUnavailable(out)) {
        await sleep(1500);
        continue;
      }
      return out;
    } catch (e) {
      if (o.retryInfra && Date.now() < infraDeadline) {
        await sleep(1500);
        continue;
      }
      return { status: 0, headers: new Headers(), text: '', json: null, bytes: Buffer.alloc(0), ms: performance.now() - t0, error: errMsg(e) };
    }
  }
}

/** Bounded parallelism that preserves the order of results. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

/** Setup steps ride out a component that other runners restart at the same moment; the checks under test never use this. */
export async function patient<T>(fn: () => Promise<T>, o: { tries?: number; everyMs?: number } = {}): Promise<T> {
  const tries = o.tries ?? 12;
  let last: unknown;
  let internal = 0;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      // a 500 under load (a database pool timing out) is retried a few times; a deterministic one still surfaces
      const transient = e instanceof HttpError ? [425, 429, 502, 503, 504].includes(e.status) || (e.status === 500 && ++internal <= 3) : /fetch failed|ECONNREFUSED|ECONNRESET|socket|timed out|aborted/i.test(errMsg(e));
      if (!transient) throw e;
      await sleep(o.everyMs ?? 1500);
    }
  }
  throw last;
}

export const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Direct (not through the gateway) base URL of a component, for the checks that are about the network boundary and for health
 * probes. On the host (gateway on localhost) the component ports are on localhost; inside the compose network the component name
 * resolves. DIRECT_URL_<NAME> or PH_DIRECT_HOST override.
 */
export function directBase(name: string, gatewayBase: string = process.env.BASE_URL ?? 'http://localhost:8080'): string {
  const env = process.env[`DIRECT_URL_${name.toUpperCase().replace(/-/g, '_')}`];
  if (env) return env.replace(/\/$/, '');
  if (name === 'gateway') return gatewayBase.replace(/\/$/, '');
  const port = (SERVICE_PORTS as Record<string, number>)[name] ?? (SIM_PORTS as Record<string, number>)[name];
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(gatewayBase);
  return `http://${process.env.PH_DIRECT_HOST ?? (local ? 'localhost' : name)}:${port}`;
}

/* ================================================================================================ token forging */

const b64 = (o: unknown): string => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

export interface Claims {
  sub: string;
  role: string;
  name?: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
  [k: string]: unknown;
}

/** A correctly signed token (only possible with the platform secret) - used to build EXPIRED tokens and role-confusion probes. */
export function forgeToken(claims: Claims, o: { secret?: string; expiresInSec?: number; alg?: 'HS256' | 'HS384' | 'HS512'; noExp?: boolean } = {}): string {
  const { sub, ...rest } = claims;
  return jwt.sign(rest, o.secret ?? JWT_SECRET, { subject: sub, algorithm: o.alg ?? 'HS256', ...(o.noExp ? {} : { expiresIn: o.expiresInSec ?? 3600 }) });
}

/** Keeps the header and the signature, changes the payload: a signature check that is skipped or weak lets this through. */
export function tamperToken(token: string, patch: Record<string, unknown>): string {
  const [h, p, s] = token.split('.');
  const payload = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8'));
  return `${h}.${b64({ ...payload, ...patch })}.${s}`;
}

/** `alg: none` (and its case variants): no signature at all. */
export function algNoneToken(claims: Claims, alg = 'none'): string {
  const { sub, ...rest } = claims;
  return `${b64({ alg, typ: 'JWT' })}.${b64({ ...rest, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })}.`;
}

/** The "key confusion" family: a token whose header claims an algorithm the verifier must not accept. */
export function wrongAlgToken(claims: Claims, alg: string): string {
  const { sub, ...rest } = claims;
  const head = b64({ alg, typ: 'JWT' });
  const body = b64({ ...rest, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 });
  return `${head}.${body}.${b64('not-a-real-signature')}`;
}

/* ================================================================================================ route discovery */

export type AuthSpec = 'public' | 'any' | 'service' | string[];

export interface RouteInfo {
  /** owning component (`identity`, `payments`, `gateway`...) */
  service: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head';
  path: string;
  auth: AuthSpec;
  idempotent: boolean;
  rawBody: boolean;
  summary: string;
  /** the declared request-body schema: used to know whether `{}` is rejected before the handler runs */
  bodySchema?: { safeParse(v: unknown): { success: boolean } };
  /** the declared query schema (its keys say which query parameters a route reads) */
  querySchema?: { shape?: Record<string, unknown> };
}

export interface Discovery {
  routes: RouteInfo[];
  /** where the tables came from: the built service bundles (always in step with the running code) or docs/openapi.yaml */
  source: 'bundles' | 'openapi';
  components: string[];
  skipped: string[];
}

const stubCtx: any = new Proxy(function noop() {}, {
  get: (_t, p) => (p === 'then' ? undefined : p === Symbol.toPrimitive ? () => 'stub' : stubCtx),
  apply: () => stubCtx,
});

/**
 * Walks the route table of every service. Same mechanism as scripts/gen-openapi.ts: each built bundle is loaded with
 * PH_DUMP_SERVICE_DEF set, which makes runService() record its definition instead of booting; route factories are then
 * evaluated with a stub context. Falls back to docs/openapi.yaml when the bundles are not built.
 */
export function discoverRoutes(): Discovery {
  const fromBundles = tryBundles();
  if (fromBundles) return fromBundles;
  return fromOpenApi();
}

function tryBundles(): Discovery | null {
  const dist = path.join(ROOT, 'dist');
  if (!existsSync(path.join(dist, 'services'))) return null;
  const req = createRequire(path.join(ROOT, 'package.json'));
  const routes: RouteInfo[] = [];
  const components: string[] = [];
  const skipped: string[] = [];
  const g = globalThis as { __phServiceDefs?: Array<{ routes?: unknown }> };
  const before = process.env.PH_DUMP_SERVICE_DEF;
  process.env.PH_DUMP_SERVICE_DEF = '1';
  try {
    for (const group of ['services', 'simulators'] as const) {
      const dir = path.join(dist, group);
      if (!existsSync(dir)) continue;
      for (const name of requireDir(dir)) {
        const main = path.join(dir, name, 'main.js');
        if (!existsSync(main)) continue;
        g.__phServiceDefs = [];
        try {
          req(main);
        } catch (e) {
          skipped.push(`${group}/${name}: ${errMsg(e).split('\n')[0]}`);
          continue;
        }
        for (const d of g.__phServiceDefs ?? []) {
          const defs = typeof d.routes === 'function' ? (d.routes as (c: unknown) => any[])(stubCtx) : ((d.routes as any[] | undefined) ?? []);
          for (const r of defs) {
            routes.push({
              service: group === 'services' ? name : `sim:${name}`,
              method: r.method,
              path: r.path,
              auth: r.auth,
              idempotent: Boolean(r.idempotent),
              rawBody: Boolean(r.rawBody),
              summary: r.summary ?? '',
              bodySchema: r.body,
              querySchema: r.query,
            });
          }
        }
        components.push(group === 'services' ? name : `sim:${name}`);
      }
    }
  } finally {
    if (before === undefined) delete process.env.PH_DUMP_SERVICE_DEF;
    else process.env.PH_DUMP_SERVICE_DEF = before;
    delete g.__phServiceDefs;
  }
  return routes.length > 0 ? { routes, source: 'bundles', components, skipped } : null;
}

function requireDir(dir: string): string[] {
  return readdirSync(dir).sort();
}

function fromOpenApi(): Discovery {
  const file = path.join(ROOT, 'docs', 'openapi.yaml');
  const text = readFileSync(file, 'utf8');
  const routes: RouteInfo[] = [];
  // a tiny reader for the shape our generator writes: "  /path:" then "    method:" then "      x-roles:" lists
  let curPath = '';
  let curMethod = '';
  let roles: string[] | null = null;
  let summary = '';
  const flush = () => {
    if (curPath && curMethod && roles) {
      const auth: AuthSpec = roles.length === 0 ? 'public' : roles;
      routes.push({ service: serviceOf(curPath), method: curMethod as RouteInfo['method'], path: curPath.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1'), auth, idempotent: false, rawBody: false, summary });
    }
    roles = null;
  };
  for (const line of text.split('\n')) {
    const p = /^ {2}(\/[^\s:]*):\s*$/.exec(line);
    if (p) {
      flush();
      curPath = p[1]!;
      curMethod = '';
      continue;
    }
    const m = /^ {4}(get|post|put|patch|delete|head):\s*$/.exec(line);
    if (m) {
      flush();
      curMethod = m[1]!;
      continue;
    }
    const s = /^ {6}summary:\s*(.*)$/.exec(line);
    if (s) summary = s[1]!;
    if (/^ {6}x-roles:\s*\[\]\s*$/.test(line)) roles = [];
    else if (/^ {6}x-roles:\s*$/.test(line)) roles = [];
    else {
      const r = /^ {8}- (\w+)\s*$/.exec(line);
      if (r && roles) roles.push(r[1]!);
    }
  }
  flush();
  return { routes, source: 'openapi', components: [...new Set(routes.map((r) => r.service))], skipped: [] };
}

function serviceOf(p: string): string {
  const concrete = p.replace(/\{[^}]+\}/g, 'x');
  return GATEWAY_ROUTES.find((r) => r.match.test(concrete))?.service ?? 'gateway';
}

/** The component the gateway would send a concrete path to (null = served by the gateway itself or not routed at all). */
export function gatewayServiceOf(concretePath: string): string | null {
  const clean = concretePath.split('?')[0]!;
  return GATEWAY_ROUTES.find((r) => r.match.test(clean))?.service ?? null;
}

export function bindPath(template: string, values: Record<string, string>, fallback = 'x'): string {
  return template.replace(/:([A-Za-z0-9_]+)/g, (_m, k: string) => encodeURIComponent(values[k] ?? fallback));
}

export const pathParams = (template: string): string[] => [...template.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]!);

/** Does `role` pass the kernel's role check for this route (admin always, `any` = any signed-in principal)? */
export function roleAllowed(auth: AuthSpec, role: string): boolean {
  if (auth === 'public') return true;
  if (auth === 'any') return true;
  if (auth === 'service') return false;
  return role === 'admin' || auth.includes(role);
}

/* ================================================================================================ leak detection */

export interface Needle {
  /** what it is, for the report ("B.phone") */
  label: string;
  value: string;
}

/** Which needles appear in `text` (case-sensitive; the JSON escaping of the value is covered too). */
export function findLeaks(text: string, needles: readonly Needle[]): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const n of needles) {
    if (!n.value || n.value.length < 4) continue;
    if (text.includes(n.value) || text.includes(JSON.stringify(n.value).slice(1, -1))) out.push(n.label);
  }
  return out;
}

const INTERNAL_PATTERNS: Array<[string, RegExp]> = [
  ['stack trace', /\n\s+at\s+[\w$.<>]+\s+\(.*:\d+:\d+\)/],
  ['stack trace', /\bat\s+(?:async\s+)?[\w$.<>]+\s+\((?:node:|\/|file:|[A-Za-z]:\\).*:\d+:\d+\)/],
  ['source path', /\/(?:Users|home|app|usr|var|opt|root)\/[^\s"']+\.(?:ts|js|mjs|cjs)/],
  ['node_modules', /node_modules\//],
  ['SQL statement', /\b(?:select\s.+\sfrom\s|insert\s+into\s|update\s+\w+\s+set\s|delete\s+from\s|create\s+table|alter\s+table)\b/i],
  ['Postgres error', /(?:relation|column|table) "[^"]+" (?:does not exist|of relation)|syntax error at or near|violates (?:unique|foreign key|check) constraint|duplicate key value|invalid input syntax for type|current transaction is aborted/i],
  ['driver error', /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b/],
  ['internal address', /\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0|host\.docker\.internal)(?::\d{2,5})\b/],
  ['connection string', /\b(?:postgres(?:ql)?|amqps?|redis|mongodb):\/\/[^\s"']+/i],
  ['framework banner', /\b(?:Express|Cannot (?:GET|POST|PUT|DELETE) \/|ZodError|at Layer\.handle|at Function\.process_params)\b/],
];

/** What an error body or a header must never contain: stack frames, SQL, driver errors, file paths, internal addresses. */
export function internalsIn(text: string): string[] {
  const out = new Set<string>();
  for (const [label, re] of INTERNAL_PATTERNS) if (re.test(text)) out.add(label);
  return [...out];
}

/* ================================================================================================ images */

export function pngOf(r: number, g: number, b: number, w = 24, h = 32): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < p.data.length; i += 4) {
    p.data[i] = r;
    p.data[i + 1] = g;
    p.data[i + 2] = b;
    p.data[i + 3] = 255;
  }
  return PNG.sync.write(p);
}

/* ================================================================================================ component control */

/** Every application component the stack runs (infrastructure containers are never touched by the scenarios). */
export const SERVICE_COMPONENTS: readonly string[] = SERVICES.filter((s) => s !== 'gateway');
export const SIM_COMPONENTS: readonly string[] = SIMULATORS;

const DEV_STACK = path.join(ROOT, 'scripts', 'dev-stack.mjs');

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: ROOT, timeout: timeoutMs, env: process.env }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as NodeJS.ErrnoException & { code?: number }).code as number | undefined) ?? 1 : 0, out: `${stdout}${stderr}` });
    });
  });
}

/** Inspect the selected Compose project without relying on published ports or the gateway. */
async function composeReading(name: string, endpoint: string): Promise<string | null> {
  const service = Object.entries(WORKER_OF).find(([, worker]) => worker === name)?.[0] ?? name;
  const port = (SERVICE_PORTS as Record<string, number>)[service] ?? (SIM_PORTS as Record<string, number>)[service];
  if (!port) return null;
  const r = await run('docker', ['compose', 'exec', '-T', name, 'wget', '-qO-', `http://127.0.0.1:${port}${endpoint}`], 12_000);
  return r.code === 0 ? r.out : null;
}

export type Outage = 'stop' | 'pause' | 'crash';

/** worker deployments of the compose stack and the service whose code they run (same table as the operator API) */
const WORKER_OF: Record<string, string> = { allocation: 'allocation-worker', admitcards: 'cards-worker', scanning: 'scan-worker', scoring: 'scoring-worker', payments: 'payments-worker', notifications: 'notify-worker', results: 'results-worker', departments: 'dispatch-worker' };

/**
 * Stop / start / kill / pause one component. With the dev-stack supervisor (`node scripts/dev-stack.mjs`) present and running, `stop`
 * is a real stop (SIGTERM, the process is gone and stays gone until `start`), exactly like `docker compose stop <name>`
 * (SCENARIO_PROCESS_CONTROL=compose uses compose itself, stopping the service and its worker deployment). Without either, the chaos
 * API is used: `pause` makes the component answer 503 and detach its consumers (a stopped service as far as every client and queue
 * is concerned) and `crash` is a real SIGKILL (restarted by whatever supervises it: compose's restart policy).
 */
export class ComponentCtl {
  private supervised: boolean | null = null;
  /** everything this controller took away and has not given back yet */
  private readonly outstanding = new Map<string, Outage>();

  constructor(private readonly stack: Stack) {}

  get base(): string {
    return this.stack.base;
  }

  /** which mechanism really stops processes here */
  async mechanism(): Promise<'dev-stack' | 'compose' | 'chaos'> {
    if (process.env.SCENARIO_PROCESS_CONTROL === 'compose') return 'compose';
    return (await this.hasSupervisor()) ? 'dev-stack' : 'chaos';
  }

  async hasSupervisor(): Promise<boolean> {
    if (this.supervised !== null) return this.supervised;
    if (process.env.SCENARIO_PROCESS_CONTROL === 'none' || !existsSync(DEV_STACK)) return (this.supervised = false);
    const r = await run('node', [DEV_STACK, 'status'], 20_000);
    return (this.supervised = /supervisor running/.test(r.out));
  }

  /** the gateway cannot be asked (through itself) to resume itself: it is addressed directly with the service token */
  private async chaosCall(name: string, action: 'pause' | 'resume' | 'crash-now'): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      try {
        if (name === 'gateway') {
          const r = await rawReq('', 'POST', `${directBase('gateway', this.base)}/_chaos/${action}`, { noThrottle: true, headers: { 'x-service-token': SERVICE_TOKEN }, body: {}, timeoutMs: 8000 });
          if (r.status === 0 || r.status >= 500) throw new Error(`gateway ${action} -> ${r.status || r.error}`);
        } else await this.stack.chaos.call(name, action);
        return;
      } catch (e) {
        // the target may be restarting (another fault, another runner): ask again for a while, a kill is never repeated
        const transient = !(e instanceof HttpError) || [500, 502, 503, 504].includes(e.status);
        if (action === 'crash-now' || !transient || Date.now() - t0 > T(15_000)) throw e;
        await sleep(800);
      }
    }
  }

  private composeNames(names: string[]): string[] {
    return [...new Set(names.flatMap((n) => (WORKER_OF[n] ? [n, WORKER_OF[n]!] : [n])))];
  }

  async take(name: string, how: Outage = 'stop'): Promise<Outage> {
    return (await this.takeMany([name], how))[0]!;
  }

  /** Several components at once (one supervisor / compose command, so the window in which they are all down is short). */
  async takeMany(names: string[], how: Outage = 'stop'): Promise<Outage[]> {
    const mech = await this.mechanism();
    if (how === 'stop' && mech !== 'chaos') {
      for (const n of names) this.outstanding.set(n, 'stop');
      const r = mech === 'compose' ? await run('docker', ['compose', 'stop', ...this.composeNames(names)], 120_000) : await run('node', [DEV_STACK, 'down', ...names], 120_000);
      if (r.code !== 0 || /still stopping/.test(r.out)) throw new Error(`could not stop ${names.join(', ')}: ${r.out.trim()}`);
      return names.map(() => 'stop' as const);
    }
    if (how === 'crash') {
      for (const n of names) this.outstanding.set(n, 'crash');
      await Promise.all(names.map((n) => this.chaosCall(n, 'crash-now').catch(() => undefined)));
      return names.map(() => 'crash' as const);
    }
    for (const n of names) this.outstanding.set(n, 'pause');
    const paused = mech === 'compose' ? this.composeNames(names) : names;
    await Promise.all(paused.map((n) => this.chaosCall(n, 'pause')));
    return names.map(() => 'pause' as const);
  }

  async give(name: string): Promise<void> {
    await this.giveMany([name]);
  }

  async giveMany(names: string[]): Promise<void> {
    const mech = await this.mechanism();
    const stopped = names.filter((n) => this.outstanding.get(n) === 'stop');
    if (stopped.length) {
      const r = mech === 'compose' ? await run('docker', ['compose', 'start', ...this.composeNames(stopped)], 120_000) : await run('node', [DEV_STACK, 'up', ...stopped], 120_000);
      if (r.code !== 0) throw new Error(`could not start ${stopped.join(', ')}: ${r.out.trim()}`);
    }
    const paused = names.filter((n) => this.outstanding.get(n) === 'pause');
    for (const name of mech === 'compose' ? this.composeNames(paused) : paused) {
      const t0 = Date.now();
      for (;;) {
        try {
          await this.chaosCall(name, 'resume');
          break;
        } catch (e) {
          if (Date.now() - t0 > 30_000) throw e;
          await sleep(500);
        }
      }
    }
    for (const n of names) this.outstanding.delete(n);
  }

  /** put everything back (cleanup path: never throws) */
  async giveAll(): Promise<void> {
    for (const name of [...this.outstanding.keys()]) await this.give(name).catch(() => undefined);
  }

  /** a restart of one component, the way an operator does it (supervisor `restart`, compose `restart`; with neither: a kill, restarted by the restart policy) */
  async restart(name: string): Promise<void> {
    const mech = await this.mechanism();
    if (mech === 'dev-stack') {
      const r = await run('node', [DEV_STACK, 'restart', name], 120_000);
      if (r.code !== 0) throw new Error(`could not restart ${name}: ${r.out.trim()}`);
    } else if (mech === 'compose') {
      const r = await run('docker', ['compose', 'restart', ...this.composeNames([name])], 120_000);
      if (r.code !== 0) throw new Error(`could not restart ${name}: ${r.out.trim()}`);
    } else await this.chaosCall(name, 'crash-now').catch(() => undefined);
  }

  /**
   * Components the supervisor saw killed with SIGKILL after `sinceMs`: somebody's chaos crash (`crash-now`), not an orderly restart (an
   * operator's restart is a SIGTERM). Lets a check that a restart did not disturb the others tell foreign interference on a shared stack apart.
   */
  async killedSince(sinceMs: number): Promise<Set<string>> {
    const out = new Set<string>();
    if ((await this.mechanism()) !== 'dev-stack') return out;
    const r = await run('node', [DEV_STACK, 'status'], 30_000);
    for (const line of r.out.split('\n')) {
      const m = /^(\S+)\s+pid\s+\d+.*last exit SIGKILL at (\S+)/.exec(line.trim());
      if (m && Date.parse(m[2]!) >= sinceMs) out.add(m[1]!);
    }
    return out;
  }

  /** the instance id a component reports (changes whenever the process is replaced) */
  async instanceOf(name: string): Promise<string | null> {
    if (name !== 'gateway' && (await this.mechanism()) === 'compose') {
      const text = await composeReading(name, '/healthz');
      try {
        const health = text ? JSON.parse(text) as { status?: string; instance?: string } : null;
        return health?.status === 'ok' ? health.instance ?? null : null;
      } catch {
        return null;
      }
    }
    const r = await rawReq('', 'GET', `${directBase(name, this.base)}/healthz`, { noThrottle: true, timeoutMs: 3000 });
    return r.status === 200 ? String(r.json?.instance ?? '') || null : null;
  }

  /** wait until the component answers /healthz again (a crashed one is restarted by the supervisor after about a second) */
  async healthy(name: string, timeoutMs = T(60_000)): Promise<number> {
    const t0 = Date.now();
    for (;;) {
      if (await this.instanceOf(name)) return Date.now() - t0;
      if (Date.now() - t0 > timeoutMs) throw new Error(`${name} did not become healthy within ${Math.round(timeoutMs / 1000)}s`);
      await sleep(400);
    }
  }

  /** every component reports healthy through the operator API (the documented way to look) */
  async allHealthy(timeoutMs = T(60_000)): Promise<void> {
    await until('every component healthy', async () => {
      const s = (await this.stack.admin.get('/api/v1/ops/services', { timeoutMs: 15_000 }).catch(() => null))?.body as { services: Array<{ name: string; ok: boolean; kind: string }> } | undefined;
      if (!s) return false;
      return s.services.filter((x) => !x.ok && x.kind !== 'worker').length === 0;
    }, { timeoutMs, everyMs: 1000 });
  }
}

/* ================================================================================================ the gateway under outage */

/** What a client must get for a route whose component is stopped: a clean envelope, a trace id, a retry hint, nothing internal. */
export function outageEnvelopeProblems(r: Raw): string[] {
  const p: string[] = [];
  if (r.status !== 502 && r.status !== 503) p.push(`status ${r.status || r.error} (a clean 502/503 was expected)`);
  if (!(r.headers.get('content-type') ?? '').startsWith('application/json')) p.push(`content-type ${r.headers.get('content-type')}`);
  const e = r.json?.error;
  if (!e || typeof e.code !== 'string' || typeof e.message !== 'string') p.push('no {error: {code, message}} envelope');
  const header = r.headers.get('x-trace-id');
  if (!header) p.push('no x-trace-id header');
  if (r.json?.traceId === undefined) p.push('no traceId in the body');
  else if (header && r.json.traceId !== header) p.push('the body traceId differs from the x-trace-id header');
  if (r.status === 502 && !r.headers.get('retry-after')) p.push('502 without Retry-After');
  const leaks = internalsIn(`${r.text}\n${[...r.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n')}`);
  if (leaks.length) p.push(`internals visible: ${leaks.join(', ')}`);
  return p;
}

export interface ProbeRoute {
  /** the component that serves it behind the gateway */
  service: string;
  method: 'GET' | 'POST';
  path: string;
  token?: string;
  body?: unknown;
}

/**
 * One cheap, side-effect free read per component, through the gateway: the canaries of every outage. The table is self-checking:
 * the gateway's own route table (GATEWAY_ROUTES, the one the proxy uses) must send each path to the component named here.
 */
export function probeRoutes(examId: string, staff: Record<StaffRole, Http>): ProbeRoute[] {
  const e = `/api/v1/exams/${examId}`;
  const rows: ProbeRoute[] = [
    { service: 'identity', method: 'GET', path: '/api/v1/auth/demo-accounts' },
    { service: 'applications', method: 'GET', path: e },
    { service: 'payments', method: 'GET', path: `${e}/payments/policy`, token: staff.finance.token },
    { service: 'allocation', method: 'GET', path: `${e}/allocation/summary`, token: staff.controller.token },
    { service: 'admitcards', method: 'GET', path: `${e}/cards/summary`, token: staff.controller.token },
    { service: 'scanning', method: 'GET', path: `${e}/scanning/summary`, token: staff.scanning_ops.token },
    { service: 'keys', method: 'GET', path: `${e}/keys/versions`, token: staff.key_expert.token },
    { service: 'scoring', method: 'GET', path: `${e}/scoring/summary`, token: staff.results_officer.token },
    { service: 'results', method: 'GET', path: `${e}/results/revisions`, token: staff.results_officer.token },
    { service: 'lookup', method: 'GET', path: `${e}/results/status` },
    { service: 'notifications', method: 'GET', path: `${e}/notifications/summary`, token: staff.results_officer.token },
    { service: 'departments', method: 'GET', path: `${e}/departments`, token: staff.results_officer.token },
    { service: 'ledger', method: 'GET', path: `/api/v1/history/stats?examId=${encodeURIComponent(examId)}`, token: staff.admin.token },
  ];
  for (const r of rows) if (gatewayServiceOf(r.path) !== r.service) throw new Error(`probe table is wrong: ${r.path} is routed to ${gatewayServiceOf(r.path)}, not ${r.service}`);
  return rows;
}

export interface ProbeTally {
  n: number;
  /** answered with a 2xx */
  served: number;
  /** answered with the clean outage envelope */
  outage: number;
  /** the connection itself failed (refused, reset, timed out) */
  refused: number;
  /** 429 from the edge flood guard: neither served nor an outage */
  throttled: number;
  /** every other status: for a healthy component this is the 5xx storm (or a wrong answer) */
  other: Record<string, number>;
  slowestMs: number;
  badEnvelopes: string[];
}

export interface ProbeReport {
  windowMs: number;
  byService: Record<string, ProbeTally>;
}

/** Fires every probe route in a loop (a few requests per second in all) while something is stopped, and tallies what clients saw. */
export class OutageProbe {
  private running = false;
  private loop: Promise<void> | null = null;
  private readonly tally = new Map<string, ProbeTally>();
  private t0 = 0;
  /** complete passes over every probe route so far */
  rounds = 0;

  constructor(
    private readonly base: string,
    private readonly routes: ProbeRoute[],
    private readonly everyMs = 600,
  ) {
    for (const r of routes) this.tally.set(r.service, { n: 0, served: 0, outage: 0, refused: 0, throttled: 0, other: {}, slowestMs: 0, badEnvelopes: [] });
  }

  start(): void {
    this.running = true;
    this.t0 = Date.now();
    this.loop = (async () => {
      while (this.running) {
        const round = Date.now();
        await Promise.all(
          this.routes.map(async (r) => {
            const res = await rawReq(this.base, r.method, r.path, { token: r.token, body: r.body, noThrottle: true, noRetry429: true, timeoutMs: 20_000 });
            const t = this.tally.get(r.service)!;
            t.n++;
            t.slowestMs = Math.max(t.slowestMs, Math.round(res.ms));
            if (res.status === 0) t.refused++;
            else if (res.status >= 200 && res.status < 300) t.served++;
            else if (res.status === 429) t.throttled++;
            else if (outageEnvelopeProblems(res).length === 0) t.outage++;
            else {
              if (res.status === 502 || res.status === 503) t.badEnvelopes.push(`${r.path}: ${outageEnvelopeProblems(res).join('; ')}`);
              t.other[res.status] = (t.other[res.status] ?? 0) + 1;
            }
          }),
        );
        this.rounds++;
        const spent = Date.now() - round;
        if (this.running && spent < this.everyMs) await sleep(this.everyMs - spent);
      }
    })();
  }

  /** resolves once `n` complete passes happened (or after the timeout) */
  async waitRounds(n: number, timeoutMs = 60_000): Promise<void> {
    const t0 = Date.now();
    while (this.rounds < n && Date.now() - t0 < timeoutMs) await sleep(100);
  }

  async stop(): Promise<ProbeReport> {
    this.running = false;
    await this.loop;
    return { windowMs: Date.now() - this.t0, byService: Object.fromEntries(this.tally) };
  }
}

/** The documented degradation, as problems: the stopped components answer a clean envelope, every other component keeps serving. */
export function degradationProblems(report: ProbeReport, down: readonly string[]): string[] {
  const out: string[] = [];
  for (const [svc, t] of Object.entries(report.byService)) {
    if (down.includes(svc)) {
      if (t.outage === 0) out.push(`${svc} is stopped but no probe saw the clean outage envelope (${JSON.stringify(t)})`);
      if (t.served > 0 && t.outage === 0) out.push(`${svc} answered while stopped`);
      if (t.badEnvelopes.length) out.push(`${svc}: ${t.badEnvelopes[0]}`);
      const odd = Object.keys(t.other).filter((s) => s !== '502' && s !== '503');
      if (odd.length) out.push(`${svc}: unexpected statuses ${odd.join(', ')}`);
    } else {
      if (t.n === 0) out.push(`${svc}: never probed`);
      if (t.refused > 0) out.push(`${svc} (up) refused ${t.refused} connection(s)`);
      if (t.outage > 0) out.push(`${svc} (up) answered the outage envelope ${t.outage} time(s): the outage spread`);
      if (Object.keys(t.other).length) out.push(`${svc} (up): non-2xx answers ${JSON.stringify(t.other)} (a 5xx storm?)`);
      if (t.throttled > 0 && t.throttled >= t.n) out.push(`${svc} (up): every probe (${t.n}) was throttled by the edge (the shared address is saturated): nothing to judge`);
    }
  }
  return out;
}

/** Does the operator API (the control room) list exactly these components as down? Returns problems. */
export async function controlRoomProblems(stack: Stack, down: readonly string[]): Promise<string[]> {
  const r = await stack.admin.get<{ services: Array<{ name: string; ok: boolean; kind: string }> }>('/api/v1/ops/services', { timeoutMs: 30_000, ok: [502, 503] }).catch((e) => ({ status: 0, body: { services: [] as Array<{ name: string; ok: boolean; kind: string }> }, error: errMsg(e) }));
  if (r.status !== 200) return [`the control room (GET /api/v1/ops/services) did not answer: ${r.status} ${(r as { error?: string }).error ?? ''}`];
  const out: string[] = [];
  for (const s of r.body.services.filter((x) => x.kind === 'service')) {
    const expectDown = down.includes(s.name);
    if (s.ok === expectDown) out.push(`${s.name}: the control room says ${s.ok ? 'up' : 'down'}, expected ${expectDown ? 'down' : 'up'}`);
  }
  for (const d of down) if (!r.body.services.some((s) => s.name === d)) out.push(`${d} is not listed by the control room`);
  return out;
}

/** The broker's own view (RabbitMQ management API): memory, alarms (flow control) and blocked publishers. null when it cannot be read. */
export async function brokerHealth(): Promise<{ memUsedMb: number; memLimitMb: number; memAlarm: boolean; diskAlarm: boolean; blocked: number } | null> {
  const base = (process.env.RABBITMQ_MGMT_URL ?? 'http://localhost:15672').replace(/\/$/, '');
  const auth = `Basic ${Buffer.from(`${process.env.RABBITMQ_MGMT_USER ?? 'ph'}:${process.env.RABBITMQ_MGMT_PASS ?? 'ph'}`).toString('base64')}`;
  const get = (p: string) => rawReq('', 'GET', `${base}${p}`, { headers: { authorization: auth }, noThrottle: true, timeoutMs: 8000 });
  const [nodes, conns] = await Promise.all([get('/api/nodes'), get('/api/connections')]);
  if (nodes.status !== 200 || !Array.isArray(nodes.json) || nodes.json.length === 0) return null;
  const n = nodes.json[0];
  const blocked = conns.status === 200 && Array.isArray(conns.json) ? conns.json.filter((c: { state?: string }) => c.state === 'blocked' || c.state === 'blocking').length : 0;
  return { memUsedMb: Math.round((n.mem_used ?? 0) / 1048576), memLimitMb: Math.round((n.mem_limit ?? 0) / 1048576), memAlarm: Boolean(n.mem_alarm), diskAlarm: Boolean(n.disk_free_alarm), blocked };
}

/** Polls the queue depths while something is held back: the evidence for "the work waits safely instead of being lost". */
export class QueueWatch {
  private running = false;
  private loop: Promise<void> | null = null;
  readonly max: Record<string, { ready: number; unacked: number; consumers: number; retry: number }> = {};
  readonly first: Record<string, number> = {};
  samples = 0;

  constructor(
    private readonly stack: Stack,
    private readonly names: readonly string[],
    private readonly everyMs = 1000,
  ) {}

  start(): void {
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        const snap = await queueSnap(this.stack).catch(() => null);
        if (snap) {
          this.samples++;
          for (const name of this.names) {
            const q = snap.byQueue[name];
            if (!q) continue;
            const retry = Object.entries(snap.byQueue).filter(([k, v]) => k.startsWith(`${name}.retry.`) && v.kind === 'retry').reduce((s, [, v]) => s + v.ready, 0);
            const cur = (this.max[name] ??= { ready: 0, unacked: 0, consumers: q.consumers, retry: 0 });
            if (this.first[name] === undefined) this.first[name] = q.ready + q.unacked;
            cur.ready = Math.max(cur.ready, q.ready);
            cur.unacked = Math.max(cur.unacked, q.unacked);
            cur.retry = Math.max(cur.retry, retry);
            cur.consumers = Math.min(cur.consumers, q.consumers);
          }
        }
        await sleep(this.everyMs);
      }
    })();
  }

  async stop(): Promise<QueueWatch['max']> {
    this.running = false;
    await this.loop;
    return this.max;
  }
}

/* ================================================================================================ quiescence */

export interface QueueSnap {
  backlog: number;
  retrying: number;
  deadLettered: number;
  byQueue: Record<string, { ready: number; unacked: number; consumers: number; kind: string }>;
}

export async function queueSnap(stack: Stack): Promise<QueueSnap> {
  const q = await stack.queues();
  const byQueue: QueueSnap['byQueue'] = {};
  for (const x of q.queues) byQueue[x.name] = { ready: x.ready, unacked: x.unacked, consumers: x.consumers, kind: x.kind };
  return { backlog: q.totals.backlog, retrying: q.totals.retrying, deadLettered: q.totals.deadLettered, byQueue };
}

/**
 * Waits until the broker has nothing left to do for the queues in `only` (default: all main + retry queues) on `stable` consecutive
 * looks. Other runners share the broker, so a caller that has a better signal (its own exam's counters) should pass `only`.
 * The management numbers are refreshed by the broker every 5 seconds, so "quiet" needs readings that span more than one refresh.
 */
export async function waitQuiet(stack: Stack, o: { only?: (name: string) => boolean; stable?: number; timeoutMs?: number; everyMs?: number } = {}): Promise<{ waitedMs: number; snap: QueueSnap }> {
  const t0 = Date.now();
  const need = o.stable ?? 3;
  const timeout = o.timeoutMs ?? T(120_000);
  let ok = 0;
  let snap: QueueSnap | null = null;
  let busyNow: Array<[string, { ready: number; unacked: number }]> = [];
  let lastError = '';
  for (;;) {
    try {
      snap = await queueSnap(stack);
      busyNow = Object.entries(snap.byQueue).filter(([name, q]) => q.kind !== 'dead-letter' && (!o.only || o.only(name)) && q.ready + q.unacked > 0);
      ok = busyNow.length === 0 ? ok + 1 : 0;
    } catch (e) {
      ok = 0; // the management API is slow under load: not quiet yet, look again
      lastError = errMsg(e);
    }
    if (ok >= need && snap) return { waitedMs: Date.now() - t0, snap };
    if (Date.now() - t0 > timeout) throw new Error(`queues did not drain within ${Math.round(timeout / 1000)}s: ${busyNow.slice(0, 6).map(([n, q]) => `${n}=${q.ready}+${q.unacked}`).join(', ')}${lastError ? ` (last error: ${lastError})` : ''}`);
    await sleep(o.everyMs ?? 2500);
  }
}

/**
 * "Every queue is empty" can only be demanded of a stack nobody else uses. On a shared one the platform is SETTLED when it is quiet, or when
 * what is still queued is being worked off by live consumers (somebody else's traffic), and never when a main queue holds work that nobody
 * consumes (a stuck or missing consumer). Retry-tier queues have no consumer by design: they only wait for their back-off to expire.
 */
export async function settled(stack: Stack, o: { only?: (name: string) => boolean; timeoutMs?: number } = {}): Promise<{ quiet: boolean; ok: boolean; detail: string }> {
  try {
    await waitQuiet(stack, { ...o, timeoutMs: o.timeoutMs ?? T(60_000) });
    return { quiet: true, ok: true, detail: 'every queue is empty' };
  } catch (e) {
    const snap = await queueSnap(stack).catch(() => null);
    if (!snap) return { quiet: false, ok: false, detail: `the broker could not be read: ${errMsg(e).slice(0, 160)}` };
    const busy = Object.entries(snap.byQueue).filter(([name, q]) => q.kind !== 'dead-letter' && (!o.only || o.only(name)) && q.ready + q.unacked > 0);
    const stuck = busy.filter(([, q]) => q.kind === 'main' && q.consumers === 0);
    const text = busy.slice(0, 5).map(([n, q]) => `${n}=${q.ready}+${q.unacked} (${q.consumers} consumers)`).join(', ');
    return stuck.length > 0
      ? { quiet: false, ok: false, detail: `work that nobody consumes: ${stuck.map(([n, q]) => `${n}=${q.ready}+${q.unacked}`).join(', ')}` }
      : { quiet: false, ok: true, detail: `other runners' work is still being drained by live consumers (${text}); nothing is stuck` };
  }
}

/** Dead-lettered messages that belong to one exam (the broker is shared with other runners, so totals are not evidence). */
export async function dlqOfExam(stack: Stack, examId: string): Promise<Array<{ queue: string; type?: string; error?: string }>> {
  const snap = await queueSnap(stack);
  const out: Array<{ queue: string; type?: string; error?: string }> = [];
  for (const [name, q] of Object.entries(snap.byQueue)) {
    if (q.kind !== 'dead-letter' || q.ready === 0) continue;
    const main = name.replace(/\.dlq$/, '');
    const r = await stack.admin.get(`/api/v1/ops/dlq/${encodeURIComponent(main)}`, { query: { limit: 100 }, ok: [404] }).catch(() => null);
    for (const m of (r?.body?.messages as any[] | undefined) ?? []) {
      const text = JSON.stringify(m);
      if (text.includes(examId)) out.push({ queue: main, type: m?.envelope?.type ?? m?.type, error: m?.headers?.['x-error'] ?? m?.error });
    }
  }
  return out;
}

/** Resident memory of a component, read from its own /metrics (direct), in MB; null when it cannot be read. */
export async function rssOf(name: string, base?: string): Promise<number | null> {
  const text = process.env.SCENARIO_PROCESS_CONTROL === 'compose'
    ? await composeReading(name, '/metrics')
    : (await rawReq('', 'GET', `${directBase(name, base)}/metrics`, { noThrottle: true, timeoutMs: 4000 })).text;
  const m = /^process_resident_memory_bytes\s+([0-9.e+]+)/m.exec(text ?? '');
  return m ? Math.round(Number(m[1]) / 1024 / 1024) : null;
}

/** One pass over the probe routes: every one of them answers 2xx (the stack was healthy before anything was taken away). */
export async function probeOnce(base: string, routes: ProbeRoute[]): Promise<Array<{ service: string; status: number }>> {
  return mapLimit(routes, 6, async (r) => ({ service: r.service, status: (await rawReq(base, r.method, r.path, { token: r.token, body: r.body, noThrottle: true, noRetry429: true, timeoutMs: 30_000 })).status }));
}

export interface RoundOpts {
  label: string;
  /** components taken away together */
  down: string[];
  how?: Outage;
  /** the outage lasts at least this long (the probes need a few passes) */
  holdMs: number;
  routes: ProbeRoute[];
  /** runs while they are down: in-flight work and the direct assertions of the round */
  during?: () => Promise<void>;
  /** passes of the probe loop required before the outage is lifted */
  rounds?: number;
}

/**
 * One outage, completely watched: probes through the gateway at the whole platform while `down` is away, the control room's view,
 * a trace id that must survive the failure, and the recovery time. Everything is put back in every case (also when `during` fails).
 */
export async function outageRound(ctx: ScenarioCtx, ctl: ComponentCtl, o: RoundOpts): Promise<{ report: ProbeReport; downMs: number; upMs: number }> {
  const { stack } = ctx;
  await until(`${o.label}: every probe route is served before the outage`, async () => (await probeOnce(ctl.base, o.routes)).every((x) => x.status >= 200 && x.status < 300), { timeoutMs: T(90_000), everyMs: 1500 });

  /** One outage, observed: the probes, the control room, the trace id. `during` (the round's own actions) only runs when asked. */
  const observe = async (withDuring: boolean, holdMs: number) => {
    const probe = new OutageProbe(ctl.base, o.routes);
    let report!: ProbeReport;
    let room: string[] = [];
    let echo: string[] = [];
    let duringError: unknown;
    let downMs = 0;
    const downAt = Date.now();
    try {
      await ctl.takeMany(o.down, o.how ?? 'stop');
      probe.start();
      if (withDuring) {
        try {
          await o.during?.();
        } catch (e) {
          duringError = e;
        }
      }
      await probe.waitRounds(o.rounds ?? 4, T(90_000));
      const left = holdMs - (Date.now() - downAt);
      if (left > 0) await sleep(left);
      room = await controlRoomProblems(stack, o.down);
      // a client's own trace id survives the failure: it is in the envelope and the header of the refusal
      const victim = o.routes.find((r) => o.down.includes(r.service));
      if (victim) {
        const tid = `s${ctx.examId.slice(0, 12)}-${Math.random().toString(16).slice(2, 10)}`;
        const r = await rawReq(ctl.base, victim.method, victim.path, { token: victim.token, body: victim.body, headers: { 'x-trace-id': tid }, noThrottle: true, noRetry429: true, timeoutMs: 20_000 });
        if (r.headers.get('x-trace-id') !== tid || r.json?.traceId !== tid) echo = [`sent ${tid}, got header ${r.headers.get('x-trace-id')} body ${r.json?.traceId} (status ${r.status})`];
      }
      downMs = Date.now() - downAt;
      report = await probe.stop();
    } finally {
      await probe.stop().catch(() => undefined);
      await ctl.giveMany(o.down);
    }
    const upAt = Date.now();
    for (const name of o.down) await ctl.healthy(name);
    return { report, room, echo, duringError, downMs, upMs: Date.now() - upAt };
  };

  let r = await observe(true, o.holdMs);
  let problems = degradationProblems(r.report, o.down);
  // a component that was NOT taken away and still answered the outage envelope, or is listed as down: either the outage spread (a defect,
  // which would show again) or another runner on the shared stack disturbed it at that very moment (which does not repeat). Look again, with
  // the same outage but without the round's own actions, before calling it a failure.
  const bystander = (xs: string[], outage: boolean) => xs.some((x) => (outage ? /\(up\)/.test(x) : !o.down.some((d) => x.startsWith(`${d}:`))));
  for (let again = 0; again < 2 && (bystander(problems, true) || bystander(r.room, false)); again++) {
    ctx.log(`${o.label}: something other than ${o.down.join(' + ')} was disturbed during the round (${[...problems.filter((x) => /\(up\)/.test(x)), ...r.room].slice(0, 2).join('; ')}): another runner on the shared stack? The same outage is observed again (${again + 1} of 2), without the round's own actions, once everything has been healthy for a few seconds`);
    await ctl.allHealthy().catch(() => undefined);
    await sleep(8000);
    const next = await observe(false, Math.min(o.holdMs, 6000));
    r = { ...next, duringError: r.duringError };
    problems = degradationProblems(next.report, o.down);
  }
  const { report, room, echo, duringError, downMs, upMs } = r;
  const total = Object.values(report.byService).reduce((s, t) => s + t.n, 0);
  ctx.check(`${o.label}: ${o.down.join(' + ')} away for ${(downMs / 1000).toFixed(1)} s: its routes answer a clean 502/503 envelope (trace id, retry hint), every other component keeps serving, no 5xx storm (${total} probes through the gateway)`, problems.length === 0, problems);
  ctx.check(`${o.label}: the control room lists exactly ${o.down.join(' + ')} as down while they are, and the rest as up`, room.length === 0, room);
  if (o.down.some((d) => o.routes.some((x) => x.service === d))) ctx.check(`${o.label}: the client's own trace id is echoed in the refusal (header and body)`, echo.length === 0, echo);
  ctx.log(`${o.label}: ${o.down.join(' + ')} back and healthy ${(upMs / 1000).toFixed(1)} s after being started`);
  if (duringError) throw duringError;
  return { report, downMs, upMs };
}

/* ================================================================================================ world */

export interface Person {
  label: string;
  name: string;
  dob: string;
  phone: string;
  email: string;
  id: string;
  roll: string;
  http: Http;
  token: string;
  photo: Buffer;
  photoSha: string;
  intentId?: string;
  orderId?: string;
  objectionBatchId?: string;
}

export const STAFF = ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk'] as const;
export type StaffRole = (typeof STAFF)[number];

export interface WorldOpts {
  /** organic candidates registered through the real flow (A, B, C, ...) */
  organic?: number;
  /** seeded applicants on top */
  seeded?: number;
  centres?: number;
  departments?: number;
  /** how far to take the exam: 'applied' (paid) | 'allocated' | 'cards' | 'scanned' | 'staged' | 'live' */
  upTo?: 'applied' | 'allocated' | 'cards' | 'scanned' | 'staged' | 'live';
  /** announce first-issue admit cards by message (gives every candidate an inbox entry before the result) */
  notifyCardReady?: boolean;
  /** file one objection per organic candidate (and pay it) before the key is finalised */
  objections?: boolean;
  seed?: string;
  /** seconds between staging and the announced minute */
  publishLeadSec?: number;
  /** all candidates prefer these districts (centres are generated in the same ones) */
  districts?: number;
  /** extra candidates that register, fill the form and upload a photo but never submit (mass-assignment targets) */
  drafts?: number;
  /** sheets of the scanned stage are uploaded by this hub */
  hubId?: string;
}

export interface World {
  examId: string;
  seed: string;
  people: Person[];
  /** registered candidates with a saved form that never submit (labels after the organic ones) */
  drafts: Person[];
  /** seeded applicants */
  seeded: Array<{ id: string; roll: string }>;
  staff: Record<StaffRole, Http>;
  deptSecrets: Record<string, string>;
  deptIds: string[];
  assignments: Array<{ rollNo: string; shift: number; centreId: string }>;
  plan?: BatchPlan;
  centreIds: string[];
  hubId: string;
  publishAt?: string;
  normRunId?: string;
  keyVersion: number;
}

const STAFF_PASSWORD = (r: string) => `demo-${r}-2026`;

export async function staffClients(stack: Stack): Promise<Record<StaffRole, Http>> {
  const out = {} as Record<StaffRole, Http>;
  for (const r of STAFF) {
    if (r === 'admin') {
      out[r] = stack.admin;
      continue;
    }
    try {
      out[r] = await patient(() => stack.login(`${r}@ssrb.demo`, STAFF_PASSWORD(r), r));
    } catch {
      out[r] = await patient(() => stack.mint({ role: r, name: `demo ${r}` }));
    }
  }
  return out;
}

export interface NewExamOpts {
  id?: string;
  /** days until the first exam day */
  examInDays?: number;
  feePaise?: number;
  closesInDays?: number;
}

export async function createExam(stack: Stack, examId: string, o: NewExamOpts = {}): Promise<void> {
  const now = Date.now();
  await patient(() =>
    stack.admin.post('/api/v1/exams', {
      id: examId,
      name: `Hardening exam ${examId}`,
      shortName: 'HARD',
      examDate: iso(now + (o.examInDays ?? 10) * 86_400_000).slice(0, 10),
      applicationOpensAt: iso(now - 86_400_000),
      applicationClosesAt: iso(now + (o.closesInDays ?? 3) * 86_400_000),
      ...(o.feePaise !== undefined ? { feePaise: o.feePaise } : {}),
    }),
  );
}

export async function genDepartments(stack: Stack, examId: string, count: number, totalVacancies: number): Promise<Record<string, string>> {
  const r = await patient(() => stack.admin.post(`/api/v1/exams/${examId}/departments/generate`, { count, totalVacancies: Math.max(totalVacancies, count * 2), seed: examId }));
  const out: Record<string, string> = {};
  for (const d of r.body.departments as Array<{ deptId: string; secret?: string }>) if (d.secret) out[d.deptId] = d.secret;
  return out;
}

export async function genKey(stack: Stack, examId: string, seed: string): Promise<void> {
  await patient(() => stack.admin.post(`/api/v1/exams/${examId}/keys/versions/generate-demo`, { seed }));
}

export async function genCentres(stack: Stack, examId: string, o: { centres: number; districts: number; target: number; seed: string }): Promise<string[]> {
  await patient(() => stack.admin.post(`/api/v1/exams/${examId}/allocation/centres/generate`, { centres: o.centres, districts: o.districts, targetCandidates: o.target, seed: o.seed }));
  return Array.from({ length: o.centres }, (_, i) => `C-${String(i + 1).padStart(3, '0')}`);
}

export interface PersonSpec {
  label: string;
  name?: string;
  dob?: string;
  phone?: string;
  email?: string;
  groundFloor?: boolean;
  scribe?: boolean;
  districtPrefs?: string[];
  postPrefs?: string[];
  colour?: [number, number, number];
}

/** Register, fill in the form and upload a photo (not yet submitted). Names, numbers and addresses are canaries no real person has. */
export async function registerPerson(stack: Stack, examId: string, spec: PersonSpec, salt: string): Promise<Person> {
  const k = spec.label.charCodeAt(0) % 90;
  const name = spec.name ?? `Canary${spec.label}${salt} Zzyzx${spec.label}`;
  const dob = spec.dob ?? `199${(k % 9) + 1}-0${(k % 9) + 1}-1${(k % 8) + 1}`;
  // +91 5xxxxxxxxx: Indian mobile numbers start with 6-9, so these can never belong to a real person (and are unique per exam and label)
  const phone = spec.phone ?? `+915${String(Number.parseInt(sha256(`${salt}:${spec.label}`).slice(0, 8), 16) % 1_000_000_000).padStart(9, '0')}`;
  const email = spec.email ?? `canary-${spec.label.toLowerCase()}-${salt}@example.test`;
  const reg = await patient(() => stack.anon.post('/api/v1/auth/register', { email, phone, password: `pw-${uuid()}`, name }));
  const http = stack.anon.as(reg.body.token, `person:${spec.label}`);
  const photo = pngOf(...(spec.colour ?? [(k * 37) % 256, (k * 91) % 256, (k * 53) % 256]));
  await patient(() =>
    http.put(`/api/v1/exams/${examId}/applications/me`, {
      name,
      dob,
      phone,
      email,
      category: 'GEN',
      needs: { groundFloor: spec.groundFloor ?? false, scribe: spec.scribe ?? false },
      districtPrefs: spec.districtPrefs ?? ['D01', 'D02', 'D03'],
      postPrefs: spec.postPrefs ?? ['dept-01-P1', 'dept-02-P1'],
    }),
  );
  const up = await patient(() => http.req('PUT', `/api/v1/exams/${examId}/applications/me/photo`, { raw: photo, headers: { 'content-type': 'image/png' } }));
  return { label: spec.label, name, dob, phone: reg.body.user.phone ?? phone, email, id: reg.body.user.id, roll: '', http, token: reg.body.token, photo, photoSha: up.body.photo.sha256 };
}

export async function submitPerson(p: Person, examId: string): Promise<string> {
  const r = await patient(() => p.http.post(`/api/v1/exams/${examId}/applications/me/submit`));
  p.roll = r.body.rollNo;
  return p.roll;
}

/** Click "pay", pay at the simulated bank, wait until the application is COMPLETE. */
export async function payPerson(stack: Stack, p: Person, examId: string, o: { wait?: boolean } = {}): Promise<{ intentId: string; orderId: string }> {
  const fee = await patient(() => p.http.post(`/api/v1/exams/${examId}/payments/fee`, {}, { headers: { 'idempotency-key': uuid() }, ok: [202] }));
  p.intentId = fee.body.intent.id;
  p.orderId = fee.body.intent.orderId;
  if (p.orderId) await patient(() => stack.anon.post(`/api/v1/demo/pay/${p.orderId}`, { outcome: 'success' }));
  if (o.wait !== false) await waitComplete(p, examId);
  return { intentId: p.intentId!, orderId: p.orderId! };
}

export async function waitComplete(p: Person, examId: string, timeoutMs = T(60_000)): Promise<void> {
  await until(`${p.label} application COMPLETE`, async () => (await p.http.get(`/api/v1/exams/${examId}/applications/me`)).body.status === 'COMPLETE', { timeoutMs, everyMs: 400 });
}

export async function seedApplicants(stack: Stack, examId: string, o: { count: number; startIndex: number; seed: string; districts?: string[] }): Promise<void> {
  if (o.count <= 0) return;
  await patient(() => stack.admin.post(`/api/v1/exams/${examId}/applications/seed`, { count: o.count, startIndex: o.startIndex, seed: o.seed, ...(o.districts ? { districts: o.districts } : {}) }));
}

export async function runAllocation(controller: Http, examId: string, seed: string, kind: 'FULL' | 'TOPUP' = 'FULL'): Promise<any> {
  const r = await patient(() => controller.post(`/api/v1/exams/${examId}/allocation/runs`, { kind, seed }, { ok: [202, 409] }));
  const runId = r.body.runId ?? r.body.error?.details?.runId;
  return until(`allocation ${kind} run COMPLETED`, async () => {
    const x = (await controller.get(`/api/v1/exams/${examId}/allocation/runs/${runId}`)).body;
    if (x.state === 'FAILED') throw new Error(`allocation run failed: ${JSON.stringify(x).slice(0, 300)}`);
    return x.state === 'COMPLETED' ? x : null;
  }, { timeoutMs: T(120_000), everyMs: 500 });
}

export async function listAssignments(controller: Http, examId: string): Promise<Array<{ rollNo: string; shift: number; centreId: string; candidateId: string; seatNo: number }>> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await controller.get(`/api/v1/exams/${examId}/allocation/assignments`, { query: { limit: 1000, cursor } });
    out.push(...r.body.items);
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor;
  }
  return out;
}

export async function releaseCards(controller: Http, examId: string, expected: number, timeoutMs = T(120_000)): Promise<void> {
  await patient(() => controller.post(`/api/v1/exams/${examId}/cards/release`, {}, { ok: [202, 409] }));
  await until(`${expected} admit cards issued`, async () => ((await controller.get(`/api/v1/exams/${examId}/cards/summary`)).body.cards.ISSUED as number) >= expected, { timeoutMs, everyMs: 500 });
}

/** Upload one answer-sheet image per assignment through the scan-hub simulator, like a real hub. */
export async function uploadSheets(stack: Stack, examId: string, o: { hubId: string; assignments: Array<{ rollNo: string; shift: number }>; seed: string; batchId?: string; concurrency?: number }): Promise<BatchPlan> {
  const plan = buildSheetBatch({ examId, rollNos: o.assignments.map((a) => ({ rollNo: a.rollNo, shift: a.shift })), seed: o.seed });
  const hub = (await stack.mint({ role: 'hub', hubId: o.hubId, name: `hub ${o.hubId}` })) as Http;
  const job = await patient(() => stack.sim('scan-hub').post('/_control/jobs', { examId, hubId: o.hubId, token: hub.token, batchId: o.batchId ?? 'B1', expectedSheets: plan.sheets.length, sheets: plan.sheets, concurrency: o.concurrency ?? 4 }));
  const rep = await until('hub job finished', async () => {
    const r = await stack.sim('scan-hub').get(`/_control/jobs/${job.jobId}`);
    return r.done ? r : null;
  }, { timeoutMs: T(180_000), everyMs: 400 });
  if (rep.state !== 'DONE') throw new Error(`hub job ${rep.state}: ${JSON.stringify(rep.errors).slice(0, 300)}`);
  return plan;
}

export async function waitScanComplete(stack: Stack, examId: string, sheets: number, timeoutMs = T(120_000)): Promise<void> {
  await until(`${sheets} sheets read and coverage complete`, async () => {
    const s = (await stack.admin.get(`/api/v1/exams/${examId}/scanning/summary`)).body;
    return s.sheets.total >= sheets && s.coverage.complete;
  }, { timeoutMs, everyMs: 500 });
}

/** Finalise the key, score, normalise (final), stage the revision. Returns the announced minute (exam clock). */
export async function finaliseAndStage(stack: Stack, staff: Record<StaffRole, Http>, examId: string, o: { keyVersion?: number; leadSec: number }): Promise<{ publishAt: string; normRunId: string; keyVersion: number }> {
  const latest = (await staff.key_expert.get(`/api/v1/exams/${examId}/keys/versions`)).body.latestVersion as number;
  const keyVersion = o.keyVersion ?? latest;
  await patient(() => staff.key_expert.post(`/api/v1/exams/${examId}/keys/versions/${keyVersion}/finalise`, {}));
  await until('every sheet scored at the final key (and the scoring service knows that key is final: it hears of it by an event)', async () => {
    const s = (await staff.results_officer.get(`/api/v1/exams/${examId}/scoring/summary`)).body;
    const v = s.keyVersions.find((k: any) => k.version === keyVersion);
    return v && v.pending === 0 && s.sheets.eligible > 0 && s.finalKeyVersion === keyVersion;
  }, { timeoutMs: T(120_000), everyMs: 500 });
  const norm = await patient(() => staff.results_officer.post(`/api/v1/exams/${examId}/scoring/normalisation/runs`, { final: true }, { ok: [409] }));
  if (norm.status === 409) throw new Error(`final normalisation refused: ${JSON.stringify(norm.body).slice(0, 300)}`);
  const normRunId = norm.body.normRunId as string;
  await until('normalisation DONE', async () => {
    const x = (await staff.results_officer.get(`/api/v1/exams/${examId}/scoring/normalisation/runs/${normRunId}`)).body;
    if (x.state === 'FAILED') throw new Error(`normalisation failed: ${x.failReason}`);
    return x.state === 'DONE';
  }, { timeoutMs: T(120_000), everyMs: 500 });
  const now = (await stack.clock.get(examId)).now;
  const publishAt = iso(Date.parse(now) + o.leadSec * 1000);
  const st = await patient(() => staff.results_officer.post(`/api/v1/exams/${examId}/results/revisions`, { normRunId, publishAt }, { ok: [409] }));
  if (st.status === 409) throw new Error(`staging refused: ${JSON.stringify(st.body).slice(0, 400)}`);
  await until('revision STAGED', async () => {
    const r = (await staff.results_officer.get(`/api/v1/exams/${examId}/results/revisions/${st.body.revision}`)).body;
    return r.status === 'STAGED' || r.status === 'PUBLISHED';
  }, { timeoutMs: T(120_000), everyMs: 500 });
  return { publishAt, normRunId, keyVersion };
}

/**
 * The whole exam, application to (optionally) published result. Candidates A, B, C... are organic: they register, fill the form,
 * upload a photo, submit and pay at the simulated bank, so they own real payment intents, receipts, objections, and so on.
 */
export async function buildWorld(ctx: ScenarioCtx, o: WorldOpts = {}): Promise<World> {
  const { stack, examId } = ctx;
  const seed = o.seed ?? ctx.seed;
  const organic = o.organic ?? 3;
  const seeded = o.seeded ?? 9;
  const total = organic + seeded;
  const districts = o.districts ?? 3;
  const upTo = o.upTo ?? 'live';
  const rank = ['applied', 'allocated', 'cards', 'scanned', 'staged', 'live'].indexOf(upTo);
  const salt = `${seed.replace(/[^a-z0-9]/gi, '').slice(0, 4)}${examId.slice(-4)}`.toLowerCase();
  const hubId = o.hubId ?? `H-${salt}-1`;

  const staff = await ctx.step('staff logins', () => staffClients(stack));
  await ctx.step('exam, departments, key, centres', async () => {
    await createExam(stack, examId);
    // the exam id also keys the generators: every exam in the shared stack gets its own people
  });
  const deptCount = o.departments ?? 3;
  const deptSecrets = await genDepartments(stack, examId, deptCount, Math.max(deptCount * 4, total));
  await genKey(stack, examId, `${seed}-key`);
  const centreIds = await genCentres(stack, examId, { centres: o.centres ?? 3, districts, target: total, seed: `${seed}-c` });
  const districtCodes = Array.from({ length: districts }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);

  const people: Person[] = [];
  await ctx.step(`${organic} organic candidates apply and pay`, async () => {
    for (let i = 0; i < organic; i++) {
      const label = String.fromCharCode(65 + i);
      const p = await registerPerson(stack, examId, { label, districtPrefs: districtCodes.slice(0, 3), postPrefs: [`dept-0${(i % deptCount) + 1}-P1`, `dept-0${((i + 1) % deptCount) + 1}-P1`], groundFloor: i === 2 }, salt);
      await submitPerson(p, examId);
      people.push(p);
    }
    for (const p of people) await payPerson(stack, p, examId, { wait: false });
    for (const p of people) await waitComplete(p, examId);
  });
  await ctx.step(`${seeded} seeded applicants`, () => seedApplicants(stack, examId, { count: seeded, startIndex: organic, seed: `${seed}-s`, districts: districtCodes }));
  const seededList = Array.from({ length: seeded }, (_, i) => ({ id: uuidv5(`${examId}:cand:${organic + i}`), roll: `SG26${String(organic + i + 1).padStart(6, '0')}` }));

  const drafts: Person[] = [];
  for (let i = 0; i < (o.drafts ?? 0); i++) drafts.push(await registerPerson(stack, examId, { label: String.fromCharCode(65 + organic + i), districtPrefs: districtCodes.slice(0, 3) }, salt));

  const world: World = { examId, seed, people, drafts, seeded: seededList, staff, deptSecrets, deptIds: Object.keys(deptSecrets).sort(), assignments: [], centreIds, hubId, keyVersion: 1 };
  if (rank < 1) return world;

  if (o.notifyCardReady) await patient(() => staff.results_officer.put(`/api/v1/exams/${examId}/notifications/settings`, { notifyCardReady: true }));
  await ctx.step('allocation', () => runAllocation(staff.controller, examId, `${seed}-a`));
  const assigns = await listAssignments(staff.controller, examId);
  world.assignments = assigns.map((a) => ({ rollNo: a.rollNo, shift: a.shift, centreId: a.centreId }));
  if (assigns.length < total) throw new Error(`allocation seated ${assigns.length} of ${total} (centres too small?)`);
  if (rank < 2) return world;

  await ctx.step('admit cards', () => releaseCards(staff.controller, examId, total));
  if (rank < 3) return world;

  if (o.objections) {
    await ctx.step('objections filed and paid', async () => {
      for (const [i, p] of people.slice(0, 2).entries()) {
        const r = await patient(() => p.http.post(`/api/v1/exams/${examId}/objections`, { questions: [{ q: 3 + i, claimed: 'C', reason: `canary reason of ${p.label}` }] }));
        p.objectionBatchId = r.body.batchId;
        const pay = await patient(() => p.http.post(`/api/v1/exams/${examId}/payments/objection-fee`, { batchId: p.objectionBatchId }, { headers: { 'idempotency-key': uuid() }, ok: [202] }));
        if (pay.body.intent?.orderId) await patient(() => stack.anon.post(`/api/v1/demo/pay/${pay.body.intent.orderId}`, { outcome: 'success' }));
      }
    });
  }

  const plan = await ctx.step('answer sheets', async () => {
    const pl = await uploadSheets(stack, examId, { hubId, assignments: world.assignments, seed: `${seed}-sheets` });
    await waitScanComplete(stack, examId, world.assignments.length);
    return pl;
  });
  world.plan = plan;
  if (rank < 4) return world;

  const staged = await ctx.step('key final, scoring, normalisation, staged revision', () => finaliseAndStage(stack, staff, examId, { leadSec: o.publishLeadSec ?? 90 }));
  world.publishAt = staged.publishAt;
  world.normRunId = staged.normRunId;
  world.keyVersion = staged.keyVersion;
  if (rank < 5) return world;

  await ctx.step('the announced minute passes', async () => {
    await stack.clock.advance(examId, (o.publishLeadSec ?? 90) + 5);
    await until('result is live', async () => ((await stack.anon.get(`/api/v1/exams/${examId}/results/status`)).body as { state: string }).state === 'LIVE', { timeoutMs: T(30_000), everyMs: 300 });
  });
  return world;
}

/* ================================================================================================ the soak engine (21) */

export interface Step {
  /** position in the whole schedule (printed, and what a "prefix" counts) */
  i: number;
  epoch: number;
  kind: 'op' | 'fault' | 'barrier';
  name: string;
  /** steps of one lane run one after the other; different lanes run concurrently (bounded by the parallelism) */
  lane: string;
  args: Record<string, unknown>;
}

export const renderStep = (s: Step): string => `#${String(s.i).padStart(3, '0')} e${s.epoch} ${s.kind === 'fault' ? '!' : s.kind === 'barrier' ? '|' : ' '} ${s.lane.padEnd(12)} ${s.name}${Object.keys(s.args).length ? ` ${JSON.stringify(s.args)}` : ''}`;

/** A random merge of several ordered lists that keeps the order inside each list. */
export function interleave<X>(rng: Rng, lists: X[][]): X[] {
  const rest = lists.map((l) => [...l]);
  const out: X[] = [];
  for (;;) {
    const live = rest.filter((l) => l.length > 0);
    if (live.length === 0) return out;
    // weighted by what is left, so long lists are spread over the whole merge
    let k = rng.int(1, live.reduce((s, l) => s + l.length, 0));
    for (const l of live) {
      k -= l.length;
      if (k <= 0) {
        out.push(l.shift()!);
        break;
      }
    }
  }
}

/**
 * Runs steps with bounded parallelism: the steps of one lane keep their order, lanes run concurrently, at most `parallel` operations are
 * in flight at once. Fault steps (lane "fault") never take a place: they are the weather, not the traffic.
 */
export async function runLanes(steps: readonly Step[], parallel: number, run: (s: Step) => Promise<void>): Promise<void> {
  const lanes = new Map<string, Step[]>();
  for (const s of steps) lanes.set(s.lane, [...(lanes.get(s.lane) ?? []), s]);
  let free = parallel;
  const waiting: Array<() => void> = [];
  const acquire = async () => {
    if (free > 0) {
      free--;
      return;
    }
    await new Promise<void>((r) => waiting.push(r));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else free++;
  };
  await Promise.all(
    [...lanes.entries()].map(async ([lane, list]) => {
      for (const s of list) {
        if (lane === 'fault') await run(s);
        else {
          await acquire();
          try {
            await run(s);
          } finally {
            release();
          }
        }
      }
    }),
  );
}

/** Smallest k in [1, total] for which `fails(k)` holds, assuming a failing prefix stays failing (standard bisection; `total` is known to fail). */
export async function bisectPrefix(total: number, fails: (k: number) => Promise<boolean>, log: (m: string) => void, o: { deadlineMs?: number } = {}): Promise<{ k: number; exact: boolean; probes: number }> {
  let lo = 1;
  let hi = total;
  let probes = 0;
  while (lo < hi) {
    // out of time: the smallest prefix seen to fail so far is the answer, said to be an upper bound
    if (o.deadlineMs !== undefined && Date.now() > o.deadlineMs) {
      log(`bisect: out of time after ${probes} probes; the smallest failing prefix seen has ${hi} steps (the true minimum is between ${lo} and ${hi})`);
      return { k: hi, exact: false, probes };
    }
    const mid = Math.floor((lo + hi) / 2);
    const f = await fails(mid);
    probes++;
    log(`bisect: prefix of ${mid} steps ${f ? 'still fails' : 'passes'}  (candidates ${lo}..${hi})`);
    if (f) hi = mid;
    else lo = mid + 1;
  }
  return { k: lo, exact: true, probes };
}

/** Retries what is transient (no answer, 502/503/504, 429 of the edge, a few 500s, an idempotency key still in flight) until the budget is spent. */
export async function resilient(base: string, method: string, path: string, o: RawOpts & { budgetMs?: number } = {}): Promise<Raw> {
  const t0 = Date.now();
  let internal = 0;
  for (let attempt = 0; ; attempt++) {
    const r = await rawReq(base, method, path, { ...o, noRetry429: true, noThrottle: true, timeoutMs: o.timeoutMs ?? 30_000 });
    const transient = r.status === 0 || isUnavailable(r) || r.status === 504 || isEdge429(r) || (r.status === 500 && ++internal <= 3) || (r.status === 409 && r.json?.error?.code === 'IDEMPOTENCY_IN_PROGRESS');
    if (!transient || Date.now() - t0 > (o.budgetMs ?? T(90_000))) return r;
    await sleep(Math.min(3000, 400 + attempt * 400));
  }
}

/* ================================================================================================ ground truth shared by 20 and 21 */

/** What the simulated bank really did for one payment intent (its receipt): captures, money in, money back. */
export async function bankTruth(stack: Stack, intentId: string): Promise<{ orders: string[]; captures: number; capturedPaise: number; refundedPaise: number }> {
  const stats = await stack.sim('payment-gateway').stats();
  return stats.receipts?.[intentId] ?? { orders: [], captures: 0, capturedPaise: 0, refundedPaise: 0 };
}

export interface BankCallbacks {
  scheduled: number;
  sent: number;
  delivered: number;
  failed: number;
  dropped: number;
  abandoned: number;
  pending: number;
}
export const bankCallbacks = async (stack: Stack): Promise<BankCallbacks> => (await stack.sim('payment-gateway').stats()).callbacks as BankCallbacks;

/** The finance view of one candidate's money for one purpose: what the platform's ledger says. */
export async function ledgerMoney(finance: Http, examId: string, candidateId: string, purpose: 'EXAM_FEE' | 'OBJECTION_FEE' = 'EXAM_FEE'): Promise<{ chargedPaise: number; refundedPaise: number; netPaise: number; charges: number; refunds: number; waivers: number }> {
  const out = { chargedPaise: 0, refundedPaise: 0, netPaise: 0, charges: 0, refunds: 0, waivers: 0 };
  let cursor: number | undefined;
  for (;;) {
    const r = await finance.get(`/api/v1/exams/${examId}/payments/ledger`, { query: { candidateId, limit: 1000, cursor } });
    for (const l of r.body.entries as Array<{ kind: string; amountPaise: number; purpose: string }>) {
      if (l.purpose !== purpose) continue;
      if (l.kind === 'CHARGE') {
        out.charges++;
        out.chargedPaise += Math.abs(l.amountPaise);
      } else if (l.kind === 'REFUND') {
        out.refunds++;
        out.refundedPaise += Math.abs(l.amountPaise);
      } else if (l.kind === 'WAIVER') out.waivers++;
    }
    if (!r.body.nextCursor) break;
    cursor = r.body.nextCursor;
  }
  out.netPaise = out.chargedPaise - out.refundedPaise;
  return out;
}

export interface LedgerEvent {
  seq: number;
  id: string;
  type: string;
  occurredAt: string;
  key: string | null;
  payload: any;
}

/** Events of an exam from the append-only history (admin: payloads included), oldest first. */
export async function ledgerHistory(stack: Stack, examId: string, types: readonly string[]): Promise<LedgerEvent[]> {
  const out: LedgerEvent[] = [];
  let afterSeq = 0;
  for (;;) {
    const r = await stack.admin.get(`/api/v1/history/events`, { query: { examId, types: types.join(','), afterSeq, limit: 2000 }, timeoutMs: 60_000 });
    const items = (r.body.events ?? r.body.items ?? []) as LedgerEvent[];
    out.push(...items);
    if (items.length < 2000) break;
    afterSeq = items[items.length - 1]!.seq;
  }
  return out;
}

export interface VendorMsg {
  notificationId: string;
  channel: 'SMS' | 'WHATSAPP';
  to: string;
}

const CLIENT_REF = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(SMS|WHATSAPP)$/;

/** What a vendor REALLY accepted (its own report, not the platform's belief), for the notification ids that are ours. */
export async function vendorTruth(stack: Stack, sim: 'sms-vendor' | 'whatsapp-vendor', mine: ReadonlySet<string>): Promise<VendorMsg[]> {
  const s = stack.sim(sim);
  const out: VendorMsg[] = [];
  let cursor = '0';
  for (;;) {
    const r = (await patient(() => s.get('/_report', { limit: 1000, cursor }), { tries: 8, everyMs: 2500 })) as { items: Array<{ to: string; messages: Array<{ clientRef: string }> }>; nextCursor: string | null };
    for (const it of r.items) for (const m of it.messages) {
      const x = CLIENT_REF.exec(m.clientRef);
      if (x && mine.has(x[1]!)) out.push({ notificationId: x[1]!, channel: x[2] as VendorMsg['channel'], to: it.to });
    }
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return out;
}

/* ---------------------------------------------------------------- the oracle's view of an exam (independent of every service) */

export interface OracleCand {
  candidateId: string;
  rollNo: string;
  name: string;
  dob: string;
  postPrefs: string[];
  submittedAt: string;
  shift: number;
  responses: string;
}
export interface OraclePost {
  postId: string;
  vacancies: number;
}

export interface Expected {
  rollNo: string;
  candidateId: string;
  rawX100: number;
  correct: number;
  wrong: number;
  blank: number;
  normalisedX100: number;
  rank: number;
  position: number;
  postId: string | null;
  shift: number;
}

/** Raw marks, exact normalisation, merit order and selection of the whole exam computed from the candidates' answers and the key alone. */
export function expectedResults(cands: readonly OracleCand[], key: Record<number, string[]>, posts: readonly OraclePost[]): Map<string, Expected> {
  const scored = cands.map((c) => ({ c, s: scoreSheet(c.responses, key[c.shift]!) }));
  const norm = normalise(scored.map((x) => ({ id: x.c.candidateId, shift: x.c.shift, rawX100: x.s.rawX100 })));
  const ranked = rankMerit(scored.map((x) => ({ id: x.c.candidateId, normalisedX100: norm.normalisedX100.get(x.c.candidateId)!, wrong: x.s.wrong, dob: x.c.dob, submittedAt: x.c.submittedAt, rollNo: x.c.rollNo, postPrefs: x.c.postPrefs })));
  const vacancies: Record<string, number> = {};
  for (const p of posts) vacancies[p.postId] = p.vacancies;
  const chosen = selectByPreference(ranked, vacancies);
  const by = new Map(scored.map((x) => [x.c.candidateId, x]));
  return new Map(
    ranked.map((r) => {
      const x = by.get(r.id)!;
      return [x.c.rollNo, { rollNo: x.c.rollNo, candidateId: x.c.candidateId, rawX100: x.s.rawX100, correct: x.s.correct, wrong: x.s.wrong, blank: x.s.blank, normalisedX100: r.normalisedX100, rank: r.rank, position: r.position, postId: chosen.get(r.id) ?? null, shift: x.c.shift }];
    }),
  );
}

/** Differences between a published result document (public lookup / results/me) and the oracle's row ([] = identical). */
export function resultDocProblems(doc: any, e: Expected, publishAt?: string): string[] {
  const p: string[] = [];
  const m = doc?.marks;
  if (doc?.rollNo !== e.rollNo) p.push(`roll ${doc?.rollNo} != ${e.rollNo}`);
  if (!m || m.rawX100 !== e.rawX100 || m.correct !== e.correct || m.wrong !== e.wrong || m.blank !== e.blank || m.normalisedX100 !== e.normalisedX100 || m.shift !== e.shift) p.push(`${e.rollNo}: marks ${JSON.stringify(m)} != oracle ${JSON.stringify([e.rawX100, e.correct, e.wrong, e.blank, e.normalisedX100, e.shift])}`);
  if (doc?.rank !== e.rank) p.push(`${e.rollNo}: rank ${doc?.rank} != oracle ${e.rank}`);
  if ((doc?.selection?.postId ?? null) !== e.postId) p.push(`${e.rollNo}: selection ${doc?.selection?.postId ?? null} != oracle ${e.postId}`);
  if (publishAt && doc?.publishedAt && Date.parse(doc.publishedAt) < Date.parse(publishAt)) p.push(`${e.rollNo}: published at ${doc.publishedAt}, before the announced minute ${publishAt}`);
  return p;
}

/* ---------------------------------------------------------------- scan-hub jobs without waiting for the end */

export async function startHubJob(stack: Stack, o: { examId: string; hubId: string; batchId: string; sheets: BatchPlan['sheets']; seed: string; concurrency?: number; chunkBytes?: number; maxRetries?: number; breakEverySheets?: number; duplicateBatch?: boolean; asHubId?: string; asToken?: string }): Promise<string> {
  const hub = await patient(() => stack.mint({ role: 'hub', hubId: o.hubId, name: `hub ${o.hubId}` }));
  const job = await patient(() => stack.sim('scan-hub').post('/_control/jobs', { examId: o.examId, hubId: o.hubId, token: hub.token, batchId: o.batchId, expectedSheets: o.sheets.length, sheets: o.sheets, seed: o.seed, concurrency: o.concurrency ?? 4, chunkBytes: o.chunkBytes ?? 65_536, maxRetries: o.maxRetries ?? 60, ...(o.breakEverySheets ? { breakEverySheets: o.breakEverySheets, autoResume: true } : {}), ...(o.duplicateBatch ? { duplicateBatch: true, asHubId: o.asHubId, asToken: o.asToken } : {}) }));
  return job.jobId as string;
}

export interface HubJobView {
  state: string;
  done: boolean;
  sheetsPlanned: number;
  uploaded: number;
  duplicates: number;
  conflicts: number;
  retries: number;
  resumed: number;
  restarts: number;
  bytesSent: number;
  errors: string[];
}
export const hubJob = async (stack: Stack, jobId: string): Promise<HubJobView> => (await stack.sim('scan-hub').get(`/_control/jobs/${jobId}`)) as HubJobView;

export async function awaitHubJob(stack: Stack, jobId: string, timeoutMs = T(300_000)): Promise<HubJobView> {
  return until(`hub job ${jobId.slice(0, 8)} finishes`, async () => {
    const r = await hubJob(stack, jobId).catch(() => null);
    return r?.done ? r : null;
  }, { timeoutMs, everyMs: 500 });
}

/** A seeded RNG for one purpose inside a scenario, independent of how many numbers other purposes drew. */
export const fork = (ctx: ScenarioCtx, purpose: string): Rng => new Rng(`${ctx.seed}:${purpose}`);

export type { Role };
