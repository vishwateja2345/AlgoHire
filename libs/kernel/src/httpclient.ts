import { HEADERS } from '@ph/contracts';
import { serviceUrl } from '@ph/contracts';
import type { ServiceName, SimulatorName } from '@ph/contracts';
import { currentTraceId } from './context';
import { TransientError } from './errors';
import { sleep } from './ids';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message?: string,
  ) {
    super(message ?? `HTTP ${status}`);
    this.name = 'HttpError';
  }
}

export interface CallOpts {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** bearer token for user-level calls */
  token?: string;
  /** use the internal service token */
  serviceToken?: string;
  /** retries on network errors / 5xx (only enable for idempotent calls) */
  retries?: number;
  /** statuses that are not errors */
  ok?: number[];
}

interface Breaker {
  failures: number;
  openUntil: number;
}
const breakers = new Map<string, Breaker>();

/** JSON over HTTP with timeout, trace propagation, bounded retries and a per-host circuit breaker. */
export async function callJson<T = any>(baseUrl: string, path: string, o: CallOpts = {}): Promise<{ status: number; body: T; headers: Headers }> {
  const host = new URL(baseUrl).host;
  const br = breakers.get(host) ?? { failures: 0, openUntil: 0 };
  breakers.set(host, br);
  if (br.openUntil > Date.now()) throw new TransientError(`circuit open for ${host}`);

  const headers: Record<string, string> = { accept: 'application/json', ...(o.headers ?? {}) };
  const tid = currentTraceId();
  if (tid) headers[HEADERS.traceId] = tid;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.serviceToken) headers[HEADERS.serviceToken] = o.serviceToken;
  let payload: string | undefined;
  if (o.body !== undefined) {
    payload = JSON.stringify(o.body);
    headers['content-type'] = 'application/json';
  }

  const retries = o.retries ?? 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(baseUrl + path, { method: o.method ?? (payload ? 'POST' : 'GET'), headers, body: payload, signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        /* non-JSON body */
      }
      if (res.status >= 500) {
        br.failures++;
        if (br.failures >= 8) br.openUntil = Date.now() + 3_000;
        lastErr = new HttpError(res.status, body);
        if (attempt < retries) {
          await sleep(100 * 2 ** attempt);
          continue;
        }
        throw lastErr;
      }
      br.failures = 0;
      if (!res.ok && !(o.ok ?? []).includes(res.status)) throw new HttpError(res.status, body, `HTTP ${res.status} ${baseUrl}${path}`);
      return { status: res.status, body: body as T, headers: res.headers };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      br.failures++;
      if (br.failures >= 8) br.openUntil = Date.now() + 3_000;
      lastErr = e;
      if (attempt < retries) {
        await sleep(100 * 2 ** attempt);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

/** Call another service's internal API (service token). Used only for read-only verification queries. */
export function serviceCall<T = any>(service: ServiceName | SimulatorName, path: string, serviceToken: string, o: CallOpts = {}) {
  return callJson<T>(serviceUrl(service), path, { ...o, serviceToken });
}
