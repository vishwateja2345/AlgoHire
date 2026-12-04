import { MOCK } from './mockflag';

export const TOKEN_KEY = 'ph.token';
export const EXAM_KEY = 'ph.exam';

export interface Session {
  token: string;
  sub: string;
  role: string;
  name?: string;
  deptId?: string;
  hubId?: string;
  centreId?: string;
  exp: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public traceId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string): void => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = (): void => localStorage.removeItem(TOKEN_KEY);

function b64urlToText(s: string): string {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export function decodeSession(token: string | null): Session | null {
  if (!token) return null;
  try {
    const p = JSON.parse(b64urlToText(token.split('.')[1]!));
    if (p.exp * 1000 < Date.now()) return null;
    return { token, sub: p.sub, role: p.role, name: p.name, deptId: p.deptId, hubId: p.hubId, centreId: p.centreId, exp: p.exp };
  } catch {
    return null;
  }
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  /** raw bytes (photo upload) */
  raw?: Blob | ArrayBuffer;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** do not attach the bearer token (public endpoints) */
  anonymous?: boolean;
}

export interface ApiResult<T> {
  data: T;
  status: number;
  traceId?: string;
  headers: Headers;
}

/* ------------------------------------------------------------------ server time
   Countdowns must agree with the server, not with a phone that is two minutes slow. Every response
   carries a `Date` header; we keep the offset (and ignore sub-1.5 s jitter, the header has 1 s resolution). */
let serverOffsetMs = 0;
let offsetKnown = false;
export const serverNow = (): number => Date.now() + serverOffsetMs;
export const setServerOffset = (ms: number): void => {
  serverOffsetMs = ms;
  offsetKnown = true;
};
function noteServerDate(h: string | null): void {
  if (!h) return;
  const t = Date.parse(h);
  if (Number.isNaN(t)) return;
  const next = t + 500 - Date.now();
  if (!offsetKnown || Math.abs(next - serverOffsetMs) > 1500) setServerOffset(next);
}

/** Fires when the server says our token is no good, so the session provider can sign out. */
export const UNAUTHORISED_EVENT = 'ph:unauthorised';

function buildHeaders(o: ApiOptions): { headers: Record<string, string>; body?: BodyInit } {
  const headers: Record<string, string> = { accept: 'application/json', ...(o.headers ?? {}) };
  const token = getToken();
  if (token && !o.anonymous) headers.authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (o.raw) {
    body = o.raw as BodyInit;
  } else if (o.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.body);
  }
  return { headers, body };
}

async function toApiError(res: Response, traceHeader: string | undefined): Promise<ApiError> {
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  const e = data?.error ?? {};
  return new ApiError(res.status, e.code ?? `HTTP_${res.status}`, e.message ?? (res.statusText || 'Request failed'), e.details ?? data, traceHeader ?? data?.traceId);
}

function networkError(e: unknown): never {
  if ((e as { name?: string })?.name === 'AbortError') throw e;
  throw new ApiError(0, 'NETWORK', 'Could not reach the server. Check the connection and try again.');
}

/** Thin fetch wrapper: bearer token, JSON in/out, structured errors (code, details, trace id). */
export async function apiFull<T = any>(path: string, o: ApiOptions = {}): Promise<ApiResult<T>> {
  if (MOCK) {
    const { mockFull } = await import('./mock');
    return mockFull<T>(path, o);
  }
  const { headers, body } = buildHeaders(o);
  let res: Response;
  try {
    res = await fetch(path, { method: o.method ?? (body ? 'POST' : 'GET'), headers, body, signal: o.signal });
  } catch (e) {
    return networkError(e);
  }
  noteServerDate(res.headers.get('date'));
  const traceId = res.headers.get('x-trace-id') ?? undefined;
  if (!res.ok) {
    if (res.status === 401 && getToken() && !o.anonymous) window.dispatchEvent(new Event(UNAUTHORISED_EVENT));
    throw await toApiError(res, traceId);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { data: data as T, status: res.status, traceId, headers: res.headers };
}

export async function api<T = any>(path: string, o: ApiOptions = {}): Promise<T> {
  return (await apiFull<T>(path, o)).data;
}

export interface BlobResult {
  blob: Blob;
  type: string;
  filename?: string;
  /** response headers (real mode): the admit-card PDF carries its QR token in `ETag` */
  headers?: Headers;
}

/** Authenticated download (admit card PDF, answer sheet image): fetch with the bearer token, keep the bytes. */
export async function apiBlob(path: string, o: ApiOptions = {}): Promise<BlobResult> {
  if (MOCK) {
    const { mockBlob } = await import('./mock');
    return mockBlob(path, o);
  }
  const { headers } = buildHeaders({ ...o, headers: { ...(o.headers ?? {}), accept: '*/*' } });
  let res: Response;
  try {
    res = await fetch(path, { method: o.method ?? 'GET', headers, signal: o.signal });
  } catch (e) {
    return networkError(e);
  }
  noteServerDate(res.headers.get('date'));
  if (!res.ok) {
    if (res.status === 401 && getToken() && !o.anonymous) window.dispatchEvent(new Event(UNAUTHORISED_EVENT));
    throw await toApiError(res, res.headers.get('x-trace-id') ?? undefined);
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const filename = /filename="?([^";]+)"?/i.exec(cd)?.[1];
  const blob = await res.blob();
  return { blob, type: blob.type || res.headers.get('content-type') || 'application/octet-stream', filename, headers: res.headers };
}

/** A fresh idempotency key; `crypto.randomUUID` only exists in secure contexts, so keep a fallback. */
export function newKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const fmtInr = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0 })}`;
export const fmtMarks = (x100: number): string => (x100 / 100).toFixed(2);
export const fmtTime = (iso?: string | null): string => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'medium' }) : '—');
