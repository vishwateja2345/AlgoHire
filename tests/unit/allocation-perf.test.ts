import { describe, expect, it } from 'vitest';
import { allocInputDigest, allocOutputDigest, allocate } from '@ph/domain';
import type { AllocApplicant, AllocSlot } from '@ph/domain';
import { dcode, mulberry32 } from './allocation-helpers';

/**
 * Benchmark of the pure algorithm: 450 centres in 30 districts, 3 shifts, 200-1,200 seats per shift (seat supply
 * about 4.5% above the applicant count). The default size keeps the unit suite fast; the full 9 lakh run that the
 * final report quotes is `ALLOC_PERF_N=900000 npx vitest run --project unit tests/unit/allocation-perf.test.ts`.
 */
const N = Number(process.env.ALLOC_PERF_N ?? 150_000);

describe('allocation performance (pure algorithm)', () => {
  it(`allocates ${N.toLocaleString()} applicants over 450 centres in one pass`, { timeout: 1_800_000 }, () => {
    const rng = mulberry32(2026);
    const centres = 450;
    const raw = Array.from({ length: centres }, () => 200 + Math.floor(rng() * 1001));
    const rawTotal = raw.reduce((a, b) => a + b, 0) * 3;
    const scale = (N * 1.045) / rawTotal;
    const slots: AllocSlot[] = [];
    raw.forEach((seats0, i) => {
      const seats = Math.max(6, Math.round(seats0 * scale));
      for (const shift of [1, 2, 3]) {
        slots.push({ centreId: `C-${String(i + 1).padStart(3, '0')}`, shift, district: dcode((i % 30) + 1), capacity: seats, groundCapacity: Math.max(1, Math.round(seats * 0.06)), scribeCapacity: Math.max(1, Math.round(seats * 0.03)) });
      }
    });
    const capacity = slots.reduce((a, s) => a + s.capacity, 0);

    const t0 = Date.now();
    const applicants: AllocApplicant[] = new Array(N);
    const base = Date.parse('2026-10-01T00:00:00Z');
    for (let i = 0; i < N; i++) {
      // demand is skewed toward the first districts so rounds 2-4 and the fallback get real work
      const d1 = 1 + Math.floor(Math.pow(rng(), 1.6) * 30);
      const prefs = [dcode(d1)];
      const d2 = 1 + Math.floor(rng() * 30);
      if (d2 !== d1) prefs.push(dcode(d2));
      const d3 = 1 + Math.floor(rng() * 30);
      if (!prefs.includes(dcode(d3))) prefs.push(dcode(d3));
      applicants[i] = {
        candidateId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
        submittedAt: new Date(base + Math.floor(rng() * 20 * 86_400_000)).toISOString(),
        prefs,
        groundFloor: rng() < 0.015,
        scribe: rng() < 0.008,
      };
    }
    const tGen = Date.now() - t0;

    const t1 = Date.now();
    const result = allocate({ applicants, slots, seed: 'ssrb' });
    const tAlloc = Date.now() - t1;

    const t2 = Date.now();
    const outDigest = allocOutputDigest(result.assignments);
    const inDigest = allocInputDigest({ applicants, slots, seed: 'ssrb' });
    const tDigest = Date.now() - t2;

    // cheap structural checks (the exhaustive checker is exercised by the property tests)
    expect(result.stats.assigned + result.stats.unallocated).toBe(N);
    expect(result.stats.assigned).toBe(Math.min(N, capacity));
    const used = new Map<string, number>();
    for (const a of result.assignments) {
      const k = `${a.centreId}#${a.shift}`;
      used.set(k, (used.get(k) ?? 0) + 1);
    }
    for (const s of slots) expect(used.get(`${s.centreId}#${s.shift}`) ?? 0).toBeLessThanOrEqual(s.capacity);
    expect(result.stats.lane.unmet).toBe(0);
    expect(outDigest).toHaveLength(64);
    expect(inDigest).toHaveLength(64);

    console.log(
      `[allocation perf] applicants=${N.toLocaleString()} centres=${centres} slots=${slots.length} capacity=${capacity.toLocaleString()} ` +
        `allocate=${tAlloc}ms digests=${tDigest}ms generate=${tGen}ms rounds=${JSON.stringify(result.stats.rounds)} fallback=${result.stats.fallback} unallocated=${result.stats.unallocated}`,
    );
  });
});
