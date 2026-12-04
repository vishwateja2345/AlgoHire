import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { ScryptOptions } from 'node:crypto';

/**
 * Password storage: scrypt (N=2^14, r=8, p=1), a random 16-byte salt per password, constant-time compare.
 * The cost parameters travel inside the stored string (`scrypt$N$r$p$salt$hash`) so a later cost increase
 * does not invalidate existing accounts.
 */
const N = 1 << 14;
const R = 8;
const P = 1;
const KEY_LEN = 32;
const MAX_N = 1 << 17; // never let a corrupted row ask for an absurd amount of memory
const MAXMEM = 128 * 1024 * 1024;

const scryptAsync = (password: string, salt: Buffer, keyLen: number, opts: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password, salt, keyLen, opts, (err, key) => (err ? reject(err) : resolve(key))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEY_LEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || n < 2 || n > MAX_N || (n & (n - 1)) !== 0 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) return false;
  const salt = Buffer.from(parts[4]!, 'base64');
  const expected = Buffer.from(parts[5]!, 'base64');
  if (salt.length < 8 || expected.length < 16) return false;
  const actual = await scryptAsync(password, salt, expected.length, { N: n, r, p, maxmem: MAXMEM });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class GateFullError extends Error {
  constructor() {
    super('password hashing queue is full');
    this.name = 'GateFullError';
  }
}

/**
 * Bounded concurrency for the CPU-heavy hash. scrypt runs on the libuv thread pool, which also serves DNS and
 * file system calls; an unbounded login storm would starve those and stall unrelated requests. At most `limit`
 * hashes run at once, `maxQueue` more wait, everything beyond that is shed immediately (the HTTP layer answers 503).
 */
export class Gate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly limit: number,
    private readonly maxQueue: number,
  ) {}

  stats(): { active: number; queued: number } {
    return { active: this.active, queued: this.waiters.length };
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiters.length >= this.maxQueue) throw new GateFullError();
      // the releasing task hands its slot over, so `active` stays accurate without a window for barging
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}

const envInt = (name: string, def: number): number => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : def;
};

export const hashGate = new Gate(envInt('AUTH_HASH_CONCURRENCY', 3), envInt('AUTH_HASH_QUEUE', 256));

export const hashPasswordGated = (password: string): Promise<string> => hashGate.run(() => hashPassword(password));
export const verifyPasswordGated = (password: string, stored: string): Promise<boolean> => hashGate.run(() => verifyPassword(password, stored));

let dummy: Promise<string> | null = null;
/** A real hash nobody knows the password of: unknown e-mails cost the same CPU as wrong passwords (no timing oracle). */
export const dummyHash = (): Promise<string> => (dummy ??= hashPassword(randomBytes(24).toString('hex')));
