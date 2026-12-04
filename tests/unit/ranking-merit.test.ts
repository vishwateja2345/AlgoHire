import { describe, expect, it } from 'vitest';
import { digestOf } from '@ph/kernel';
import { MeritDigest, buildDepartmentNotices, compareMerit, departmentDigest, diffSelections, meritDigest, meritTuple, meritViolations, rankMerit, resultChanged, selectByMerit } from '@ph/domain';
import type { MeritCandidate } from '@ph/domain';

const cand = (id: string, n: number, w: number, dob: string, submittedAt = '2026-11-01T10:00:00.000Z'): MeritCandidate => ({
  candidateId: `c-${id}`,
  rollNo: `SG26${id.padStart(6, '0')}`,
  normalisedX100: n,
  wrong: w,
  dob,
  submittedAt,
});

describe('merit order', () => {
  it('orders by normalised marks desc, then fewer wrong answers, then earlier date of birth', () => {
    const rows = rankMerit([
      cand('1', 9000, 10, '2000-01-01'),
      cand('2', 9500, 40, '1999-01-01'), // most marks wins even with more wrong answers
      cand('3', 9000, 5, '2001-01-01'), // same marks as #1, fewer wrong
      cand('4', 9000, 10, '1998-06-30'), // same marks and wrong as #1, older
    ]).rows;
    expect(rows.map((r) => r.candidateId)).toEqual(['c-2', 'c-3', 'c-4', 'c-1']);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
    expect(rows.map((r) => r.position)).toEqual([1, 2, 3, 4]);
  });

  it('residual ties share a rank (1,2,2,4) but get distinct positions: earlier submittedAt, then rollNo', () => {
    const r = rankMerit([
      cand('7', 9000, 3, '2000-01-01', '2026-11-03T00:00:00Z'),
      cand('3', 9000, 3, '2000-01-01', '2026-11-03T00:00:00.000Z'), // the very same instant as #7 written differently -> rollNo decides
      cand('5', 9000, 3, '2000-01-01', '2026-11-02T00:00:00Z'), // applied earlier: position 2
      cand('1', 9900, 0, '2000-01-01'),
    ]);
    expect(r.rows.map((x) => x.candidateId)).toEqual(['c-1', 'c-5', 'c-3', 'c-7']);
    expect(r.rows.map((x) => x.rank)).toEqual([1, 2, 2, 2]);
    expect(r.rows.map((x) => x.position)).toEqual([1, 2, 3, 4]);
    expect(r.tieGroups).toBe(1);
    expect(r.tieCandidates).toBe(3);
  });

  it('competition ranking skips numbers after a tie: 1,2,2,4', () => {
    const r = rankMerit([cand('1', 100, 0, '2000-01-01'), cand('2', 90, 0, '2000-01-01'), cand('3', 90, 0, '2000-01-01'), cand('4', 80, 0, '2000-01-01')]);
    expect(r.rows.map((x) => x.rank)).toEqual([1, 2, 2, 4]);
    expect(meritViolations(r.rows)).toEqual([]);
  });

  it('is a pure function: does not mutate its input and handles the empty list', () => {
    const input = [cand('2', 10, 0, '2000-01-01'), cand('1', 20, 0, '2000-01-01')];
    const copy = structuredClone(input);
    rankMerit(input);
    expect(input).toEqual(copy);
    expect(rankMerit([]).rows).toEqual([]);
  });

  it('unparsable timestamps sort last and never poison the comparator with NaN', () => {
    const a = cand('1', 50, 0, '2000-01-01', 'not-a-date');
    const b = cand('2', 50, 0, '2000-01-01', '2026-01-01T00:00:00Z');
    expect(compareMerit(a, b)).toBeGreaterThan(0);
    expect(compareMerit(b, a)).toBeLessThan(0);
    expect(compareMerit(a, a)).toBe(0);
  });

  it('meritViolations catches a wrong rank, a wrong order and a gap in positions', () => {
    const good = rankMerit([cand('1', 100, 0, '2000-01-01'), cand('2', 90, 0, '2000-01-01')]).rows;
    expect(meritViolations(good)).toEqual([]);
    expect(meritViolations([{ ...good[0]!, rank: 2 }, good[1]!]).length).toBeGreaterThan(0);
    expect(meritViolations([good[1]!, good[0]!]).length).toBeGreaterThan(0);
    expect(meritViolations([good[0]!, { ...good[1]!, position: 5 }]).length).toBeGreaterThan(0);
  });
});

