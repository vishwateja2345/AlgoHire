import { describe, expect, it } from 'vitest';
import { createSpanLimiter, traceSampled } from '@ph/kernel';

describe('tracing is bounded', () => {
  it('samples by trace id, so every service keeps or drops the same traces', () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => `trace-${i}-${(i * 7919).toString(16)}`);
    const kept = ids.filter((id) => traceSampled(id, 0.02));
    // a rate of 2% keeps about 2% (within sampling noise) and gives the same answer every time it is asked
    expect(kept.length).toBeGreaterThan(250);
    expect(kept.length).toBeLessThan(550);
    expect(ids.filter((id) => traceSampled(id, 0.02))).toEqual(kept);
    expect(ids.every((id) => traceSampled(id, 1))).toBe(true);
    expect(ids.some((id) => traceSampled(id, 0))).toBe(false);
  });

  it('a limiter admits a burst of one second, then the sustained rate', () => {
    const allow = createSpanLimiter(10);
    const t0 = 1_000_000;
    const first = Array.from({ length: 25 }, () => allow(t0)).filter(Boolean).length;
    expect(first).toBe(10);
    // half a second later five more are admitted, no more
    expect(Array.from({ length: 25 }, () => allow(t0 + 500)).filter(Boolean).length).toBe(5);
    // a long quiet spell refills only one second's worth
    expect(Array.from({ length: 25 }, () => allow(t0 + 60_000)).filter(Boolean).length).toBe(10);
  });
});
