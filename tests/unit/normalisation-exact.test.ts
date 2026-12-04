import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_NORM_SPEC,
  applyOverride,
  computeStats,
  floorAffineSqrt,
  inputDigest,
  isqrt,
  makeNormaliser,
  normalise,
  normaliseAll,
  parseNormSpec,
  ratFromDecimal,
  rational,
  resolveStats,
  statsFromSums,
  statsToJson,
  sumsFromJson,
} from '@ph/domain';
import type { NormSpec, SdKind } from '@ph/domain';

import { refNormalise } from './normalisation-reference';

/* ---------------------------------------------------------------------------------- helpers */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ri = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

function normalisedBy(pop: Array<{ shift: number; raw: number }>, spec: NormSpec): number[] {
  const { marks } = normaliseAll(
    pop.map((p, i) => ({ sheetId: `s${i}`, shift: p.shift, rawX100: p.raw })),
    spec,
  );
  return marks.map((m) => m.normalisedX100);
}

describe('normalise: exactness against an independent BigInt reference', () => {
  it('matches for thousands of random populations (unequal shifts, n=1, SD=0, sample/population, overrides, all roundings)', () => {
    const r = rng(20261204);
    let sheets = 0;
    for (let iter = 0; iter < 3000; iter++) {
      const shifts = ri(r, 1, 4);
      const pop: Array<{ shift: number; raw: number }> = [];
      for (let s = 1; s <= shifts; s++) {
        const size = r() < 0.15 ? ri(r, 1, 2) : ri(r, 1, 30);
        const base = ri(r, -1000, 9000);
        const spreadK = r() < 0.1 ? 0 : ri(r, 1, 6);
        for (let i = 0; i < size; i++) {
          // realistic marks are multiples of 25 (+100/-25); sometimes arbitrary integers
          const raw = r() < 0.8 ? 25 * Math.round((base + ri(r, -1500, 1500) * spreadK) / 25) : base + ri(r, -2000, 2000) * spreadK;
          pop.push({ shift: s, raw });
        }
      }
      const overrides: NormSpec['overrides'] = {};
      for (let s = 1; s <= shifts; s++) {
        if (r() < 0.2) {
          const ov: { mean?: number; sd?: number } = {};
          if (r() < 0.7) ov.mean = ri(r, 0, 150000) / 1000;
          if (r() < 0.7) ov.sd = ri(r, 0, 40000) / 1000;
          if (ov.mean !== undefined || ov.sd !== undefined) overrides[String(s)] = ov;
        }
      }
      const spec: NormSpec = { method: 'zscore-v1', sd: r() < 0.5 ? 'population' : 'sample', rounding: ri(r, 0, 2) as 0 | 1 | 2, overrides };
      const expected = refNormalise(pop, spec);
      const got = normalisedBy(pop, spec);
      expect(got).toEqual(expected.values);
      sheets += pop.length;
    }
    expect(sheets).toBeGreaterThan(30_000);
  }, 120_000);

  it('decides exact .xx5 ties exactly (half up, toward +infinity) - generated so that sqrt(rho) is rational', () => {
    // one shift whose population is {x, y} repeated m times => overall SD = |x-y|/2 is rational; pinning the shift
    // SD to a rational multiple of it makes the whole value a rational that often lands exactly on .5
    const r = rng(7);
    let ties = 0;
    let negativeTies = 0;
    for (let iter = 0; iter < 2500; iter++) {
      const x = 25 * ri(r, -150, 600);
      const y = x + 25 * ri(r, 1, 400);
      const m = ri(r, 1, 6);
      const pop = Array.from({ length: 2 * m }, (_, i) => ({ shift: 1, raw: i % 2 === 0 ? x : y }));
      const sdOv = [0.5, 1, 2, 4, 0.25, 8][ri(r, 0, 5)]! * ((y - x) / 2 / 100);
      const spec: NormSpec = {
        method: 'zscore-v1',
        sd: 'population',
        rounding: ri(r, 0, 2) as 0 | 1 | 2,
        overrides: { '1': { mean: ri(r, -200, 20000) / 100, sd: Math.round(sdOv * 1e6) / 1e6 } },
      };
      const expected = refNormalise(pop, spec);
      ties += expected.ties;
      negativeTies += expected.negativeTies;
      expect(normalisedBy(pop, spec)).toEqual(expected.values);
    }
    expect(ties).toBeGreaterThan(500); // the generator really does hit exact ties
    expect(negativeTies).toBeGreaterThan(20);
  }, 120_000);

  it('hand-checked ties: 49.5 -> 50, -50.5 -> -50, 149.5 -> 150 (round half up on the exact value)', () => {
    // population {-100, 100}: mean 0, SD 100 (1.00 mark). Shift pinned to mean 0.01 and SD 2.00 => value = (raw - 1) / 2
    const spec: NormSpec = { method: 'zscore-v1', sd: 'population', rounding: 2, overrides: { '1': { mean: 0.01, sd: 2 } } };
    expect(normalisedBy([{ shift: 1, raw: 100 }, { shift: 1, raw: -100 }], spec)).toEqual([50, -50]);
    // population {0, 200}: overall mean 100, SD 100. Pin shift mean 1.01, SD 2 => (raw - 101)/2 + 100 = 49.5 | 149.5
    const spec2: NormSpec = { method: 'zscore-v1', sd: 'population', rounding: 2, overrides: { '1': { mean: 1.01, sd: 2 } } };
    expect(normalisedBy([{ shift: 1, raw: 0 }, { shift: 1, raw: 200 }], spec2)).toEqual([50, 150]);
  });

  it('floorAffineSqrt: exact floors, including exact integers and negatives', () => {
    const R = (n: number, d = 1) => rational(n, d);
    expect(floorAffineSqrt(R(1), R(2), R(0))).toBe(1n); // floor(1.414..)
    expect(floorAffineSqrt(R(-1), R(2), R(0))).toBe(-2n); // floor(-1.414..)
    expect(floorAffineSqrt(R(1), R(4), R(1, 2))).toBe(2n); // 2.5
    expect(floorAffineSqrt(R(-1), R(4), R(1, 2))).toBe(-2n); // -1.5
    expect(floorAffineSqrt(R(1, 2), R(4), R(0))).toBe(1n); // exactly 1 (an irrational-looking path must not return 0)
    expect(floorAffineSqrt(R(-1, 2), R(4), R(0))).toBe(-1n);
    expect(floorAffineSqrt(R(0), R(7), R(5, 3))).toBe(1n);
    expect(floorAffineSqrt(R(3), R(0), R(-5, 3))).toBe(-2n);
  });

  it('the bulk closure (makeNormaliser) and the one-shot normalise() agree, tie or no tie', () => {
    const r = rng(99);
    for (let iter = 0; iter < 200; iter++) {
      const a = computeStats(Array.from({ length: ri(r, 2, 20) }, () => ri(r, -500, 15000)));
      const b = applyOverride(computeStats(Array.from({ length: ri(r, 2, 20) }, () => ri(r, -500, 15000))), { mean: ri(r, 0, 100), sd: ri(r, 1, 30) / 2 });
      const overall = computeStats(Array.from({ length: 40 }, () => ri(r, -500, 15000)));
      const rounding = ri(r, 0, 2);
      for (const s of [a, b]) {
        const f = makeNormaliser(s, overall, rounding);
        for (let k = 0; k < 20; k++) {
          const raw = ri(r, -500, 15000);
          expect(f(raw)).toBe(normalise(raw, s, overall, rounding));
        }
      }
    }
  });
});

