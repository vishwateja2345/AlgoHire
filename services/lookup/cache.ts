import type { Redis } from '@ph/kernel';

/** Bounded in-process cache: least recently used entry is evicted first, every entry also expires. */
export class LruTtl<V> {
  private m = new Map<string, { v: V; exp: number }>();
  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string, now = Date.now()): V | undefined {
    const e = this.m.get(key);
    if (!e) return undefined;
    if (e.exp <= now) {
      this.m.delete(key);
      return undefined;
    }
    this.m.delete(key);
    this.m.set(key, e);
    return e.v;
  }

  set(key: string, v: V, ttlMs = this.ttlMs, now = Date.now()): void {
    this.m.delete(key);
    this.m.set(key, { v, exp: now + ttlMs });
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }

  delete(key: string): void {
    this.m.delete(key);
  }

  clear(): void {
    this.m.clear();
  }

  get size(): number {
    return this.m.size;
  }
}

/** Concurrent callers asking for the same key share one load (a cold key under 3,000 rps is one query, not 3,000). */
export class SingleFlight {
  private m = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.m.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().finally(() => this.m.delete(key));
    this.m.set(key, p);
    return p;
  }
}

/**
 * Redis is an accelerator, never a dependency: every call is bounded by a timeout and a failure opens a short
 * breaker, during which callers skip Redis and fall through to Postgres (still correct, just slower).
 */
export class RedisGuard {
  private downUntil = 0;
  constructor(
    private readonly redis: Redis | null,
    private readonly timeoutMs = 250,
    private readonly breakMs = 3_000,
  ) {}

  get available(): boolean {
    return this.redis !== null && Date.now() >= this.downUntil;
  }

  /** undefined = Redis unavailable (or failed); callers treat that as a cache miss. */
  async run<T>(fn: (r: Redis) => Promise<T>): Promise<T | undefined> {
    if (!this.redis || Date.now() < this.downUntil) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn(this.redis),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('redis timeout')), this.timeoutMs);
        }),
      ]);
    } catch {
      this.downUntil = Date.now() + this.breakMs;
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** Fixed-window counter used only when Redis is unavailable, so rate limiting degrades instead of disappearing. */
export class LocalWindow {
  private m = new Map<string, { n: number; end: number }>();
  hit(key: string, windowSec: number, now = Date.now()): number {
    const e = this.m.get(key);
    if (e && e.end > now) return ++e.n;
    if (this.m.size > 200_000) this.m.clear();
    this.m.set(key, { n: 1, end: now + windowSec * 1000 });
    return 1;
  }
}

/**
 * Redis cache entry that only moves forward: a reader that fetched an old row cannot overwrite the entry an
 * invalidation just wrote (the classic "stale write after delete" race), because both carry the row's `rev`.
 */
export const PUT_IF_NEWER = `
local cur = redis.call('HGET', KEYS[1], 'rev')
if cur and tonumber(cur) >= tonumber(ARGV[1]) then return 0 end
redis.call('HSET', KEYS[1], 'rev', ARGV[1], 'body', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`;

const HIT_ONCE = `local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n`;

/**
 * The kernel's hitWindow (fixed window, same key scheme `win:<key>:<bucket>`) in ONE round trip instead of INCR then EXPIRE.
 * Used on the per-request path, where the extra round trip of every first hit of a client would be paid by millions of visitors.
 */
export async function hitWindowOnce(redis: Redis, key: string, windowSec: number): Promise<number> {
  const bucketKey = `win:${key}:${Math.floor(Date.now() / (windowSec * 1000))}`;
  return (await redis.eval(HIT_ONCE, 1, bucketKey, windowSec + 1)) as number;
}
