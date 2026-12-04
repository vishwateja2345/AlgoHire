import { describe, expect, it } from 'vitest';
import { GateCache, isVisible, nextPublishAtMs, resultsStatus, visibleKey, visibleRevisions } from '../../services/lookup/gate';
import type { GateRevision } from '../../services/lookup/gate';

const MIN = 60_000;
const T = Date.parse('2026-12-10T10:00:00.000Z');
const rev = (revision: number, status: GateRevision['status'], publishAtMs: number | null, over: Partial<GateRevision> = {}): GateRevision => ({
  revision,
  kind: revision === 1 ? 'INITIAL' : 'CORRECTION',
  status,
  publishAtMs,
  reason: null,
  keyVersion: revision,
  specVersion: 1,
  ...over,
});

describe('lookup: the publication gate (visible iff READY and exam clock >= publish_at)', () => {
  it('is closed strictly before the minute, open exactly at it and after', () => {
    const r = rev(1, 'READY', T);
    expect(isVisible(r, T - 1)).toBe(false);
    expect(isVisible(r, T)).toBe(true);
    expect(isVisible(r, T + 1)).toBe(true);
  });

  it('never opens for a revision that is not READY or has no announced minute', () => {
    expect(isVisible(rev(1, 'STAGING', T), T + 10 * MIN)).toBe(false);
    expect(isVisible(rev(1, 'WITHDRAWN', T), T + 10 * MIN)).toBe(false);
    expect(isVisible(rev(1, 'READY', null), T + 10 * MIN)).toBe(false);
  });

  it('shows the highest visible revision and keeps earlier visible ones as history; a not-yet-visible correction stays hidden', () => {
    const revs = [rev(1, 'READY', T), rev(2, 'READY', T + 5 * MIN), rev(3, 'READY', T + 30 * MIN)];
    expect(visibleRevisions(revs, T - 1)).toEqual([]);
    expect(visibleRevisions(revs, T + MIN).map((r) => r.revision)).toEqual([1]);
    expect(visibleRevisions(revs, T + 6 * MIN).map((r) => r.revision)).toEqual([1, 2]);
    expect(visibleKey(visibleRevisions(revs, T + 6 * MIN))).toBe('1-2');
    // the cache key changes the instant a correction becomes visible, so it is picked up at once
    expect(visibleKey(visibleRevisions(revs, T + 31 * MIN))).toBe('1-2-3');
  });

  it('a withdrawn correction never shows and does not disturb the earlier revision', () => {
    const revs = [rev(1, 'READY', T), rev(2, 'WITHDRAWN', T + MIN)];
    expect(visibleRevisions(revs, T + 10 * MIN).map((r) => r.revision)).toEqual([1]);
    expect(nextPublishAtMs(revs, T + 10 * MIN)).toBeNull();
  });

  it('a revision that is still STAGING at its minute keeps the gate closed (never a partial result)', () => {
    const revs = [rev(1, 'STAGING', T)];
    expect(visibleRevisions(revs, T + 5 * MIN)).toEqual([]);
    expect(resultsStatus(revs, T + 5 * MIN)).toEqual({ state: 'ANNOUNCED', publishAt: new Date(T).toISOString() });
  });
});

describe('lookup: public results status', () => {
  it('NOT_ANNOUNCED -> ANNOUNCED (only the minute) -> LIVE (revision + instant), driven purely by the clock', () => {
    expect(resultsStatus([], T)).toEqual({ state: 'NOT_ANNOUNCED' });
    const revs = [rev(1, 'READY', T)];
    expect(resultsStatus(revs, T - 5 * MIN)).toEqual({ state: 'ANNOUNCED', publishAt: new Date(T).toISOString() });
    expect(resultsStatus(revs, T)).toEqual({ state: 'LIVE', revision: 1, publishedAt: new Date(T).toISOString() });
  });

  it('while ANNOUNCED the response carries nothing but the state and the minute', () => {
    const s = resultsStatus([rev(1, 'READY', T, { reason: 'secret reason' })], T - 1);
    expect(Object.keys(s).sort()).toEqual(['publishAt', 'state']);
  });

  it('LIVE reports the newest visible revision; an upcoming correction is not revealed', () => {
    const revs = [rev(1, 'READY', T), rev(2, 'READY', T + 10 * MIN)];
    expect(resultsStatus(revs, T + MIN)).toEqual({ state: 'LIVE', revision: 1, publishedAt: new Date(T).toISOString() });
    expect(resultsStatus(revs, T + 11 * MIN)).toMatchObject({ state: 'LIVE', revision: 2 });
  });

  it('ANNOUNCED points at the earliest upcoming minute', () => {
    const revs = [rev(2, 'STAGING', T + 20 * MIN), rev(1, 'READY', T + 10 * MIN), rev(3, 'WITHDRAWN', T + MIN)];
    expect(resultsStatus(revs, T)).toEqual({ state: 'ANNOUNCED', publishAt: new Date(T + 10 * MIN).toISOString() });
  });
});

describe('lookup: GateCache', () => {
  it('serves from memory within the TTL and reloads after it', async () => {
    let loads = 0;
    let now = 0;
    const cache = new GateCache(async () => [rev(1, 'READY', T, { keyVersion: ++loads })], 500, 600_000, 100, () => now);
    expect((await cache.get('e1'))[0]!.keyVersion).toBe(1);
    now = 400;
    expect((await cache.get('e1'))[0]!.keyVersion).toBe(1);
    now = 600;
    expect((await cache.get('e1'))[0]!.keyVersion).toBe(2);
  });

  it('collapses concurrent loads for the same exam into one (single flight)', async () => {
    let loads = 0;
    const cache = new GateCache(async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 20));
      return [];
    });
    await Promise.all(Array.from({ length: 50 }, () => cache.get('e1')));
    expect(loads).toBe(1);
  });

  it('keeps serving the last known revisions when the database fails (stale-if-error, bounded)', async () => {
    let now = 0;
    let fail = false;
    const cache = new GateCache(
      async () => {
        if (fail) throw new Error('db down');
        return [rev(1, 'READY', T)];
      },
      500,
      10_000,
      100,
      () => now,
    );
    await cache.get('e1');
    fail = true;
    now = 5_000;
    expect((await cache.get('e1'))[0]!.revision).toBe(1);
    now = 20_000; // too old to trust
    await expect(cache.get('e1')).rejects.toThrow('db down');
  });

  it('is bounded: an attacker spraying exam ids cannot grow it without limit', async () => {
    const cache = new GateCache(async () => [], 500, 600_000, 10);
    for (let i = 0; i < 100; i++) await cache.get(`exam-${i}`);
    expect((cache as unknown as { entries: Map<string, unknown> }).entries.size).toBeLessThanOrEqual(10);
  });
});
