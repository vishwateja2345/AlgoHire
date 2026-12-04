import { describe, expect, it } from 'vitest';
import { DEFAULT_MARKING, changedQuestions, normalise, rankMerit, scoreSheet, selectByPreference } from '../../scenarios/lib/oracle';
import { Rng, digestOf, stableStringify, uuidv5 } from '@ph/kernel';

describe('oracle: scoring', () => {
  const key = ['A', 'BC', '!', 'D'];
  it('correct +1, wrong -0.25, blank 0, multi-answer accepts any, dropped gives everyone +1', () => {
    expect(scoreSheet('ABxD'.replace('x', 'D'), key, DEFAULT_MARKING)).toMatchObject({ rawX100: 100 + 100 + 100 + 100, correct: 3, wrong: 0, bonus: 1 });
    expect(scoreSheet('AC-D', key)).toMatchObject({ rawX100: 400, correct: 3, bonus: 1 });
    expect(scoreSheet('DAAA', key)).toMatchObject({ rawX100: -25 - 25 + 100 - 25, wrong: 3, correct: 0, bonus: 1 });
    expect(scoreSheet('----', key)).toMatchObject({ rawX100: 100, blank: 3, bonus: 1 }); // only the dropped question scores
    expect(scoreSheet('*B*D', key)).toMatchObject({ blank: 1, correct: 2, bonus: 1, rawX100: 300 }); // multi-marked bubble = blank; a dropped question still gives +1
  });
  it('lists the questions whose key changed', () => {
    expect(changedQuestions(['A', 'B', 'C'], ['A', 'D', '!'])).toEqual([2, 3]);
  });
});

describe('oracle: exact normalisation', () => {
  it('matches the formula for a hand-computed case', () => {
    // shift 1: raws 10, 20 (mean 15, sd 5);  shift 2: raws 30, 50 (mean 40, sd 10);  overall mean 27.5, sd = sqrt(((10-27.5)^2+(20-27.5)^2+(30-27.5)^2+(50-27.5)^2)/4)
    const marks = [
      { id: 'a', shift: 1, rawX100: 1000 },
      { id: 'b', shift: 1, rawX100: 2000 },
      { id: 'c', shift: 2, rawX100: 3000 },
      { id: 'd', shift: 2, rawX100: 5000 },
    ];
    const r = normalise(marks);
    const overallSd = Math.sqrt((17.5 ** 2 + 7.5 ** 2 + 2.5 ** 2 + 22.5 ** 2) / 4);
    const expected = (raw: number, m: number, sd: number) => Math.round(((raw - m) / sd * overallSd + 27.5) * 100);
    expect(r.normalisedX100.get('a')).toBe(expected(10, 15, 5));
    expect(r.normalisedX100.get('b')).toBe(expected(20, 15, 5));
    expect(r.normalisedX100.get('c')).toBe(expected(30, 40, 10));
    expect(r.normalisedX100.get('d')).toBe(expected(50, 40, 10));
    expect(r.shiftStats[1]).toMatchObject({ n: 2, mean: 15, sd: 5 }); // reported in marks
  });

  it('is exact where floating point is not: .xx5 boundaries round half up', () => {
    // one shift => normalised == raw exactly (mean/sd cancel), so any value must survive unchanged
    const marks = Array.from({ length: 7 }, (_, i) => ({ id: String(i), shift: 1, rawX100: 12_345 + i * 25 }));
    const r = normalise(marks);
    for (const m of marks) expect(r.normalisedX100.get(m.id)).toBe(m.rawX100);
  });

  it('a shift with zero spread maps everyone to the overall mean; overrides pin shift parameters', () => {
    const marks = [
      { id: 'a', shift: 1, rawX100: 5000 },
      { id: 'b', shift: 1, rawX100: 5000 },
      { id: 'c', shift: 2, rawX100: 3000 },
      { id: 'd', shift: 2, rawX100: 9000 },
    ];
    const r = normalise(marks);
    expect(r.normalisedX100.get('a')).toBe(Math.round(r.overall.mean * 100));
    const wrong = normalise(marks, { overrides: { '2': { mean: 10, sd: 1 } } });
    expect(wrong.normalisedX100.get('c')).not.toBe(r.normalisedX100.get('c'));
  });
});

describe('oracle: ranking and selection', () => {
  const row = (id: string, normalisedX100: number, wrong: number, dob: string, extra: Partial<Parameters<typeof rankMerit>[0][0]> = {}) => ({ id, normalisedX100, wrong, dob, submittedAt: '2026-10-01T00:00:00Z', rollNo: id, ...extra });
  it('ties: fewer wrong answers first, then earlier date of birth; residual ties share a rank', () => {
    const ranked = rankMerit([row('c', 9000, 10, '2000-01-01'), row('a', 9000, 5, '2001-01-01'), row('b', 9000, 5, '1999-01-01'), row('d', 9000, 5, '1999-01-01', { rollNo: 'z' }), row('e', 8000, 0, '1990-01-01')]);
    expect(ranked.map((r) => r.id)).toEqual(['b', 'd', 'a', 'c', 'e']);
    expect(ranked.map((r) => r.rank)).toEqual([1, 1, 3, 4, 5]);
    expect(ranked.map((r) => r.position)).toEqual([1, 2, 3, 4, 5]);
  });
  it('selection: merit order, first preference with a vacancy', () => {
    const ranked = rankMerit([row('a', 9000, 0, '2000-01-01', { postPrefs: ['P1', 'P2'] }), row('b', 8000, 0, '2000-01-01', { postPrefs: ['P1', 'P2'] }), row('c', 7000, 0, '2000-01-01', { postPrefs: ['P1'] })]);
    const chosen = selectByPreference(ranked, { P1: 1, P2: 1 });
    expect(Object.fromEntries(chosen)).toEqual({ a: 'P1', b: 'P2' });
  });
});

describe('kernel ids and determinism', () => {
  it('uuidv5 is deterministic and well-formed', () => {
    expect(uuidv5('exam:cand:1')).toBe(uuidv5('exam:cand:1'));
    expect(uuidv5('exam:cand:1')).not.toBe(uuidv5('exam:cand:2'));
    expect(uuidv5('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('seeded Rng repeats exactly; digests ignore key order', () => {
    const a = new Rng('seed');
    const b = new Rng('seed');
    expect(Array.from({ length: 5 }, () => a.int(0, 1000))).toEqual(Array.from({ length: 5 }, () => b.int(0, 1000)));
    expect(digestOf({ b: 1, a: [1, 2, { y: 1, x: 2 }] })).toBe(digestOf({ a: [1, 2, { x: 2, y: 1 }], b: 1 }));
    expect(stableStringify({ b: undefined, a: 1 })).toBe('{"a":1}');
  });
});
