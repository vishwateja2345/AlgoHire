import { createHmac, timingSafeEqual } from 'node:crypto';

/** Public identity proof is roll number + date of birth (YYYY-MM-DD). Only an HMAC of it is stored. */
export const DOB_RE = /^\d{4}-\d{2}-\d{2}$/;
export const ROLL_RE = /^[A-Z0-9-]{3,24}$/;

export function normaliseRoll(raw: string): string {
  return raw.trim().toUpperCase();
}

/** true only for real calendar dates (rejects 2000-02-31 and 2001-13-01). */
export function isCalendarDate(dob: string): boolean {
  if (!DOB_RE.test(dob)) return false;
  const [y, m, d] = dob.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** dob_hash = HMAC-SHA256(qrSecret, rollNo + ':' + dob), hex. The DOB itself is never stored. */
export function dobHash(secret: string, rollNo: string, dob: string): string {
  return createHmac('sha256', secret).update(`${rollNo}:${dob}`).digest('hex');
}

/** Hex digests are compared in constant time; a malformed stored/candidate hash simply fails. */
export function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Identity check that costs the same whether or not the roll number exists: a missing candidate is
 * compared against a decoy hash, so "unknown roll" and "wrong DOB" are indistinguishable by timing.
 */
export function checkDob(secret: string, rollNo: string, dob: string, storedHash: string | null): boolean {
  const candidate = dobHash(secret, rollNo, dob);
  const target = storedHash ?? dobHash(secret, '-decoy-', 'decoy');
  const ok = hashesEqual(candidate, target);
  return storedHash !== null && ok;
}

/** "Venkata Teja" -> "V*** T***": enough for the helpdesk to confirm the person, not enough to identify them. */
export function maskName(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `${Array.from(w)[0]}***`)
    .join(' ');
}
