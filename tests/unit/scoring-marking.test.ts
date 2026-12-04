import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_MARKING,
  canonicalKeyEntry,
  describeKeyChange,
  diffKeys,
  explainChange,
  questionOutcome,
  rawFromOutcome,
  scoreSheet,
  validateKeyEntry,
  validateResponses,
} from '@ph/domain';

const M = DEFAULT_MARKING;

describe('scoreSheet: marking rules', () => {
  it('correct +1, wrong -0.25, blank 0 (integer hundredths)', () => {
    const r = scoreSheet('ABC-', ['A', 'A', 'C', 'D'], M);
    expect(r).toMatchObject({ rawX100: 100 - 25 + 100 + 0, correct: 2, wrong: 1, blank: 1, bonus: 0, outcome: 'CWCB' });
  });

  it('an all-blank sheet scores exactly 0', () => {
    const r = scoreSheet('-'.repeat(150), Array(150).fill('B'), M);
    expect(r).toMatchObject({ rawX100: 0, correct: 0, wrong: 0, blank: 150, bonus: 0 });
    expect(r.outcome).toBe('B'.repeat(150));
  });

  it('a multi-marked bubble (*) counts as blank, never as wrong or correct', () => {
    const r = scoreSheet('*B', ['A', 'B'], M);
    expect(r).toMatchObject({ rawX100: 100, correct: 1, wrong: 0, blank: 1, outcome: 'BC' });
    // even when "*" sits on a question whose key is multi-answer
    expect(scoreSheet('*', ['AB'], M).outcome).toBe('B');
  });

  it('a dropped question gives EVERYONE +1: correct, wrong, blank and multi-marked alike', () => {
    for (const marked of ['A', 'B', 'C', 'D', '-', '*']) {
      const r = scoreSheet(marked, ['!'], M);
      expect(r).toMatchObject({ rawX100: 100, correct: 0, wrong: 0, blank: 0, bonus: 1, outcome: 'D' });
    }
  });

  it('a question with several correct answers accepts any of them (and nothing else)', () => {
    for (const ok of ['A', 'C']) expect(scoreSheet(ok, ['AC'], M).outcome).toBe('C');
    for (const bad of ['B', 'D']) expect(scoreSheet(bad, ['AC'], M)).toMatchObject({ outcome: 'W', rawX100: -25 });
  });

  it('counters partition the paper and the outcome string reproduces the marks', () => {
    const key = ['A', 'BC', '!', 'D', 'A'];
    const r = scoreSheet('AC-*B', key, M);
    expect(r.correct + r.wrong + r.blank + r.bonus).toBe(key.length);
    expect(r.outcome).toBe('CCDBW');
    expect(rawFromOutcome(r.outcome, M)).toBe(r.rawX100);
  });

  it('tolerates short and long response strings (missing = blank, extra ignored)', () => {
    expect(scoreSheet('A', ['A', 'B', 'C'], M)).toMatchObject({ correct: 1, blank: 2 });
    expect(scoreSheet('ABCDDD', ['A', 'B'], M)).toMatchObject({ correct: 2, blank: 0, outcome: 'CC' });
  });

  it('honours a different marking scheme', () => {
    const r = scoreSheet('AB-', ['A', 'A', 'A'], { correct: 400, wrong: -100, blank: 0 });
    expect(r.rawX100).toBe(300);
  });

  it('questionOutcome agrees with scoreSheet question by question', () => {
    expect(questionOutcome('B', 'AB')).toBe('C');
    expect(questionOutcome('', 'A')).toBe('B');
    expect(questionOutcome('A', '!')).toBe('D');
  });
});

describe('key entries and responses: validation', () => {
  it('canonicalises and validates key entries', () => {
    expect(canonicalKeyEntry('ca')).toBe('AC');
    expect(canonicalKeyEntry(' b ')).toBe('B');
    expect(canonicalKeyEntry('!')).toBe('!');
    expect(validateKeyEntry('AC', ['A', 'B', 'C', 'D'])).toBeNull();
    expect(validateKeyEntry('!', ['A', 'B', 'C', 'D'])).toBeNull();
    expect(validateKeyEntry('E', ['A', 'B', 'C', 'D'])).toMatch(/not one of/);
    expect(validateKeyEntry('AA', ['A', 'B', 'C', 'D'])).toMatch(/duplicate/);
    expect(validateKeyEntry('', ['A', 'B', 'C', 'D'])).toMatch(/empty/);
  });

  it('only A-D, "-" and "*" are legal on a sheet, and the length must match', () => {
    const opts = ['A', 'B', 'C', 'D'];
    expect(validateResponses('AB-*', 4, opts)).toBeNull();
    expect(validateResponses('AB-', 4, opts)).toMatch(/expected 4/);
    expect(validateResponses('ABXD', 4, opts)).toMatch(/question 3/);
    expect(validateResponses('abcd', 4, opts)).toMatch(/question 1/);
  });
});

