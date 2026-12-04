import { SIMULATORS } from '@ph/contracts';
import type { SimulatorName } from '@ph/contracts';
import { sleep } from '@ph/kernel';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: any,
    public readonly method: string,
    public readonly path: string,
  ) {
    super(`${method} ${path} -> ${status} ${typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body)?.slice(0, 300)}`);
  }
  get code(): string | undefined {
    return this.body?.error?.code;
  }
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export interface ReqOpts {
  body?: unknown;
  raw?: Buffer | Uint8Array;
  headers?: Record<string, string>;
  /** statuses that are not errors (besides 2xx) */
  ok?: number[];
  timeoutMs?: number;
  query?: Record<string, string | number | boolean | undefined>;
}

/** A client bound to one identity (bearer token). Everything goes through the public gateway. */
export class Http {
  constructor(
    readonly base: string,
    readonly token?: string,
    readonly label = 'anon',
  ) {}

  as(token: string, label = 'user'): Http {
    return new Http(this.base, token, label);
  }

  async req<T = any>(method: string, path: string, o: ReqOpts = {}): Promise<Res<T>> {
    const q = o.query ? '?' + new URLSearchParams(Object.entries(o.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : '';
    const headers: Record<string, string> = { accept: 'application/json', ...(o.headers ?? {}) };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let body: string | Uint8Array | undefined;
    if (o.raw) body = o.raw;
    else if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    const res = await fetch(this.base + path + q, { method, headers, body, signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* keep text */
    }
    if (!res.ok && !(o.ok ?? []).includes(res.status)) throw new HttpError(res.status, parsed, method, path);
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  get = <T = any>(path: string, o?: ReqOpts) => this.req<T>('GET', path, o);
  post = <T = any>(path: string, body?: unknown, o: ReqOpts = {}) => this.req<T>('POST', path, { ...o, body });
  put = <T = any>(path: string, body?: unknown, o: ReqOpts = {}) => this.req<T>('PUT', path, { ...o, body });
  del = <T = any>(path: string, o?: ReqOpts) => this.req<T>('DELETE', path, o);
}

export const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? 'dev-only-service-token';

/** Everything a scenario can reach: the public API, plus the operator controls (clock, chaos, simulators). */
export class Stack {
  readonly anon: Http;
  admin!: Http;
  constructor(readonly base: string) {
    this.anon = new Http(base);
  }

  async connect(email = 'admin@ssrb.demo', password = 'demo-admin-2026'): Promise<void> {
    const r = await this.anon.post<{ token: string }>('/api/v1/auth/login', { email, password });
    this.admin = this.anon.as(r.body.token, 'admin');
  }

  async login(email: string, password: string, label?: string): Promise<Http> {
    const r = await this.anon.post<{ token: string }>('/api/v1/auth/login', { email, password });
    return this.anon.as(r.body.token, label ?? email);
  }

  /** Tokens for staff/service roles, minted by the admin (demo mode). */
  async mint(claims: { role: string; sub?: string; hubId?: string; centreId?: string; deptId?: string; name?: string }): Promise<Http> {
    const r = await this.admin.post<{ token: string }>('/api/v1/auth/mint', claims);
    return this.anon.as(r.body.token, `${claims.role}:${claims.hubId ?? claims.centreId ?? claims.deptId ?? claims.sub ?? ''}`);
  }

  /** Candidate tokens (sub = candidate id) for seeded candidates, in bulk. */
  async candidateTokens(candidateIds: string[]): Promise<Map<string, Http>> {
    const out = new Map<string, Http>();
    for (let i = 0; i < candidateIds.length; i += 2000) {
      const slice = candidateIds.slice(i, i + 2000);
      const r = await this.admin.post<{ tokens: Record<string, string> }>('/api/v1/auth/mint', { candidateIds: slice });
      for (const [id, t] of Object.entries(r.body.tokens)) out.set(id, this.anon.as(t, `cand:${id.slice(0, 8)}`));
    }
    return out;
  }

  /* ---- operator controls */
  clock = {
    get: async (examId: string) => (await this.admin.get('/api/v1/ops/clock', { query: { examId } })).body as { offsetMs: number; now: string },
    advance: async (examId: string, seconds: number) => (await this.admin.post('/api/v1/ops/clock', { examId, advanceSeconds: seconds })).body,
    setTo: async (examId: string, iso: string) => (await this.admin.post('/api/v1/ops/clock', { examId, setTo: iso })).body,
    reset: async (examId: string) => (await this.admin.post('/api/v1/ops/clock', { examId, reset: true })).body,
  };

  chaos = {
    call: async (target: string, action: string, body: unknown = {}) => (await this.admin.post(`/api/v1/ops/chaos/${target}/${action}`, body)).body,
    crashAfter: (target: string, messages: number, where: 'before-handler' | 'after-handler' = 'after-handler') => this.chaos.call(target, 'crash-after', { messages, where }),
    pause: (target: string) => this.chaos.call(target, 'pause'),
    resume: (target: string) => this.chaos.call(target, 'resume'),
  };

  sim(name: SimulatorName) {
    if (!(SIMULATORS as readonly string[]).includes(name)) throw new Error(`unknown simulator ${name}`);
    const root = `/api/v1/ops/sim/${name}`;
    return {
      control: async () => (await this.admin.get(`${root}/_control`)).body,
      configure: async (patch: Record<string, unknown>) => (await this.admin.put(`${root}/_control`, patch)).body,
      stats: async () => (await this.admin.get(`${root}/_stats`)).body,
      reset: async () => (await this.admin.post(`${root}/_reset`, {})).body,
      get: async (path: string, query?: Record<string, string | number | undefined>) => (await this.admin.get(`${root}${path}`, { query })).body,
      post: async (path: string, body?: unknown) => (await this.admin.post(`${root}${path}`, body ?? {})).body,
    };
  }

  invariants = async (examId: string) => (await this.admin.get('/api/v1/ops/invariants', { query: { examId } })).body as {
    ok: boolean;
    checked: number;
    failed: Array<{ service: string; id: string; name: string; detail?: unknown }>;
    unreachable: string[];
    services: Array<{ service: string; status: string; checks: Array<{ id: string; name: string; ok: boolean; detail?: unknown }> }>;
  };

  queues = async () => (await this.admin.get('/api/v1/ops/queues')).body as { queues: Array<{ name: string; kind: string; ready: number; unacked: number; consumers: number }>; totals: { backlog: number; retrying: number; deadLettered: number } };
}

export async function until<T>(label: string, fn: () => Promise<T | undefined | false | null>, opts: { timeoutMs?: number; everyMs?: number } = {}): Promise<T> {
  const timeout = opts.timeoutMs ?? 120_000;
  const every = opts.everyMs ?? 500;
  const t0 = Date.now();
  let lastErr: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      lastErr = e;
    }
    if (Date.now() - t0 > timeout) throw new Error(`timed out after ${Math.round(timeout / 1000)}s waiting for: ${label}${lastErr ? ` (last error: ${(lastErr as Error).message})` : ''}`);
    await sleep(every);
  }
}
