import { describe, expect, it } from 'vitest';
import { KeyInputError, applyChanges, decisionNote, diffSnapshots, generateDemoKey, parseFullSet, snapshotToRecord } from '../../services/keys/keysets';

const exam = { shifts: [1, 2, 3], questionsPerShift: 5, options: ['A', 'B', 'C', 'D'] };
const full = { '1': ['A', 'B', 'C', 'D', 'A'], '2': ['AB', 'B', 'C', 'D', 'A'], '3': ['D', 'C', 'B', 'A', 'AC'] };

describe('keys: key set helpers (pure)', () => {
  it('parses a full set, canonicalising entries, and refuses anything incomplete or illegal with all problems listed', () => {
    const snap = parseFullSet({ ...full, '1': ['a', 'B', 'ca', '!', 'A'] }, exam);
    expect(snap.get(1)).toEqual(['A', 'B', 'AC', '!', 'A']);
    expect(snapshotToRecord(snap)['3']).toEqual(full['3']);
    const bad = () => parseFullSet({ '1': ['A', 'B'], '2': ['Z', 'B', 'C', 'D', 'AA'], '9': [] }, exam);
    expect(bad).toThrow(KeyInputError);
    try {
      bad();
    } catch (e) {
      const p = (e as KeyInputError).problems.join(' | ');
      expect(p).toMatch(/shift "9" is not a shift/);
      expect(p).toMatch(/shift 1: expected 5 entries, got 2/);
      expect(p).toMatch(/shift 2 Q1: "Z" is not one of the options/);
      expect(p).toMatch(/shift 2 Q5: duplicate option/);
      expect(p).toMatch(/shift 3 is missing: a key version covers ALL shifts/);
    }
  });

  it('applies point changes to a COPY and never mutates the base', () => {
    const base = parseFullSet(full, exam);
    const next = applyChanges(base, [{ shift: 1, q: 2, answers: 'cb' }, { shift: 2, q: 5, drop: true }], exam);
    expect(next.get(1)![1]).toBe('BC');
    expect(next.get(2)![4]).toBe('!');
    expect(base.get(1)![1]).toBe('B');
    expect(diffSnapshots(base, next)).toEqual([
      { shift: 1, q: 2, before: 'B', after: 'BC' },
      { shift: 2, q: 5, before: 'A', after: '!' },
    ]);
    expect(diffSnapshots(base, base)).toEqual([]);
  });

  it('refuses malformed changes', () => {
    const base = parseFullSet(full, exam);
    for (const c of [
      [{ shift: 4, q: 1, answers: 'A' }],
      [{ shift: 1, q: 6, answers: 'A' }],
      [{ shift: 1, q: 0, answers: 'A' }],
      [{ shift: 1, q: 1 }],
      [{ shift: 1, q: 1, answers: 'A', drop: true }],
      [{ shift: 1, q: 1, answers: 'E' }],
      [{ shift: 1, q: 1, answers: 'A' }, { shift: 1, q: 1, drop: true }],
    ]) expect(() => applyChanges(base, c, exam), JSON.stringify(c)).toThrow(KeyInputError);
  });

  it('the demo key is deterministic from the seed, covers every shift and question, and has some multi-answer entries', () => {
    const big = { shifts: [1, 2, 3], questionsPerShift: 150, options: ['A', 'B', 'C', 'D'] };
    const a = snapshotToRecord(generateDemoKey('seed-7', big));
    expect(snapshotToRecord(generateDemoKey('seed-7', big))).toEqual(a);
    expect(snapshotToRecord(generateDemoKey('seed-8', big))).not.toEqual(a);
    for (const s of ['1', '2', '3']) expect(a[s]).toHaveLength(150);
    const all = Object.values(a).flat();
    expect(all.every((e) => /^[A-D]{1,2}$/.test(e))).toBe(true);
    const multi = all.filter((e) => e.length === 2).length;
    expect(multi).toBeGreaterThan(5);
    expect(multi).toBeLessThan(60); // about 4%
    expect(all.filter((e) => e.length === 2).every((e) => e[0]! < e[1]!)).toBe(true); // canonical order
  });

  it('decision notes say what happened to the contested question', () => {
    expect(decisionNote(17, 'B', 'C', 2)).toBe('Q17 key changed from B to C in version 2');
    expect(decisionNote(17, 'B', '!', 2)).toBe('Q17 was dropped in version 2 (key was B)');
    expect(decisionNote(17, 'B', 'B', 2)).toBe('Q17 key unchanged (B) in version 2');
    expect(decisionNote(17, '!', 'B', 3)).toBe('Q17 key changed from dropped to B in version 3');
  });
});
