import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Redis as IORedis } from 'ioredis';
import { createRedis, sleep } from '@ph/kernel';
import type { Redis } from '@ph/kernel';
import { MAX_PAUSE_MS, RedisLaneLimiter } from '../../services/notifications/limiter';

const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
let redis: Redis;
const prefixes: string[] = [];
const fresh = () => {
  const p = `notifytest:${randomUUID().slice(0, 8)}`;
  prefixes.push(p);
  return p;
};

beforeAll(() => {
  redis = createRedis(REDIS);
});
afterAll(async () => {
  for (const p of prefixes) {
    for (const k of [`bucket:${p}:sms`, `bucket:${p}:whatsapp`, `${p}:pause:sms`, `${p}:fail:sms`]) await redis.del(k);
  }
  redis.disconnect();
});

const peakInAnyWindow = (stamps: number[], windowMs = 1000): number => {
  const s = [...stamps].sort((a, b) => a - b);
  let peak = 0;
  for (let i = 0, j = 0; i < s.length; i++) {
    while (s[i]! - s[j]! >= windowMs) j++;
    peak = Math.max(peak, i - j + 1);
  }
  return peak;
};

describe('lane limiter on a real shared Redis bucket', () => {
  it('three replicas (separate limiters, one bucket) never release more than the vendor cap in any 1-second window, and do not starve', async () => {
    const prefix = fresh();
    const replicas = [new RedisLaneLimiter(redis, prefix), new RedisLaneLimiter(redis, prefix), new RedisLaneLimiter(redis, prefix)];
    const rate = 60;
    const burst = 5; // cap = 65 per second
    const stamps: number[] = [];
    const until = Date.now() + 3000;
    await Promise.all(
      Array.from({ length: 30 }, async (_, i) => {
        const lim = replicas[i % 3]!;
        while (Date.now() < until) {
          const r = await lim.acquire('SMS', { ratePerSec: rate, burst, priority: 1, maxWaitMs: 2000 });
          if (r.ok) stamps.push(Date.now());
        }
      }),
    );
    expect(peakInAnyWindow(stamps)).toBeLessThanOrEqual(rate + burst + 4); // + timer/network jitter of the measurement itself
    const spanSec = (Math.max(...stamps) - Math.min(...stamps)) / 1000;
    expect(stamps.length).toBeLessThanOrEqual(burst + rate * spanSec + 4); // the bucket can never have released more than burst + rate x time
    expect(stamps.length).toBeGreaterThan(rate * spanSec * 0.8); // close to the rate: shared, not starved
  }, 20_000);

  it('urgent waiters are served before bulk waiters that queued earlier', async () => {
    const prefix = fresh();
    const lim = new RedisLaneLimiter(redis, prefix);
    const order: string[] = [];
    // a slow lane (10/s, burst 1): everything queues
    const run = (tag: string, priority: number) => lim.acquire('SMS', { ratePerSec: 10, burst: 1, priority, maxWaitMs: 5000 }).then((r) => r.ok && order.push(tag));
    await lim.acquire('SMS', { ratePerSec: 10, burst: 1, priority: 1, maxWaitMs: 1000 }); // drain the single burst token
    const all = [run('bulk-1', 1), run('bulk-2', 1), run('bulk-3', 1), run('bulk-4', 1)];
    await sleep(30);
    all.push(run('urgent-A', 9), run('urgent-B', 9));
    await Promise.all(all);
    expect(order.slice(0, 2).sort()).toEqual(['urgent-A', 'urgent-B']);
    expect(order.slice(2)).toEqual(['bulk-1', 'bulk-2', 'bulk-3', 'bulk-4']); // FIFO within a priority
  }, 20_000);

  it('a waiter that cannot be served in time is released with a retry hint (its job is requeued, not left holding a slot)', async () => {
    const prefix = fresh();
    const lim = new RedisLaneLimiter(redis, prefix);
    await lim.acquire('SMS', { ratePerSec: 1, burst: 1, priority: 1, maxWaitMs: 1000 }); // the only token this second
    const t0 = Date.now();
    const r = await lim.acquire('SMS', { ratePerSec: 1, burst: 1, priority: 1, maxWaitMs: 300 });
    expect(r.ok).toBe(false);
    expect((r as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
    expect(Date.now() - t0).toBeLessThan(900);
  });

  it('an outage signal closes the lane for EVERY replica; waiters hold their slot and resume when it reopens; a burst of failures is one streak step', async () => {
    const prefix = fresh();
    const a = new RedisLaneLimiter(redis, prefix);
    const b = new RedisLaneLimiter(redis, prefix);
    // 40 jobs fail at once with the same 503: ONE outage signal, not forty
    const pauses = await Promise.all(Array.from({ length: 40 }, () => a.recordRejection('SMS', 'UNAVAILABLE', 600)));
    expect(Math.max(...pauses)).toBeLessThanOrEqual(1500); // not exponential-in-concurrency: first streak step is ~0.6 s
    expect(Number(await redis.get(`${prefix}:fail:sms`))).toBeLessThanOrEqual(2);
    const t0 = Date.now();
    const other = await b.acquire('SMS', { ratePerSec: 1000, burst: 100, priority: 1, maxWaitMs: 5000 }); // a DIFFERENT replica honours the pause
    expect(other.ok).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
    expect(Date.now() - t0).toBeLessThan(3000);
    await a.recordSuccess('SMS');
    expect(await redis.get(`${prefix}:fail:sms`)).toBeNull(); // streak cleared by the first success
  }, 20_000);

  it('repeated outage signals back off exponentially up to the cap; a rate-limit pause follows Retry-After and never shortens a longer one', async () => {
    const prefix = fresh();
    const lim = new RedisLaneLimiter(redis, prefix);
    const seen: number[] = [];
    for (let i = 0; i < 7; i++) {
      seen.push(await lim.recordRejection('SMS', 'UNAVAILABLE', 100));
      await redis.del(`${prefix}:pause:sms`); // pretend the pause elapsed; the streak persists
    }
    expect(seen[0]).toBe(500);
    expect(seen[1]).toBe(1000);
    expect(seen[2]).toBe(2000);
    expect(seen[3]).toBe(4000);
    expect(seen[4]).toBe(8000);
    expect(Math.max(...seen)).toBeLessThanOrEqual(MAX_PAUSE_MS);
    expect(seen[6]).toBe(MAX_PAUSE_MS);

    const p2 = fresh();
    const l2 = new RedisLaneLimiter(redis, p2);
    expect(await l2.recordRejection('SMS', 'UNAVAILABLE', 4000)).toBe(4000);
    const rl = await l2.recordRejection('SMS', 'RATE_LIMIT', 50); // shorter: must not shorten the outage pause
    expect(rl).toBeGreaterThan(3000);
    const p3 = fresh();
    const l3 = new RedisLaneLimiter(redis, p3);
    expect(await l3.recordRejection('SMS', 'RATE_LIMIT', 80)).toBe(80);
    expect(Number(await redis.get(`${p3}:fail:sms`))).toBe(0); // rate limiting is not an outage: no streak
  });

  it('fails CLOSED when Redis cannot be reached: nobody calls the vendor without a token', async () => {
    const dead = new IORedis({ port: 1, host: '127.0.0.1', lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null }) as unknown as Redis;
    dead.on('error', () => undefined);
    const lim = new RedisLaneLimiter(dead, fresh());
    const r = await lim.acquire('SMS', { ratePerSec: 100, burst: 10, priority: 1, maxWaitMs: 2000 });
    expect(r.ok).toBe(false);
    dead.disconnect();
  }, 20_000);
});