describe('diffKeys / explainChange', () => {
  const prev = ['A', 'B', 'C', 'D', 'AB', 'A'];
  const next = ['A', 'C', 'C', '!', 'ABC', 'AB'];

  it('classifies key changes', () => {
    expect(diffKeys(prev, next)).toEqual([
      { q: 2, kind: 'ANSWER_CHANGED', before: 'B', after: 'C' },
      { q: 4, kind: 'DROPPED', before: 'D', after: '!' },
      { q: 5, kind: 'ALTERNATE_ACCEPTED', before: 'AB', after: 'ABC' },
      { q: 6, kind: 'ALTERNATE_ACCEPTED', before: 'A', after: 'AB' },
    ]);
    // an alternate that is REMOVED, or a wholesale replacement, is an answer change
    expect(diffKeys(['AB', 'A'], ['A', 'BC'])).toMatchObject([{ kind: 'ANSWER_CHANGED' }, { kind: 'ANSWER_CHANGED' }]);
    expect(diffKeys(['!'], ['B'])).toMatchObject([{ kind: 'ANSWER_CHANGED', before: '!', after: 'B' }]);
    expect(diffKeys(prev, prev)).toEqual([]);
    expect(() => diffKeys(['A'], ['A', 'B'])).toThrow(RangeError);
  });

  it('explains the marks movement of a candidate question by question', () => {
    // responses 'ABCABB' (Q1..Q6):
    //  Q2 marked B: key B -> C           was right, now wrong        -100 - 25 = -125
    //  Q4 marked A: key D -> dropped     was wrong, now +1           +25 + 100 = +125
    //  Q5 marked B: key AB -> ABC        right before and after      no reason (0)
    //  Q6 marked B: key A -> AB          was wrong, now right        +125
    const reasons = explainChange('ABCABB', prev, next, M);
    expect(reasons).toEqual([
      { q: 2, kind: 'ANSWER_CHANGED', before: 'B', after: 'C', yourAnswer: 'B', deltaX100: -125 },
      { q: 4, kind: 'DROPPED', before: 'D', after: '!', yourAnswer: 'A', deltaX100: 125 },
      { q: 6, kind: 'ALTERNATE_ACCEPTED', before: 'A', after: 'AB', yourAnswer: 'B', deltaX100: 125 },
    ]);
    const sum = reasons.reduce((s, r) => s + r.deltaX100, 0);
    expect(sum).toBe(scoreSheet('ABCABB', next, M).rawX100 - scoreSheet('ABCABB', prev, M).rawX100);
  });

  it('a change that leaves this candidate\'s marks as they were is not a reason', () => {
    // Q1 key A -> B but the candidate marked D (wrong before, wrong after); Q2 dropped but they had it right (+1 -> +1)
    expect(explainChange('DA', ['A', 'A'], ['B', '!'], M)).toEqual([]);
  });

  it('shows blank and multi-marked answers as such', () => {
    const r = explainChange('-*', ['A', 'A'], ['!', '!'], M);
    expect(r.map((x) => [x.yourAnswer, x.deltaX100])).toEqual([
      ['-', 100],
      ['*', 100],
    ]);
  });

  it('describes a change in words', () => {
    expect(describeKeyChange({ q: 17, kind: 'ANSWER_CHANGED', before: 'B', after: 'C' })).toBe('Q17 key changed from B to C');
    expect(describeKeyChange({ q: 3, kind: 'DROPPED', before: 'D', after: '!' })).toMatch(/dropped/);
    expect(describeKeyChange({ q: 9, kind: 'ALTERNATE_ACCEPTED', before: 'A', after: 'AC' })).toMatch(/also accepts C/);
  });
});

describe('properties (fast-check)', () => {
  const entry = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom('A', 'B', 'C', 'D') },
    { weight: 2, arbitrary: fc.constantFrom('AB', 'AC', 'BD', 'CD', 'ABC') },
    { weight: 2, arbitrary: fc.constant('!') },
  );
  const keyArb = (n: number) => fc.array(entry, { minLength: n, maxLength: n });
  const respArb = (n: number) => fc.array(fc.constantFrom('A', 'B', 'C', 'D', '-', '*'), { minLength: n, maxLength: n }).map((a) => a.join(''));

  it('explainChange deltas sum to the raw delta for random keys and responses', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }).chain((n) => fc.tuple(keyArb(n), keyArb(n), respArb(n))), ([prev, next, resp]) => {
        const reasons = explainChange(resp, prev, next, M);
        const delta = scoreSheet(resp, next, M).rawX100 - scoreSheet(resp, prev, M).rawX100;
        expect(reasons.reduce((s, r) => s + r.deltaX100, 0)).toBe(delta);
        for (const r of reasons) expect(r.deltaX100).not.toBe(0);
      }),
      { numRuns: 500 },
    );
  });

  it('counters partition the paper; raw equals the outcome-string marks; dropped questions score +1 for any answer', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 80 }).chain((n) => fc.tuple(keyArb(n), respArb(n))), ([key, resp]) => {
        const r = scoreSheet(resp, key, M);
        expect(r.correct + r.wrong + r.blank + r.bonus).toBe(key.length);
        expect(r.outcome).toHaveLength(key.length);
        expect(rawFromOutcome(r.outcome, M)).toBe(r.rawX100);
        expect(r.bonus).toBe(key.filter((k) => k === '!').length);
        // changing the answer of a dropped question never changes the marks
        const i = key.indexOf('!');
        if (i >= 0) {
          const other = resp.slice(0, i) + (resp[i] === 'A' ? 'B' : 'A') + resp.slice(i + 1);
          expect(scoreSheet(other, key, M).rawX100).toBe(r.rawX100);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('applying diffKeys to prev yields next; diffKeys(a, a) is empty; a chain of diffs composes', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }).chain((n) => fc.tuple(keyArb(n), keyArb(n))), ([a, b]) => {
        const rebuilt: string[] = [...a];
        for (const d of diffKeys(a, b)) {
          expect(rebuilt[d.q - 1]).toBe(d.before);
          rebuilt[d.q - 1] = d.after;
        }
        expect(rebuilt).toEqual(b);
        expect(diffKeys(a, a)).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});
