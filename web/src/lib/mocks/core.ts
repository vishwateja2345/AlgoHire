/* Mock API core: a tiny router, a believable network (latency, failures, trace ids) and the scenario switches.
   Real mode never loads this. Handlers live in sibling files and register themselves with `reg`. */
import { ApiError, decodeSession, getToken } from '../api';
import type { ApiOptions, Session } from '../api';

/* ------------------------------------------------------------------ deterministic randomness */
function xmur3(str: string): () => number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  };
}
export function rng(seed: string | number): () => number {
  let a = xmur3(String(seed))();
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pickFrom = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
export const between = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
export function hex(r: () => number, n: number): string {
  let s = '';
  while (s.length < n) s += Math.floor(r() * 16).toString(16);
  return s;
}
export const uuidFrom = (seed: string): string => {
  const r = rng(seed);
  const h = hex(r, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}`;
};

/* ------------------------------------------------------------------ scenario switches */
export type Stage = 'new' | 'draft' | 'submitted' | 'pending' | 'paid' | 'seated' | 'queued' | 'generating' | 'ready' | 'replaced';
export const STAGES: Stage[] = ['new', 'draft', 'submitted', 'pending', 'paid', 'seated', 'queued', 'generating', 'ready', 'replaced'];

export interface Scenario {
  journey: Stage;
  results: 'not' | 'announced' | 'live' | 'corrected';
  /** answer key: not yet published, provisional (objections open) or final (objections decided) */
  keys: 'none' | 'provisional' | 'final';
  /** services that answer 502, e.g. ['payments','lookup'] */
  down: string[];
  /** multiplier for artificial latency */
  slow: number;
  /** the bank is slow to answer: paying returns 202 "pending verification" */
  slowBank: boolean;
  /** exam-wide data is empty (no applications, no centres...) */
  empty: boolean;
  /** make one service-owned invariant fail so the control room shows what a violation looks like */
  violation: boolean;
}
const KEY = 'ph.mock.scn';
const DEFAULTS: Scenario = { journey: 'ready', results: 'announced', keys: 'provisional', down: [], slow: 1, slowBank: false, empty: false, violation: false };

function load(): Scenario {
  let s: Scenario = { ...DEFAULTS };
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) s = { ...s, ...JSON.parse(raw) };
    const q = new URLSearchParams(location.search);
    const j = q.get('journey');
    if (j && (STAGES as string[]).includes(j)) s.journey = j as Stage;
    const r = q.get('results');
    if (r && ['not', 'announced', 'live', 'corrected'].includes(r)) s.results = r as Scenario['results'];
    const k = q.get('keys');
    if (k && ['none', 'provisional', 'final'].includes(k)) s.keys = k as Scenario['keys'];
    if (q.has('down')) s.down = (q.get('down') ?? '').split(',').filter(Boolean);
    if (q.has('slow')) s.slow = Math.max(0, Number(q.get('slow')) || 1);
    if (q.has('slowbank')) s.slowBank = q.get('slowbank') !== '0';
    if (q.has('empty')) s.empty = q.get('empty') !== '0';
    if (q.has('violation')) s.violation = q.get('violation') !== '0';
    sessionStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
  return s;
}
export const scn: Scenario = load();
const listeners = new Set<() => void>();
export function setScenario(p: Partial<Scenario>): void {
  Object.assign(scn, p);
  try {
    sessionStorage.setItem(KEY, JSON.stringify(scn));
  } catch {
    /* ignore */
  }
  listeners.forEach((f) => f());
}
export function onScenario(f: () => void): () => void {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}

/* ------------------------------------------------------------------ mock clock (per session; every exam shares it) */
export const clockState = { offsetMs: 0 };
export const mockNow = (): number => Date.now() + clockState.offsetMs;
export const iso = (ms: number = mockNow()): string => new Date(ms).toISOString();
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** an IST wall-clock time as an instant */
export const ist = (date: string, hhmm = '00:00'): number => Date.parse(`${date}T${hhmm}:00+05:30`);

/* ------------------------------------------------------------------ routing */
export interface Ctx {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  raw?: Blob | ArrayBuffer;
  session: Session | null;
  headers: Record<string, string>;
  traceId: string;
  examId: string;
}
export class Reply {
  constructor(
    public status: number,
    public data: unknown,
    public blob?: Blob,
    public filename?: string,
  ) {}
}
export const created = (d: unknown) => new Reply(201, d);
export const accepted = (d: unknown) => new Reply(202, d);
export const blobReply = (b: Blob, filename?: string) => new Reply(200, null, b, filename);
export type Handler = (c: Ctx) => unknown | Promise<unknown>;
type Roles = readonly string[] | 'public' | 'any';
interface Route {
  method: string;
  re: RegExp;
  names: string[];
  roles: Roles;
  handler: Handler;
  delay?: number;
}
const routes: Route[] = [];

export function reg(method: string, pattern: string, roles: Roles, handler: Handler, opts: { delay?: number } = {}): void {
  const names: string[] = [];
  const src = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        names.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  routes.push({ method: method.toUpperCase(), re: new RegExp(`^${src}$`), names, roles, handler, delay: opts.delay });
}

export const PUBLIC = 'public' as const;
export const ANY = 'any' as const;
export const OPS = ['admin', 'controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert', 'helpdesk'] as const;

/** Same prefix table as the gateway, so `down=payments` fails exactly the paths that service owns. */
const SERVICE_OF: Array<[RegExp, string]> = [
  [/^\/api\/v1\/auth(\/|$)/, 'identity'],
  [/^\/api\/v1\/exams\/[^/]+\/results\/(lookup|me|status|notifications|stats)(\/|$)/, 'lookup'],
  [/^\/api\/v1\/exams\/[^/]+\/cards\/(me\/status|status|lookup)(\/|$)/, 'lookup'],
  [/^\/api\/v1\/exams\/[^/]+\/timeline(\/|$)/, 'lookup'],
  [/^\/api\/v1\/exams\/[^/]+\/checkin(\/|$)/, 'lookup'],
  [/^\/api\/v1\/exams\/[^/]+\/readmodel(\/|$)/, 'lookup'],
  [/^\/api\/v1\/verify(\/|$)/, 'lookup'],
  [/^\/api\/v1\/exams\/[^/]+\/applications(\/|$)/, 'applications'],
  [/^\/api\/v1\/exams\/[^/]+\/payments(\/|$)/, 'payments'],
  [/^\/api\/v1\/exams\/[^/]+\/allocation(\/|$)/, 'allocation'],
  [/^\/api\/v1\/exams\/[^/]+\/cards(\/|$)/, 'admitcards'],
  [/^\/api\/v1\/(hubs|uploads)(\/|$)/, 'scanning'],
  [/^\/api\/v1\/exams\/[^/]+\/(scanning|review|attendance|sheets)(\/|$)/, 'scanning'],
  [/^\/api\/v1\/exams\/[^/]+\/(keys|objections)(\/|$)/, 'keys'],
  [/^\/api\/v1\/exams\/[^/]+\/scoring(\/|$)/, 'scoring'],
  [/^\/api\/v1\/exams\/[^/]+\/results(\/|$)/, 'results'],
  [/^\/api\/v1\/exams\/[^/]+\/notifications(\/|$)/, 'notifications'],
  [/^\/api\/v1\/exams\/[^/]+\/departments(\/|$)/, 'departments'],
  [/^\/api\/v1\/departments(\/|$)/, 'departments'],
  [/^\/api\/v1\/history(\/|$)/, 'ledger'],
  [/^\/api\/v1\/exams(\/|$)/, 'applications'],
];
export const serviceOf = (path: string): string | undefined => SERVICE_OF.find(([re]) => re.test(path))?.[1];

export const newTraceId = (): string => `mock-${hex(Math.random, 12)}`;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function err(status: number, code: string, message: string, details?: unknown, tid: string = newTraceId()): ApiError {
  return new ApiError(status, code, message, details, tid);
}
export const notFound = (what = 'not found') => err(404, 'NOT_FOUND', what);
export const conflict = (code: string, message: string, details?: unknown) => err(409, code, message, details);
export const bad = (message: string, details?: unknown) => err(400, 'VALIDATION', message, details);

export interface Outcome {
  data: unknown;
  status: number;
  traceId: string;
  blob?: Blob;
  filename?: string;
}

export async function dispatch(path: string, o: ApiOptions): Promise<Outcome> {
  const url = new URL(path, location.origin);
  const method = (o.method ?? (o.body !== undefined || o.raw ? 'POST' : 'GET')).toUpperCase();
  const tid = newTraceId();
  const session = o.anonymous ? null : decodeSession(getToken());
  const route = routes.find((r) => r.method === method && r.re.test(url.pathname));
  const base = 90 + Math.random() * 260;
  const wait = (route?.delay ?? base) * scn.slow;
  if (wait > 0) await sleep(wait);
  if (o.signal?.aborted) throw new DOMException('aborted', 'AbortError');

  if (!route) throw err(404, 'NOT_FOUND', `no route ${method} ${url.pathname}`, undefined, tid);

  const svc = serviceOf(url.pathname);
  if (svc && scn.down.includes(svc)) throw err(502, 'UPSTREAM_UNAVAILABLE', `${svc} is not reachable`, `mock: scenario "down=${svc}"`, tid);

  if (route.roles !== 'public') {
    if (!session) throw err(401, 'UNAUTHORIZED', 'authentication required', undefined, tid);
    if (route.roles !== 'any' && session.role !== 'admin' && !route.roles.includes(session.role)) throw err(403, 'FORBIDDEN', 'your role may not do this', undefined, tid);
  }

  const m = route.re.exec(url.pathname)!;
  const params: Record<string, string> = {};
  route.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1]!)));
  const c: Ctx = {
    method,
    path: url.pathname,
    params,
    query: url.searchParams,
    body: o.body ?? {},
    raw: o.raw,
    session,
    headers: o.headers ?? {},
    traceId: tid,
    examId: params.examId ?? url.searchParams.get('examId') ?? '',
  };
  try {
    const out = await route.handler(c);
    if (out instanceof Reply) return { data: out.data, status: out.status, traceId: tid, blob: out.blob, filename: out.filename };
    return { data: out ?? null, status: 200, traceId: tid };
  } catch (e) {
    if (e instanceof ApiError) {
      if (!e.traceId) e.traceId = tid;
      throw e;
    }
    throw err(500, 'INTERNAL', e instanceof Error ? e.message : 'internal error', undefined, tid);
  }
}

/** Unsigned JWT-shaped token the real decoder can read (the mock never validates signatures). */
export function mintToken(p: { sub: string; role: string; name?: string; deptId?: string; hubId?: string; centreId?: string }): string {
  const enc = (o: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ ...p, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 12 * 3600 })}.mock`;
}
