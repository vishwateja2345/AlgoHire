import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { DEFAULT_MARKING, scoreSheet } from '@ph/domain';
import type { StatsJson } from '@ph/domain';
import { buildExplain } from '../../services/scoring/explain';
import type { MarkSide, RunStats } from '../../services/scoring/explain';

const st = (n: number, mean: number, sd: number): StatsJson => ({ n, sum: '0', sumSq: '0', mean, sd });
const stats = (shiftMean: number, shiftSd: number, overallMean = 50, overallSd = 10): RunStats => ({ overall: st(100, overallMean, overallSd), shifts: { '1': st(40, shiftMean, shiftSd) } });
const side = (over: Partial<MarkSide> = {}): MarkSide => ({ keyVersion: 1, specVersion: 1, rawX100: 0, normalisedX100: 0, sheetRev: 1, stats: stats(48, 9), ...over });

describe('buildExplain: why one candidate\'s marks moved between two normalisation runs', () => {
  const key1 = ['A', 'B', 'C', 'D'];
  const key2 = ['A', 'C', 'C', '!'];
  const keyAt = (v: number) => (v === 1 ? key1 : v === 2 ? key2 : undefined);
  const responses = 'ABCA';

  it('combines key reasons (summing to the raw delta) with the normalisation parameter move', () => {
    const prevRaw = scoreSheet(responses, key1).rawX100;
    const curRaw = scoreSheet(responses, key2).rawX100;
    const e = buildExplain({
      shift: 1,
      responses,
      marking: DEFAULT_MARKING,
      prev: side({ rawX100: prevRaw, normalisedX100: 5000 }),
      cur: side({ keyVersion: 2, rawX100: curRaw, normalisedX100: 5100, stats: stats(49.5, 9.5) }),
      keyAt,
    })!;
    expect(e.prev).toEqual({ keyVersion: 1, specVersion: 1, rawX100: prevRaw, normalisedX100: 5000 });
    expect(e.rawDeltaX100).toBe(curRaw - prevRaw);
    expect(e.reasons.reduce((s, r) => s + r.deltaX100, 0)).toBe(e.rawDeltaX100);
    expect(e.reasons.map((r) => [r.q, r.kind])).toEqual([[2, 'ANSWER_CHANGED'], [4, 'DROPPED']]);
    expect(e.normalisedDeltaX100).toBe(100);
    expect(e.normalisation).toEqual({ shift: 1, prevShiftMean: 48, prevShiftSd: 9, shiftMean: 49.5, shiftSd: 9.5, prevOverallMean: 50, prevOverallSd: 10, overallMean: 50, overallSd: 10 });
  });

  it('a spec-only correction has no key reasons and no raw delta, but shows the parameters', () => {
    const e = buildExplain({ shift: 1, responses, marking: DEFAULT_MARKING, prev: side({ specVersion: 2, normalisedX100: 4000, stats: stats(31.5, 4) }), cur: side({ specVersion: 3, normalisedX100: 5000 }), keyAt })!;
    expect(e.reasons).toEqual([]);
    expect(e.rawDeltaX100).toBe(0);
    expect(e.normalisedDeltaX100).toBe(1000);
    expect(e.normalisation).toMatchObject({ prevShiftMean: 31.5, prevShiftSd: 4, shiftMean: 48, shiftSd: 9 });
  });

  it('nothing to compare => null: no previous mark, a re-read sheet, or a key we do not have', () => {
    const base = { shift: 1, responses, marking: DEFAULT_MARKING, keyAt };
    expect(buildExplain({ ...base, prev: null, cur: side() })).toBeNull();
    expect(buildExplain({ ...base, prev: side({ sheetRev: 1 }), cur: side({ sheetRev: 2 }) })).toBeNull(); // re-read: not a key matter
    expect(buildExplain({ ...base, prev: side({ keyVersion: 9 }), cur: side() })).toBeNull();
  });

  it('normalisation is null when no parameter moved', () => {
    const e = buildExplain({ shift: 1, responses, marking: DEFAULT_MARKING, prev: side(), cur: side(), keyAt })!;
    expect(e.normalisation).toBeNull();
    expect(e).toMatchObject({ rawDeltaX100: 0, normalisedDeltaX100: 0, reasons: [] });
  });

  it('property: reasons always sum to the raw delta for random keys, responses and marks', () => {
    const entry = fc.constantFrom('A', 'B', 'C', 'D', 'AB', 'CD', '!');
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 40 }).chain((n) => fc.tuple(fc.array(entry, { minLength: n, maxLength: n }), fc.array(entry, { minLength: n, maxLength: n }), fc.array(fc.constantFrom('A', 'B', 'C', 'D', '-', '*'), { minLength: n, maxLength: n }).map((a) => a.join('')))),
        ([k1, k2, resp]) => {
          const p = scoreSheet(resp, k1).rawX100;
          const c = scoreSheet(resp, k2).rawX100;
          const e = buildExplain({ shift: 1, responses: resp, marking: DEFAULT_MARKING, prev: side({ rawX100: p }), cur: side({ keyVersion: 2, rawX100: c }), keyAt: (v) => (v === 1 ? k1 : k2) })!;
          expect(e.reasons.reduce((s, r) => s + r.deltaX100, 0)).toBe(c - p);
          expect(e.rawDeltaX100).toBe(c - p);
        },
      ),
      { numRuns: 300 },
    );
  });
});
