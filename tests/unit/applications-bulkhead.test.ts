import { describe, expect, it } from 'vitest';
import { Bulkhead, BulkheadFullError } from '../../services/applications/bulkhead';
import { photoKey } from '../../services/applications/photo';

const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));

describe('the upload bulkhead', () => {
  it('never lets more than `limit` uploads hold a connection at once, and finishes every accepted one', async () => {
    const b = new Bulkhead(3, 100);
    let active = 0;
    let peak = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: 30 }, () =>
        b.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await tick();
          active--;
          done++;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(done).toBe(30);
    expect(b.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('when the dependency hangs, only `limit` slots are lost and the overflow is refused at once', async () => {
    const b = new Bulkhead(2, 3);
    let release!: () => void;
    const hung = new Promise<void>((r) => (release = r));
    const inflight = Array.from({ length: 5 }, () => b.run(() => hung)); // 2 running + 3 queued
    await tick();
    expect(b.stats()).toEqual({ active: 2, queued: 3 });
    await expect(b.run(async () => 'late')).rejects.toBeInstanceOf(BulkheadFullError);
    release();
    await Promise.all(inflight);
    await expect(b.run(async () => 'recovered')).resolves.toBe('recovered');
  });

  it('a failing job frees its slot for the next waiter', async () => {
    const b = new Bulkhead(1, 5);
    const results = await Promise.allSettled([b.run(async () => Promise.reject(new Error('store down'))), b.run(async () => 'ok')]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    expect(b.stats()).toEqual({ active: 0, queued: 0 });
  });
});

describe('photo object keys', () => {
  it('keep a candidate id inside its own path segment, whatever it contains', () => {
    expect(photoKey('ex', '3d03f1ae-2f49-411a-9d13-146f44a71a7f', 2, 'png')).toBe('ex/3d03f1ae-2f49-411a-9d13-146f44a71a7f/v2.png');
    expect(photoKey('ex', '../other-exam/victim', 1, 'jpg')).toBe('ex/..%2Fother-exam%2Fvictim/v1.jpg');
    expect(photoKey('ex', 'a/b', 1, 'png').split('/')).toHaveLength(3);
  });
});
