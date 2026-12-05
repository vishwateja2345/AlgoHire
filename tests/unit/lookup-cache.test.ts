import { describe, expect, it, vi } from 'vitest';
import { LocalWindow, LruTtl, PUT_IF_NEWER, RedisGuard, SingleFlight } from '../../services/lookup/cache';
import { RateLimiter } from '../../services/lookup/ratelimit';

describe('lookup: in-process caches', () => {
  it('LruTtl evicts the least recently used entry and expires by time', () => {
    const c = new LruTtl<number>(2, 1000);
    c.set('a', 1, 1000, 0);
    c.set('b', 2, 1000, 0);
    expect(c.get('a', 1)).toBe(1); // a is now the most recent
    c.set('c', 3, 1000, 2);
    expect(c.get('b', 3)).toBeUndefined(); // b was the least recently used
    expect(c.get('a', 3)).toBe(1);
    expect(c.get('a', 5000)).toBeUndefined(); // expired
    expect(c.size).toBeLessThanOrEqual(2);
  });

  it('SingleFlight shares one load between concurrent callers and forgets it afterwards', async () => {
    const sf = new SingleFlight();
    const load = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return Math.random();
    });
    const [a, b, c] = await Promise.all([sf.run('k', load), sf.run('k', load), sf.run('k', load)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
    await sf.run('k', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('SingleFlight does not cache a failure', async () => {
    const sf = new SingleFlight();
    await expect(sf.run('k', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(sf.run('k', async () => 'ok')).resolves.toBe('ok');
  });
});

describe('lookup: Redis is an accelerator, never a dependency', () => {
  it('a slow or failing Redis is a cache miss, and the breaker stops asking for a while', async () => {
    const fake = { get: vi.fn(() => new Promise(() => undefined)) } as any; // never answers
    const g = new RedisGuard(fake, 20, 10_000);
    const t0 = Date.now();
    expect(await g.run((r) => r.get('k'))).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(g.available).toBe(false);
    const t1 = Date.now();
    expect(await g.run((r) => r.get('k'))).toBeUndefined();
    expect(Date.now() - t1).toBeLessThan(10); // breaker open: no waiting at all
    expect(fake.get).toHaveBeenCalledTimes(1);
  });

  it('without a Redis client everything is a miss', async () => {
    expect(await new RedisGuard(null).run(async () => 'x')).toBeUndefined();
  });

  it('the cache-write script only ever moves an entry forward (a stale reader cannot overwrite an invalidation)', () => {
    expect(PUT_IF_NEWER).toContain("tonumber(cur) >= tonumber(ARGV[1])");
  });
});

describe('lookup: rate limiting', () => {
  const limiter = (cfg = { ipPerMin: 5, checkinPerMin: 5, failLimit: 3, failWindowSec: 60 }) => new RateLimiter(new RedisGuard(null), cfg);

  it('allows an IP its budget per minute and then refuses (in-process fallback when Redis is unavailable)', async () => {
    const l = limiter();
    const seen: boolean[] = [];
    for (let i = 0; i < 7; i++) seen.push(await l.allowIp('1.2.3.4'));
    expect(seen).toEqual([true, true, true, true, true, false, false]);
    expect(await l.allowIp('5.6.7.8')).toBe(true); // other clients are unaffected
  });

  it('counts only FAILED identity proofs per roll number, and refuses before evaluating once over the limit', async () => {
    const l = limiter();
    expect(l.isLocked('e1', 'SG26000001')).toBe(false);
    await l.recordFailure('e1', 'SG26000001');
    await l.recordFailure('e1', 'SG26000001');
    expect(l.isLocked('e1', 'SG26000001')).toBe(false);
    await l.recordFailure('e1', 'SG26000001');
    expect(l.isLocked('e1', 'SG26000001')).toBe(true);
    expect(l.isLocked('e1', 'SG26000002')).toBe(false); // per roll number
    expect(l.isLocked('e2', 'SG26000001')).toBe(false); // per exam
  });

  it('a lock expires with its window', async () => {
    const l = limiter();
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) await l.recordFailure('e1', 'R1', t);
    expect(l.isLocked('e1', 'R1', t + 1)).toBe(true);
    expect(l.isLocked('e1', 'R1', t + 61_000)).toBe(false);
  });

  it('LocalWindow is a fixed window', () => {
    const w = new LocalWindow();
    expect([w.hit('k', 1, 0), w.hit('k', 1, 500), w.hit('k', 1, 999), w.hit('k', 1, 1001)]).toEqual([1, 2, 3, 1]);
  });
});
