import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisClock, TokenBucket, createRedis, getExamClock, setExamClock, sleep, withLock } from '@ph/kernel';
import type { Redis } from '@ph/kernel';

const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';

describe('redis-backed kernel helpers', () => {
  let redis: Redis;
  beforeAll(() => {
    redis = createRedis(REDIS, 'kernel-redis-test');
  });
  afterAll(() => redis.disconnect());

  it('token bucket: three competing workers together never exceed the vendor cap', async () => {
    const key = `test-${Math.random().toString(36).slice(2)}`;
    const rate = 50;
    const burst = 5;
    const seconds = 3;
    let granted = 0;
    let stop = false;
    setTimeout(() => (stop = true), seconds * 1000);
    await Promise.all(
      [0, 1, 2].map(async () => {
        const bucket = new TokenBucket(createRedis(REDIS), key, rate, burst);
        while (!stop) {
          const r = await bucket.tryAcquire(1);
          if (r.ok) granted++;
          else await sleep(Math.min(r.waitMs, 20));
        }
      }),
    );
    // allowed = burst + rate * elapsed (+ a little for the final partial interval)
    expect(granted).toBeLessThanOrEqual(burst + rate * seconds + 6);
    expect(granted).toBeGreaterThanOrEqual(rate * seconds * 0.8); // and the bucket really is used (no starvation)
  });

  it('per-exam clock: an exam can be moved in time without touching another exam or real time', async () => {
    const a = `clock-a-${Math.random().toString(36).slice(2, 7)}`;
    const b = `clock-b-${Math.random().toString(36).slice(2, 7)}`;
    const clock = new RedisClock(redis, 50);
    await clock.start();
    try {
      const before = Date.now();
      await setExamClock(redis, a, { advanceMs: 3_600_000 });
      await sleep(150);
      expect(clock.nowMs(a) - before).toBeGreaterThanOrEqual(3_600_000 - 10);
      expect(Math.abs(clock.nowMs(b) - Date.now())).toBeLessThan(50); // other exams unaffected
      await setExamClock(redis, a, { setTo: '2026-12-12T04:00:00Z' });
      await sleep(150);
      expect(clock.iso(a).startsWith('2026-12-12T04:00')).toBe(true);
      expect((await getExamClock(redis, a)).offsetMs).not.toBe(0);
      await setExamClock(redis, a, { reset: true });
      await sleep(150);
      expect(Math.abs(clock.nowMs(a) - Date.now())).toBeLessThan(50);
    } finally {
      await clock.stop();
      await redis.hdel('ph:clock', a, b);
    }
  });

  it('lock: only one holder at a time', async () => {
    const key = `lock-${Math.random().toString(36).slice(2)}`;
    let concurrent = 0;
    let maxConcurrent = 0;
    const work = async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(100);
      concurrent--;
      return true;
    };
    const results = await Promise.all(Array.from({ length: 5 }, () => withLock(redis, key, 5_000, work)));
    expect(maxConcurrent).toBe(1);
    expect(results.filter(Boolean)).toHaveLength(1); // the others did not wait, they were refused
  });
});
