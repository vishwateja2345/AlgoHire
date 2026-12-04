import { TokenBucket, sleep } from '@ph/kernel';
import type { Redis } from '@ph/kernel';
import type { VendorChannel } from './ladder';

export interface AcquireOpts {
  ratePerSec: number;
  burst: number;
  /** queue priority 0-9: urgent (cards, fallbacks) are served before bulk waiters of this process */
  priority: number;
  /** give up after this long and let the caller requeue the job with a delay instead of holding its prefetch slot */
  maxWaitMs: number;
}
export type AcquireResult = { ok: true } | { ok: false; retryAfterMs: number };

export interface Limiter {
  acquire(lane: VendorChannel, o: AcquireOpts): Promise<AcquireResult>;
  /** the vendor refused (429/503): every replica stops calling this lane for a while (shared circuit breaker). Returns the pause applied (ms). */
  recordRejection(lane: VendorChannel, reason: 'RATE_LIMIT' | 'UNAVAILABLE', retryAfterMs: number): Promise<number>;
  recordSuccess(lane: VendorChannel): Promise<void>;
}

interface Waiter {
  o: AcquireOpts;
  seq: number;
  deadline: number;
  resolve: (r: AcquireResult) => void;
}

const pauseKey = (prefix: string, lane: string) => `${prefix}:pause:${lane.toLowerCase()}`;
const failKey = (prefix: string, lane: string) => `${prefix}:fail:${lane.toLowerCase()}`;

/** Longest a lane stays closed after an outage signal: the worst-case extra delay once the vendor is back. */
export const MAX_PAUSE_MS = 10_000;

/**
 * Opens (or extends) the lane's circuit. ONE failure streak step per pause window, however many concurrent calls fail
 * together: 60 jobs that all hit the same 503 are one outage signal, not 60 (counting each would shoot the back-off to its
 * cap and delay recovery long after the vendor is back).
 *   RATE   (429): pause = Retry-After (clamped 10 ms .. 5 s), never shortens an existing pause, no streak
 *   OUTAGE (503/refused): pause = max(Retry-After, 0.5 s x 2^(streak-1)) capped at MAX_PAUSE_MS; streak resets on the first success
 */
const PAUSE_LUA = `
local pk, fk = KEYS[1], KEYS[2]
local mode, retry, cap = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local ttl = redis.call('PTTL', pk)
if mode == 'RATE' then
  local ms = math.min(math.max(retry, 10), 5000)
  if ttl < ms then redis.call('SET', pk, '1', 'PX', ms); return ms end
  return ttl
end
if ttl > 0 then return ttl end
local n = redis.call('INCR', fk); redis.call('PEXPIRE', fk, 120000)
local ms = math.min(math.max(retry, 500 * 2 ^ math.min(n - 1, 5)), cap)
redis.call('SET', pk, '1', 'PX', ms)
return ms`;

/**
 * Per-lane rate limiter for the vendor APIs. All replicas draw from ONE Redis token bucket per lane (the kernel's
 * TokenBucket, which uses the Redis clock), so 3 workers or 30 together never exceed the vendor cap.
 *
 * Inside a process, waiters line up in a priority queue served by a single poller: 150 prefetched jobs do not become 150
 * Redis pollers (that would be ~30,000 EVAL/s), they become one poll per token interval. Waiters HOLD their slot while
 * the lane is paused or out of tokens (a backlog of 160,000 jobs stays untouched in the queue; only the prefetched few wait
 * here), and are released with a retry hint only when their own deadline passes. No vendor call is ever made without a token.
 */
export class RedisLaneLimiter implements Limiter {
  private lanes = new Map<VendorChannel, Lane>();
  /** `prefix` namespaces the Redis keys (buckets, pauses); production uses the default so every replica shares one bucket per lane */
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'notify',
  ) {}

  private lane(l: VendorChannel): Lane {
    let x = this.lanes.get(l);
    if (!x) this.lanes.set(l, (x = new Lane(this.redis, l, this.prefix)));
    return x;
  }

  acquire(lane: VendorChannel, o: AcquireOpts): Promise<AcquireResult> {
    return this.lane(lane).enqueue(o);
  }

  async recordRejection(lane: VendorChannel, reason: 'RATE_LIMIT' | 'UNAVAILABLE', retryAfterMs: number): Promise<number> {
    let ms = reason === 'RATE_LIMIT' ? Math.min(Math.max(retryAfterMs, 10), 5_000) : Math.min(Math.max(retryAfterMs, 500), MAX_PAUSE_MS);
    try {
      ms = Number(await this.redis.eval(PAUSE_LUA, 2, pauseKey(this.prefix, lane), failKey(this.prefix, lane), reason === 'RATE_LIMIT' ? 'RATE' : 'OUTAGE', retryAfterMs, MAX_PAUSE_MS));
    } catch {
      /* Redis hiccup: still honour the pause in this process */
    }
    const l = this.lane(lane);
    l.pausedUntil = Math.max(l.pausedUntil, Date.now() + ms);
    if (reason === 'UNAVAILABLE') l.failuresSeen = true;
    return ms;
  }

  async recordSuccess(lane: VendorChannel): Promise<void> {
    // cheap: only touch Redis when this process has seen a failure streak
    const l = this.lane(lane);
    if (l.failuresSeen) {
      l.failuresSeen = false;
      await this.redis.del(failKey(this.prefix, lane)).catch(() => undefined);
    }
  }
}

