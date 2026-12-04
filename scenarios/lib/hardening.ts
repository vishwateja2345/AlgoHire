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
import type { ScenarioCtx } from './runner';

export const ROOT = process.env.PH_ROOT ?? process.cwd();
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
      if (o.retryInfra && attempt < 10 && (out.status === 502 || out.status === 503) && ['UPSTREAM_UNAVAILABLE', 'SERVICE_PAUSED', 'BUSY'].includes(out.json?.error?.code)) {
        await sleep(1500);
        continue;
      }
      return out;
    } catch (e) {
      if (o.retryInfra && attempt < 10) {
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
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const transient = e instanceof HttpError ? [425, 429, 502, 503, 504].includes(e.status) : /fetch failed|ECONNREFUSED|ECONNRESET|socket|timed out|aborted/i.test(errMsg(e));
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

export type Outage = 'stop' | 'pause' | 'crash';

/**
 * Stop / start / kill / pause one component. With the dev-stack supervisor (`node scripts/dev-stack.mjs`) present and running, `stop`
 * is a real stop (SIGTERM, the process is gone and stays gone until `start`), exactly like `docker compose stop <name>`. Without
 * it, the chaos API is used: `pause` makes the component answer 503 and detach its consumers (a stopped service as far as every
 * client and queue is concerned) and `crash` is a real SIGKILL (restarted by whatever supervises it: compose's restart policy).
 */
export class ComponentCtl {
  private supervised: boolean | null = null;
  /** everything this controller took away and has not given back yet */
  private readonly outstanding = new Map<string, Outage>();

  constructor(private readonly stack: Stack) {}

  get base(): string {
    return this.stack.base;
  }

  async hasSupervisor(): Promise<boolean> {
    if (this.supervised !== null) return this.supervised;
    if (!existsSync(DEV_STACK)) return (this.supervised = false);
    const r = await run('node', [DEV_STACK, 'status'], 20_000);
    return (this.supervised = /supervisor running/.test(r.out));
  }

  /** the gateway cannot be asked (through itself) to resume itself: it is addressed directly with the service token */
  private async chaosCall(name: string, action: 'pause' | 'resume' | 'crash-now'): Promise<void> {
    if (name === 'gateway') {
      await rawReq('', 'POST', `${directBase('gateway', this.base)}/_chaos/${action}`, { noThrottle: true, headers: { 'x-service-token': SERVICE_TOKEN }, body: {}, timeoutMs: 8000 });
      return;
    }
    await this.stack.chaos.call(name, action);
  }

  async take(name: string, how: Outage = 'stop'): Promise<Outage> {
    if (how === 'stop' && (await this.hasSupervisor())) {
      this.outstanding.set(name, 'stop');
      const r = await run('node', [DEV_STACK, 'down', name], 60_000);
      if (r.code !== 0 || /still stopping/.test(r.out)) throw new Error(`could not stop ${name}: ${r.out.trim()}`);
      return 'stop';
    }
    if (how === 'crash') {
      this.outstanding.set(name, 'crash');
      await this.chaosCall(name, 'crash-now').catch(() => undefined);
      return 'crash';
    }
    this.outstanding.set(name, 'pause');
    await this.chaosCall(name, 'pause');
    return 'pause';
  }

  async give(name: string): Promise<void> {
    const how = this.outstanding.get(name);
    if (!how) return;
    if (how === 'stop') {
      const r = await run('node', [DEV_STACK, 'up', name], 60_000);
      if (r.code !== 0) throw new Error(`could not start ${name}: ${r.out.trim()}`);
    } else if (how === 'pause') {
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
    this.outstanding.delete(name);
  }

  /** put everything back (cleanup path: never throws) */
  async giveAll(): Promise<void> {
    for (const name of [...this.outstanding.keys()]) await this.give(name).catch(() => undefined);
  }

  /** wait until the component answers /healthz again (a crashed one is restarted by the supervisor after about a second) */
  async healthy(name: string, timeoutMs = 60_000): Promise<number> {
    const t0 = Date.now();
    const url = `${directBase(name, this.base)}/healthz`;
    for (;;) {
      const r = await rawReq('', 'GET', url, { noThrottle: true, timeoutMs: 2000 });
      if (r.status === 200) return Date.now() - t0;
      if (Date.now() - t0 > timeoutMs) throw new Error(`${name} did not become healthy within ${Math.round(timeoutMs / 1000)}s (last: ${r.status || r.error})`);
      await sleep(400);
    }
  }

  /** every component reports healthy through the operator API (the documented way to look) */
  async allHealthy(timeoutMs = 60_000): Promise<void> {
    await until('every component healthy', async () => {
      const s = (await this.stack.admin.get('/api/v1/ops/services', { timeoutMs: 15_000 }).catch(() => null))?.body as { services: Array<{ name: string; ok: boolean; kind: string }> } | undefined;
      if (!s) return false;
      return s.services.filter((x) => !x.ok && x.kind !== 'worker').length === 0;
    }, { timeoutMs, everyMs: 1000 });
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
 */
export async function waitQuiet(stack: Stack, o: { only?: (name: string) => boolean; stable?: number; timeoutMs?: number; everyMs?: number } = {}): Promise<{ waitedMs: number; snap: QueueSnap }> {
  const t0 = Date.now();
  const need = o.stable ?? 3;
  let ok = 0;
  let snap = await queueSnap(stack);
  for (;;) {
    snap = await queueSnap(stack);
    const busy = Object.entries(snap.byQueue).filter(([name, q]) => q.kind !== 'dead-letter' && (!o.only || o.only(name)) && q.ready + q.unacked > 0);
    ok = busy.length === 0 ? ok + 1 : 0;
    if (ok >= need) return { waitedMs: Date.now() - t0, snap };
    if (Date.now() - t0 > (o.timeoutMs ?? 120_000)) throw new Error(`queues did not drain within ${Math.round((o.timeoutMs ?? 120_000) / 1000)}s: ${busy.slice(0, 6).map(([n, q]) => `${n}=${q.ready}+${q.unacked}`).join(', ')}`);
    await sleep(o.everyMs ?? 1000);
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
  const r = await rawReq('', 'GET', `${directBase(name, base)}/metrics`, { noThrottle: true, timeoutMs: 4000 });
  const m = /^process_resident_memory_bytes\s+([0-9.e+]+)/m.exec(r.text);
  return m ? Math.round(Number(m[1]) / 1024 / 1024) : null;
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
  const r = await patient(() => stack.admin.post(`/api/v1/exams/${examId}/allocation/centres/generate`, { centres: o.centres, districts: o.districts, targetCandidates: o.target, seed: o.seed }));
  void r;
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

export async function waitComplete(p: Person, examId: string, timeoutMs = 60_000): Promise<void> {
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
  }, { timeoutMs: 120_000, everyMs: 500 });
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

export async function releaseCards(controller: Http, examId: string, expected: number, timeoutMs = 120_000): Promise<void> {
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
  }, { timeoutMs: 180_000, everyMs: 400 });
  if (rep.state !== 'DONE') throw new Error(`hub job ${rep.state}: ${JSON.stringify(rep.errors).slice(0, 300)}`);
  return plan;
}

export async function waitScanComplete(stack: Stack, examId: string, sheets: number, timeoutMs = 120_000): Promise<void> {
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
  await until('every sheet scored at the final key', async () => {
    const s = (await staff.results_officer.get(`/api/v1/exams/${examId}/scoring/summary`)).body;
    const v = s.keyVersions.find((k: any) => k.version === keyVersion);
    return v && v.pending === 0 && s.sheets.eligible > 0;
  }, { timeoutMs: 120_000, everyMs: 500 });
  const norm = await patient(() => staff.results_officer.post(`/api/v1/exams/${examId}/scoring/normalisation/runs`, { final: true }, { ok: [409] }));
  if (norm.status === 409) throw new Error(`final normalisation refused: ${JSON.stringify(norm.body).slice(0, 300)}`);
  const normRunId = norm.body.normRunId as string;
  await until('normalisation DONE', async () => {
    const x = (await staff.results_officer.get(`/api/v1/exams/${examId}/scoring/normalisation/runs/${normRunId}`)).body;
    if (x.state === 'FAILED') throw new Error(`normalisation failed: ${x.failReason}`);
    return x.state === 'DONE';
  }, { timeoutMs: 120_000, everyMs: 500 });
  const now = (await stack.clock.get(examId)).now;
  const publishAt = iso(Date.parse(now) + o.leadSec * 1000);
  const st = await patient(() => staff.results_officer.post(`/api/v1/exams/${examId}/results/revisions`, { normRunId, publishAt }, { ok: [409] }));
  if (st.status === 409) throw new Error(`staging refused: ${JSON.stringify(st.body).slice(0, 400)}`);
  await until('revision STAGED', async () => {
    const r = (await staff.results_officer.get(`/api/v1/exams/${examId}/results/revisions/${st.body.revision}`)).body;
    return r.status === 'STAGED' || r.status === 'PUBLISHED';
  }, { timeoutMs: 120_000, everyMs: 500 });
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
    await until('result is live', async () => ((await stack.anon.get(`/api/v1/exams/${examId}/results/status`)).body as { state: string }).state === 'LIVE', { timeoutMs: 30_000, everyMs: 300 });
  });
  return world;
}

/** A seeded RNG for one purpose inside a scenario, independent of how many numbers other purposes drew. */
export const fork = (ctx: ScenarioCtx, purpose: string): Rng => new Rng(`${ctx.seed}:${purpose}`);

export type { Role };
