import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { sleep } from './ids';

export type { Redis };

export function createRedis(url: string, name?: string): Redis {
  return new Redis(url, {
    connectionName: name,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 150, 2_000),
  });
}

const RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/** Best-effort distributed lock (SET NX PX + owner-checked release). Returns undefined when someone else holds it. */
export async function withLock<T>(redis: Redis, key: string, ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> {
  const token = randomUUID();
  const ok = await redis.set(`lock:${key}`, token, 'PX', ttlMs, 'NX');
  if (ok !== 'OK') return undefined;
  try {
    return await fn();
  } finally {
    await redis.eval(RELEASE_LUA, 1, `lock:${key}`, token).catch(() => undefined);
  }
}

/**
 * Token bucket shared by every replica through Redis. Uses the Redis clock so replicas with
 * different local clocks still agree. This is how the SMS vendor's 100 msg/s is respected
 * no matter how many notification workers run.
 */
const BUCKET_LUA = `
local rate = tonumber(ARGV[1]); local burst = tonumber(ARGV[2]); local req = tonumber(ARGV[3])
local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)
local d = redis.call('HMGET', KEYS[1], 'tok', 'ts')
local tok = tonumber(d[1]); local ts = tonumber(d[2])
if tok == nil then tok = burst; ts = now end
tok = math.min(burst, tok + math.max(0, now - ts) / 1000.0 * rate)
local allowed = 0; local wait = 0
if tok >= req then tok = tok - req; allowed = 1 else wait = math.ceil((req - tok) / rate * 1000) end
redis.call('HSET', KEYS[1], 'tok', tostring(tok), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], 120000)
return {allowed, wait}`;

export class TokenBucket {
  constructor(
    private readonly redis: Redis,
    private readonly key: string,
    private readonly ratePerSec: number,
    private readonly burst: number = ratePerSec,
  ) {}

  async tryAcquire(n = 1): Promise<{ ok: boolean; waitMs: number }> {
    const r = (await this.redis.eval(BUCKET_LUA, 1, `bucket:${this.key}`, this.ratePerSec, this.burst, n)) as [number, number];
    return { ok: r[0] === 1, waitMs: r[1] };
  }

  async acquire(n = 1, maxWaitMs = 60_000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const { ok, waitMs } = await this.tryAcquire(n);
      if (ok) return;
      if (Date.now() + waitMs > deadline) throw new Error(`token bucket ${this.key}: wait exceeds ${maxWaitMs}ms`);
      await sleep(Math.max(5, Math.min(waitMs, 250)));
    }
  }
}

/** Fixed-window counter for edge rate limiting (per IP / per roll number). */
export async function hitWindow(redis: Redis, key: string, windowSec: number): Promise<number> {
  const k = `win:${key}:${Math.floor(Date.now() / (windowSec * 1000))}`;
  const n = await redis.incr(k);
  if (n === 1) await redis.expire(k, windowSec + 1);
  return n;
}
