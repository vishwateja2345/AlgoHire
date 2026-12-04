/* What the signature verifier computes, in the browser: SHA-256 and HMAC-SHA256 through WebCrypto, with the same functions in plain
   JavaScript for pages served over plain http (WebCrypto exists only on https and localhost). The secret never leaves this module. */

const enc = new TextEncoder();

export const toHex = (b: ArrayBuffer | Uint8Array): string =>
  [...(b instanceof Uint8Array ? b : new Uint8Array(b))].map((x) => x.toString(16).padStart(2, '0')).join('');

export const hasWebCrypto = (): boolean => typeof globalThis.crypto !== 'undefined' && !!globalThis.crypto.subtle;

/* ------------------------------------------------------------------ SHA-256 in plain JS (fallback) */
const primes = (n: number): number[] => {
  const out: number[] = [];
  for (let c = 2; out.length < n; c++) if (out.every((p) => c % p !== 0)) out.push(c);
  return out;
};
const frac32 = (x: number): number => Math.floor((x % 1) * 4294967296);
const K = Uint32Array.from(primes(64).map((p) => frac32(Math.cbrt(p))));
const H0 = Uint32Array.from(primes(8).map((p) => frac32(Math.sqrt(p))));
const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

export function sha256Bytes(data: Uint8Array): Uint8Array {
  const total = ((data.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(data);
  buf[data.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor((data.length * 8) / 4294967296));
  dv.setUint32(total - 4, (data.length * 8) >>> 0);
  const h = Uint32Array.from(H0);
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      w[i] = (w[i - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) >>> 0;
    }
    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, hh].forEach((v, i) => (h[i] = (h[i]! + v) >>> 0));
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  h.forEach((v, i) => odv.setUint32(i * 4, v));
  return out;
}

export function hmacSha256Bytes(key: Uint8Array, message: Uint8Array): Uint8Array {
  const k = new Uint8Array(64);
  k.set(key.length > 64 ? sha256Bytes(key) : key);
  const inner = new Uint8Array(64 + message.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    inner[i] = k[i]! ^ 0x36;
    outer[i] = k[i]! ^ 0x5c;
  }
  inner.set(message, 64);
  outer.set(sha256Bytes(inner), 64);
  return sha256Bytes(outer);
}

/* ------------------------------------------------------------------ what the app calls */
export async function sha256Hex(text: string): Promise<string> {
  const data = enc.encode(text);
  return toHex(hasWebCrypto() ? await crypto.subtle.digest('SHA-256', data) : sha256Bytes(data));
}

/** hex( HMAC-SHA256(secret, message) ), both as UTF-8 text. */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  if (!hasWebCrypto()) return toHex(hmacSha256Bytes(enc.encode(secret), enc.encode(message)));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

/** Compares every character whatever the outcome, as a receiver should (no early exit on the first difference). */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Index of the first character where two strings differ, or -1. */
export const firstDifference = (a: string, b: string): number => {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return -1;
};

/* ------------------------------------------------------------------ the department scheme (services/departments/signing.ts) */
export const SIGNATURE_VERSION = 'v1';
/** how far a timestamp may be from the receiver's clock */
export const MAX_SKEW_SECONDS = 300;

export const signedString = (timestamp: string, rawBody: string): string => `${timestamp}.${rawBody}`;

export type Verdict = 'VALID' | 'BAD_SIGNATURE' | 'STALE_TIMESTAMP' | 'MALFORMED_TIMESTAMP' | 'MISSING';
export interface VerifyReport {
  verdict: Verdict;
  /** `v1=<hex>` computed here; null when the inputs were too incomplete to compute one */
  computed: string | null;
  received: string;
  /** characters where computed and received start to differ, -1 when identical */
  firstDiff: number;
  matches: boolean;
  /** receiver clock minus signed timestamp, in seconds; null when the timestamp is unusable */
  skewSeconds: number | null;
  withinWindow: boolean | null;
}

/** The receiver-side check, in the same order as the platform's own `verifySignature`: headers present, timestamp well-formed, signature in constant time, then the replay window. */
export async function verifyNotification(o: { secret: string; timestamp: string; signature: string; rawBody: string; nowSeconds: number; maxSkewSeconds?: number }): Promise<VerifyReport> {
  const timestamp = o.timestamp.trim();
  const received = o.signature.trim();
  const base: VerifyReport = { verdict: 'MISSING', computed: null, received, firstDiff: -1, matches: false, skewSeconds: null, withinWindow: null };
  if (!timestamp || !received) return base;
  if (!/^\d{1,12}$/.test(timestamp)) return { ...base, verdict: 'MALFORMED_TIMESTAMP' };
  const computed = `${SIGNATURE_VERSION}=${await hmacSha256Hex(o.secret, signedString(timestamp, o.rawBody))}`;
  const matches = constantTimeEqual(received, computed);
  const skewSeconds = o.nowSeconds - Number(timestamp);
  const withinWindow = Math.abs(skewSeconds) <= (o.maxSkewSeconds ?? MAX_SKEW_SECONDS);
  const verdict: Verdict = !matches ? 'BAD_SIGNATURE' : withinWindow ? 'VALID' : 'STALE_TIMESTAMP';
  return { verdict, computed, received, firstDiff: matches ? -1 : firstDifference(received, computed), matches, skewSeconds, withinWindow };
}

interface DigestPost {
  postId: string;
  selected: ReadonlyArray<{ rollNo: string; rank: number; normalisedX100: number }>;
}
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `digest` of a notification: sha256 of JSON [[postId, [[rollNo, rank, normalisedX100], ...]], ...] with posts sorted by postId and candidates by (rank, rollNo). */
export function departmentDigest(posts: readonly DigestPost[]): Promise<string> {
  const canon = [...posts]
    .sort((a, b) => byText(a.postId, b.postId))
    .map((p) => [p.postId, [...p.selected].sort((a, b) => a.rank - b.rank || byText(a.rollNo, b.rollNo)).map((s) => [s.rollNo, s.rank, s.normalisedX100])]);
  return sha256Hex(JSON.stringify(canon));
}

/** The platform signs the keys-sorted JSON of the notification (libs/kernel `stableStringify`). */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}