describe('digests', () => {
  const rows = rankMerit([cand('1', 100, 2, '2000-01-01'), cand('2', 90, 0, '2000-01-01'), cand('3', 90, 0, '2000-01-01')]).rows;
  const tuples = rows.map((r) => meritTuple(r, r.rollNo.endsWith('1') ? 'dept-01-P1' : null));

  it('merit digest equals the kernel digestOf of the tuple list (streaming form is just an optimisation)', () => {
    expect(meritDigest(tuples)).toBe(digestOf(tuples));
    expect(meritDigest([])).toBe(digestOf([]));
    const d = new MeritDigest();
    for (const t of tuples) d.add(t);
    expect(d.hex()).toBe(digestOf(tuples));
  });

  it('is stable for the same list and changes when any rank, position, marks, wrong or selection changes', () => {
    const base = meritDigest(tuples);
    expect(meritDigest(tuples)).toBe(base);
    for (let i = 1; i <= 5; i++) {
      const changed = tuples.map((t, k) => (k === 1 ? ((t.map((v, j) => (j === i ? (typeof v === 'number' ? v + 1 : `${v ?? ''}x`) : v)) as unknown) as typeof t) : t));
      expect(meritDigest(changed)).not.toBe(base);
    }
  });

  it('department digest equals digestOf of its documented canonical form and ignores the order of the input lists', () => {
    const posts = [
      { postId: 'p2', selected: [{ rollNo: 'SG26000009', rank: 3, normalisedX100: 10 }] },
      {
        postId: 'p1',
        selected: [
          { rollNo: 'SG26000002', rank: 2, normalisedX100: 20 },
          { rollNo: 'SG26000001', rank: 1, normalisedX100: 30 },
        ],
      },
    ];
    const canon = [
      ['p1', [['SG26000001', 1, 30], ['SG26000002', 2, 20]]],
      ['p2', [['SG26000009', 3, 10]]],
    ];
    expect(departmentDigest(posts)).toBe(digestOf(canon));
    expect(departmentDigest([...posts].reverse().map((p) => ({ ...p, selected: [...p.selected].reverse() })))).toBe(departmentDigest(posts));
  });
});