describe('normalise: degenerate and special populations', () => {
  it('shift SD = 0 => every candidate of that shift gets the overall mean (rounded half up)', () => {
    // shift 1: all 5000; shift 2: 4000, 6000 => overall mean 5000
    const marks = normalisedBy(
      [
        { shift: 1, raw: 5000 },
        { shift: 1, raw: 5000 },
        { shift: 2, raw: 4000 },
        { shift: 2, raw: 6000 },
      ],
      DEFAULT_NORM_SPEC,
    );
    expect(marks.slice(0, 2)).toEqual([5000, 5000]);
    // overall mean with an exact half: n = 2, sum odd => 4999.5 -> 5000 (half up)
    expect(normalisedBy([{ shift: 1, raw: 4999 }, { shift: 2, raw: 5000 }], DEFAULT_NORM_SPEC)).toEqual([5000, 5000]);
  });

  it('a single candidate in a shift (SD undefined) gets the overall mean; one candidate overall too', () => {
    expect(normalisedBy([{ shift: 1, raw: 1234 }], DEFAULT_NORM_SPEC)).toEqual([1234]);
    // shift 1 has one candidate => SD undefined => overall mean = 19000/3 = 6333.33 -> 6333
    const m = normalisedBy([{ shift: 1, raw: 3000 }, { shift: 2, raw: 9000 }, { shift: 2, raw: 7000 }], DEFAULT_NORM_SPEC);
    expect(m[0]).toBe(6333);
  });

  it('a shift of unequal size is normalised against the pooled population (hand-computed)', () => {
    // shift 1: {0, 200} (mean 100, SD 100); shift 2: {100, 100, 300, 300} (mean 200, SD 100); overall of 6: mean 5/3*100...
    const pop = [
      { shift: 1, raw: 0 },
      { shift: 1, raw: 200 },
      { shift: 2, raw: 100 },
      { shift: 2, raw: 100 },
      { shift: 2, raw: 300 },
      { shift: 2, raw: 300 },
    ];
    // overall: sum 1000, n 6 => mean 166.666..; sum of squares 0+40000+10000*2+90000*2 = 240000 => var = 240000/6 - 166.67^2 = 12222.2
    // both shifts have SD 100; overall SD = sqrt(12222.22) = 110.554...; shift 1 candidate 0: (0-100)/100*110.554 + 166.667 = 56.113 -> 56
    const got = normalisedBy(pop, DEFAULT_NORM_SPEC);
    expect(got).toEqual(refNormalise(pop, { sd: 'population', rounding: 2, overrides: {} }).values);
    expect(got[0]).toBe(56);
    expect(got[1]).toBe(277); // (200-100)/100*110.554 + 166.667 = 277.22
  });

  it('sample vs population SD: the variances differ by exactly n/(n-1) and so do the results', () => {
    const raws = [100, 200, 450, 900, 925];
    const p = computeStats(raws, 'population');
    const s = computeStats(raws, 'sample');
    expect(p.meanRat).toEqual(s.meanRat);
    // var_sample = var_population * n/(n-1), exactly
    const n = BigInt(raws.length);
    expect(s.varRat).toEqual(rational(p.varRat.n * n, p.varRat.d * (n - 1n)));
    expect(computeStats([777], 'sample').varRat).toEqual(rational(0)); // SD of one mark is undefined => 0 => degenerate
    const pop = [...raws.map((raw) => ({ shift: 1, raw })), ...[300, 350, 400].map((raw) => ({ shift: 2, raw }))];
    const a = normalisedBy(pop, { ...DEFAULT_NORM_SPEC, sd: 'population' });
    const b = normalisedBy(pop, { ...DEFAULT_NORM_SPEC, sd: 'sample' });
    expect(a).toEqual(refNormalise(pop, { sd: 'population', rounding: 2, overrides: {} }).values);
    expect(b).toEqual(refNormalise(pop, { sd: 'sample', rounding: 2, overrides: {} }).values);
  });

  it('overrides pin a shift\'s mean and SD exactly as the board typed them (62.1 is 621/10)', () => {
    expect(ratFromDecimal(62.1)).toEqual(rational(621, 10));
    expect(ratFromDecimal(-0.5)).toEqual(rational(-1, 2));
    expect(ratFromDecimal(1e-7)).toEqual(rational(1, 10_000_000));
    expect(ratFromDecimal(1.5e21)).toEqual(rational(10n ** 21n * 3n, 2n));
    const base = computeStats([1000, 2000, 3000]);
    const o = applyOverride(base, { mean: 62.1, sd: 14.2 });
    expect(o.meanRat).toEqual(rational(6210));
    expect(o.varRat).toEqual(rational(1420n * 1420n));
    expect(o.overridden).toEqual({ mean: true, sd: true });
    expect(() => applyOverride(base, { sd: -1 })).toThrow();
    // a wrong override moves exactly that shift
    const pop = [
      { shift: 1, raw: 4000 }, { shift: 1, raw: 6000 }, { shift: 2, raw: 4500 }, { shift: 2, raw: 5500 },
    ];
    const clean = normalisedBy(pop, DEFAULT_NORM_SPEC);
    const wrong = normalisedBy(pop, { ...DEFAULT_NORM_SPEC, overrides: { '2': { mean: 40 } } });
    expect(wrong.slice(0, 2)).toEqual(clean.slice(0, 2));
    expect(wrong[2]).not.toBe(clean[2]);
  });

  it('rounding 0/1/2 decimals => multiples of 100/10/1 hundredths', () => {
    const pop = [{ shift: 1, raw: 1234 }, { shift: 1, raw: 5678 }, { shift: 2, raw: 4321 }, { shift: 2, raw: 8765 }, { shift: 2, raw: 123 }];
    for (const [rounding, g] of [[0, 100], [1, 10], [2, 1]] as const) {
      const got = normalisedBy(pop, { ...DEFAULT_NORM_SPEC, rounding });
      expect(got.every((v) => v % g === 0)).toBe(true);
      expect(got).toEqual(refNormalise(pop, { sd: 'population', rounding, overrides: {} }).values);
    }
  });

  it('exact stats from sums equal stats from the marks; JSON round trip is lossless', () => {
    const raws = Array.from({ length: 5000 }, (_, i) => ((i * 7919) % 15000) - 2500);
    const a = computeStats(raws);
    const b = statsFromSums(a.n, a.sum, a.sumSq);
    expect(b.meanRat).toEqual(a.meanRat);
    expect(b.varRat).toEqual(a.varRat);
    const j = statsToJson(a);
    expect(j.mean).toBeCloseTo(a.mean / 100, 9);
    const sums = sumsFromJson(j);
    expect(statsFromSums(sums.n, sums.sum, sums.sumSq).varRat).toEqual(a.varRat);
  });

  it('isqrt is the integer square root', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 80n }), (n) => {
        const s = isqrt(n);
        return s * s <= n && (s + 1n) * (s + 1n) > n;
      }),
      { numRuns: 500 },
    );
  });
});