class Lane {
  private waiters: Waiter[] = [];
  private seq = 0;
  private draining = false;
  private buckets = new Map<string, TokenBucket>();
  pausedUntil = 0;
  failuresSeen = false;
  private lastPauseCheck = 0;

  constructor(
    private readonly redis: Redis,
    private readonly name: VendorChannel,
    private readonly prefix: string,
  ) {}

  enqueue(o: AcquireOpts): Promise<AcquireResult> {
    return new Promise((resolve) => {
      const w: Waiter = { o, seq: this.seq++, deadline: Date.now() + o.maxWaitMs, resolve };
      // priority desc, arrival asc
      let i = this.waiters.length;
      while (i > 0 && this.waiters[i - 1]!.o.priority < o.priority) i--;
      this.waiters.splice(i, 0, w);
      if (!this.draining) void this.drain();
    });
  }

  private bucket(o: AcquireOpts): TokenBucket {
    const k = `${o.ratePerSec}/${o.burst}`;
    let b = this.buckets.get(k);
    if (!b) this.buckets.set(k, (b = new TokenBucket(this.redis, `${this.prefix}:${this.name.toLowerCase()}`, o.ratePerSec, o.burst)));
    return b;
  }

  private async pauseRemaining(): Promise<number> {
    const now = Date.now();
    if (this.pausedUntil > now) return this.pausedUntil - now;
    if (now - this.lastPauseCheck < 100) return 0;
    this.lastPauseCheck = now;
    try {
      const ttl = await this.redis.pttl(pauseKey(this.prefix, this.name));
      if (ttl > 0) {
        this.pausedUntil = now + ttl;
        return ttl;
      }
    } catch {
      /* Redis hiccup: the bucket call below fails closed */
    }
    return 0;
  }

  /** Release waiters whose own deadline has passed, telling them when it is worth retrying. */
  private expire(now: number, retryAfterMs: number): void {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i]!;
      if (w.deadline <= now) {
        this.waiters.splice(i, 1);
        w.resolve({ ok: false, retryAfterMs });
      }
    }
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.waiters.length > 0) {
        const pause = await this.pauseRemaining();
        if (pause > 0) {
          // the lane is closed: hold the slot (the backlog stays in the queue), release only waiters that ran out of patience
          this.expire(Date.now(), pause);
          await sleep(Math.min(pause, 100));
          continue;
        }
        const head = this.waiters[0]!;
        let granted: { ok: boolean; waitMs: number };
        try {
          granted = await this.bucket(head.o).tryAcquire(1);
        } catch {
          // fail closed: without Redis we cannot prove we are under the cap, so nobody calls the vendor
          this.expire(Number.MAX_SAFE_INTEGER, 1000);
          break;
        }
        if (granted.ok) {
          this.waiters.shift();
          head.resolve({ ok: true });
          continue;
        }
        this.expire(Date.now(), granted.waitMs);
        await sleep(Math.max(2, Math.min(granted.waitMs, 25)));
      }
    } finally {
      this.draining = false;
      if (this.waiters.length > 0) void this.drain();
    }
  }
}

/** Test double: grants everything (or follows a script) without Redis. */
export class FakeLimiter implements Limiter {
  grant: (lane: VendorChannel) => boolean = () => true;
  rejections: Array<{ lane: VendorChannel; reason: string }> = [];
  async acquire(lane: VendorChannel): Promise<AcquireResult> {
    return this.grant(lane) ? { ok: true } : { ok: false, retryAfterMs: 1000 };
  }
  async recordRejection(lane: VendorChannel, reason: 'RATE_LIMIT' | 'UNAVAILABLE'): Promise<number> {
    this.rejections.push({ lane, reason });
    return 0;
  }
  async recordSuccess(): Promise<void> {}
}