describe('selection (serial dictatorship by merit with preferences)', () => {
  const posts = [
    { postId: 'A', vacancies: 1 },
    { postId: 'B', vacancies: 2 },
  ];

  it('each candidate takes the first preferred post that still has a vacancy, in merit order', () => {
    const sel = selectByMerit(
      [
        { candidateId: 'c1', position: 1, postPrefs: ['A', 'B'] },
        { candidateId: 'c2', position: 2, postPrefs: ['A', 'B'] }, // A is gone -> B
        { candidateId: 'c3', position: 3, postPrefs: ['A'] }, // only wanted A -> unselected
        { candidateId: 'c4', position: 4, postPrefs: ['Z', 'B'] }, // unknown post skipped
        { candidateId: 'c5', position: 5, postPrefs: ['B'] }, // B is full (c2, c4)
      ],
      posts,
    );
    expect([...sel.entries()].sort()).toEqual([['c1', 'A'], ['c2', 'B'], ['c4', 'B']]);
  });

  it('a worse-ranked candidate never displaces a better-ranked one and the input order is irrelevant', () => {
    const a = { candidateId: 'a', position: 1, postPrefs: ['A'] };
    const b = { candidateId: 'b', position: 2, postPrefs: ['A'] };
    expect(selectByMerit([b, a], [{ postId: 'A', vacancies: 1 }]).get('a')).toBe('A');
    expect(selectByMerit([b, a], [{ postId: 'A', vacancies: 1 }]).has('b')).toBe(false);
  });

  it('zero or negative vacancies select nobody', () => {
    expect(selectByMerit([{ candidateId: 'a', position: 1, postPrefs: ['A'] }], [{ postId: 'A', vacancies: 0 }]).size).toBe(0);
    expect(selectByMerit([{ candidateId: 'a', position: 1, postPrefs: ['A'] }], [{ postId: 'A', vacancies: -3 }]).size).toBe(0);
  });

  it('diffSelections reports a moved candidate as removed from one post and added to another', () => {
    const prev = new Map([['c1', 'A'], ['c2', 'B'], ['c3', 'B']]);
    const next = new Map([['c1', 'B'], ['c2', 'B'], ['c9', 'A']]);
    const d = diffSelections(prev, next);
    expect(d.get('A')).toEqual({ added: ['c9'], removed: ['c1'] });
    expect(d.get('B')).toEqual({ added: ['c1'], removed: ['c3'] });
  });

  it('resultChanged: new candidate, different rank, marks or post count as a change; identical does not', () => {
    const cur = { rank: 5, normalisedX100: 100, postId: 'A' };
    expect(resultChanged(undefined, cur)).toBe(true);
    expect(resultChanged({ rank: 5, normalisedX100: 100, postId: 'A' }, cur)).toBe(false);
    expect(resultChanged({ rank: 6, normalisedX100: 100, postId: 'A' }, cur)).toBe(true);
    expect(resultChanged({ rank: 5, normalisedX100: 101, postId: 'A' }, cur)).toBe(true);
    expect(resultChanged({ rank: 5, normalisedX100: 100, postId: null }, cur)).toBe(true);
  });
});

describe('department notices', () => {
  const posts = [
    { postId: 'd1-P1', deptId: 'd1', deptName: 'Revenue', title: 'Clerk', vacancies: 2 },
    { postId: 'd1-P2', deptId: 'd1', deptName: 'Revenue', title: 'Typist', vacancies: 1 },
    { postId: 'd2-P1', deptId: 'd2', deptName: 'Forest', title: 'Guard', vacancies: 1 },
  ];
  const sel = (id: string, postId: string, position: number) => ({ candidateId: `c${id}`, rollNo: `R${id}`, name: `N${id}`, rank: position, position, normalisedX100: 1000 - position, postId });

  it('first publication: everybody selected counts as added; every department with posts gets a notice even without selections', () => {
    const n = buildDepartmentNotices(posts, [sel('1', 'd1-P1', 1), sel('2', 'd1-P1', 2)], null);
    expect(n.map((d) => d.deptId)).toEqual(['d1', 'd2']);
    expect(n[0]!.posts[0]).toMatchObject({ postId: 'd1-P1', added: ['R1', 'R2'], removed: [] });
    expect(n[1]!.posts[0]).toMatchObject({ postId: 'd2-P1', selected: [], added: [], removed: [] });
  });

  it('correction: added/removed are the delta per post and the digest follows the selected list', () => {
    const prev = [
      { candidateId: 'c1', rollNo: 'R1', postId: 'd1-P1' },
      { candidateId: 'c2', rollNo: 'R2', postId: 'd1-P1' },
    ];
    const n = buildDepartmentNotices(posts, [sel('1', 'd1-P1', 1), sel('3', 'd1-P1', 2)], prev);
    expect(n[0]!.posts[0]).toMatchObject({ added: ['R3'], removed: ['R2'] });
    const same = buildDepartmentNotices(posts, [sel('1', 'd1-P1', 1), sel('2', 'd1-P1', 2)], prev);
    expect(same[0]!.posts[0]).toMatchObject({ added: [], removed: [] });
    expect(same[0]!.digest).not.toBe(n[0]!.digest);
    expect(same[1]!.digest).toBe(n[1]!.digest); // an untouched department keeps its digest
  });
});