describe('normalisation properties (fast-check)', () => {
  const popArb = fc
    .array(fc.record({ shift: fc.integer({ min: 1, max: 4 }), raw: fc.integer({ min: -3750, max: 15000 }) }), { minLength: 2, maxLength: 60 })
    .filter((p) => new Set(p.map((x) => x.shift)).size >= 1);

  it('each (non-degenerate) shift is normalised to the overall mean, within half a hundredth per candidate', () => {
    fc.assert(
      fc.property(popArb, (pop) => {
        const out = normalisedBy(pop, DEFAULT_NORM_SPEC);
        const all = computeStats(pop.map((p) => p.raw));
        for (const s of new Set(pop.map((p) => p.shift))) {
          const idx = pop.map((p, i) => (p.shift === s ? i : -1)).filter((i) => i >= 0);
          const st = computeStats(idx.map((i) => pop[i]!.raw));
          if (st.varRat.n === 0n || all.varRat.n === 0n) continue;
          // | sum(normalised) - n_s * overall mean | <= n_s / 2   (rounding error only), exactly
          const sumNorm = idx.reduce((a, i) => a + BigInt(out[i]!), 0n);
          const lhs = (sumNorm * all.meanRat.d - BigInt(idx.length) * all.meanRat.n) * 2n;
          const bound = BigInt(idx.length) * all.meanRat.d;
          expect(lhs <= bound && -lhs <= bound).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('order preserving within a shift; permutation invariant; identity when every shift looks the same', () => {
    fc.assert(
      fc.property(popArb, (pop) => {
        const out = normalisedBy(pop, DEFAULT_NORM_SPEC);
        for (const s of new Set(pop.map((p) => p.shift))) {
          const idx = pop.map((p, i) => (p.shift === s ? i : -1)).filter((i) => i >= 0);
          for (const i of idx) for (const j of idx) if (pop[i]!.raw <= pop[j]!.raw) expect(out[i]!).toBeLessThanOrEqual(out[j]!);
        }
        // permutation invariance, keyed by sheet id
        const keyed = pop.map((p, i) => ({ sheetId: `s${i}`, shift: p.shift, rawX100: p.raw }));
        const reversed = [...keyed].reverse();
        const a = new Map(normaliseAll(keyed).marks.map((m) => [m.sheetId, m.normalisedX100]));
        const b = new Map(normaliseAll(reversed).marks.map((m) => [m.sheetId, m.normalisedX100]));
        expect(b).toEqual(a);
      }),
      { numRuns: 200 },
    );
    // two shifts with the same marks => normalisation is the identity
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -3750, max: 15000 }), { minLength: 2, maxLength: 30 }), (raws) => {
        const pop = [...raws.map((raw) => ({ shift: 1, raw })), ...raws.map((raw) => ({ shift: 2, raw }))];
        expect(normalisedBy(pop, DEFAULT_NORM_SPEC)).toEqual(pop.map((p) => p.raw));
      }),
      { numRuns: 200 },
    );
  });

  it('resolveStats: overall is pooled data (never pinned); a pinned shift keeps its own n', () => {
    const a = computeStats([100, 200, 300]);
    const b = computeStats([1000, 2000]);
    const spec: NormSpec = { ...DEFAULT_NORM_SPEC, overrides: { '2': { mean: 5 } } };
    const st = resolveStats({ '1': { n: a.n, sum: a.sum, sumSq: a.sumSq }, '2': { n: b.n, sum: b.sum, sumSq: b.sumSq } }, spec);
    expect(st.overall.n).toBe(5);
    expect(st.overall.sum).toBe(3600n);
    expect(st.shifts['2']!.meanRat).toEqual(rational(500));
    expect(st.shifts['2']!.n).toBe(2);
    expect(st.shifts['1']!.overridden).toEqual({ mean: false, sd: false });
  });
});

describe('inputDigest and spec validation', () => {
  it('digest is independent of arrival order and sensitive to every ingredient', () => {
    const rows = [
      { sheetId: 'b', shift: 1, rawX100: 100 },
      { sheetId: 'a', shift: 2, rawX100: -25 },
      { sheetId: 'c', shift: 1, rawX100: 0 },
    ];
    const d = inputDigest(rows);
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(inputDigest([...rows].reverse())).toBe(d);
    expect(inputDigest([{ ...rows[0]!, rawX100: 101 }, rows[1]!, rows[2]!])).not.toBe(d);
    expect(inputDigest([{ ...rows[0]!, shift: 2 }, rows[1]!, rows[2]!])).not.toBe(d);
    expect(inputDigest(rows.slice(1))).not.toBe(d);
    expect(inputDigest([])).toBe(inputDigest([]));
  });

  it('parseNormSpec completes defaults and rejects nonsense', () => {
    expect(parseNormSpec({ method: 'zscore-v1' })).toEqual({ ok: true, spec: DEFAULT_NORM_SPEC });
    expect(parseNormSpec({ method: 'zscore-v1', sd: 'sample', rounding: 1, overrides: { '3': { mean: 41.5 } } })).toEqual({
      ok: true,
      spec: { method: 'zscore-v1', sd: 'sample', rounding: 1, overrides: { '3': { mean: 41.5 } } },
    });
    for (const bad of [
      null,
      [],
      { method: 'zscore-v2' },
      { sd: 'median' },
      { rounding: 3 },
      { overrides: { '0': { mean: 1 } } },
      { overrides: { '10': { mean: 1 } } },
      { overrides: { '1': {} } },
      { overrides: { '1': { sd: -1 } } },
      { overrides: { '1': { mean: Number.NaN } } },
      { overrides: { '1': { mean: 1, extra: 1 } } },
      { surprise: true },
    ]) {
      const r = parseNormSpec(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});
