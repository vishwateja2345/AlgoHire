import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { meritDigest, meritTuple, meritViolations, rankMerit, selectByMerit, diffSelections, buildDepartmentNotices } from '@ph/domain';
import type { MeritCandidate } from '@ph/domain';

/* Small value ranges on purpose: they make ties (and residual ties) the common case, which is where ranking code breaks. */
const DOBS = ['1997-03-01', '1998-01-15', '1998-01-16', '2000-02-29', '2003-12-31'];
const spec = fc.record({
  n: fc.integer({ min: 0, max: 5 }).map((x) => x * 25),
  w: fc.integer({ min: 0, max: 3 }),
  d: fc.constantFrom(...DOBS),
  t: fc.integer({ min: 0, max: 3 }),
  prefs: fc.array(fc.integer({ min: 1, max: 6 }), { maxLength: 4 }),
});

const candidates = fc.array(spec, { maxLength: 60 }).map((l) =>
  l.map((s, i): MeritCandidate & { postPrefs: string[] } => ({
    candidateId: `c-${i}`,
    rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
    normalisedX100: s.n,
    wrong: s.w,
    dob: s.d,
    submittedAt: new Date(Date.UTC(2026, 10, 1 + s.t)).toISOString(),
    postPrefs: s.prefs.map((p) => `P${p}`),
  })),
);

const shuffled = <T>(arr: T[]) => fc.shuffledSubarray(arr, { minLength: arr.length, maxLength: arr.length });
const withShuffle = candidates.chain((c) => fc.tuple(fc.constant(c), shuffled(c)));

/** Obvious O(n^2) reference: rank = 1 + number of candidates STRICTLY better on (normalised desc, wrong asc, dob asc). */
function referenceRank(all: MeritCandidate[], c: MeritCandidate): number {
  const better = (a: MeritCandidate, b: MeritCandidate) =>
    a.normalisedX100 > b.normalisedX100 || (a.normalisedX100 === b.normalisedX100 && (a.wrong < b.wrong || (a.wrong === b.wrong && a.dob < b.dob)));
  return 1 + all.filter((o) => better(o, c)).length;
}

describe('ranking properties (fast-check)', () => {
  it('the order is a total order consistent with the tie-break rules; positions are exactly 1..n', () => {
    fc.assert(
      fc.property(candidates, (cs) => {
        const { rows } = rankMerit(cs);
        expect(rows).toHaveLength(cs.length);
        expect(meritViolations(rows)).toEqual([]);
        expect(rows.map((r) => r.position)).toEqual(cs.map((_, i) => i + 1));
        expect(new Set(rows.map((r) => r.candidateId)).size).toBe(cs.length);
      }),
      { numRuns: 300 },
    );
  });

  it('rank equals the naive reference (1 + number of strictly better candidates): ties share a rank, the next rank skips', () => {
    fc.assert(
      fc.property(candidates, (cs) => {
        for (const r of rankMerit(cs).rows) expect(r.rank).toBe(referenceRank(cs, r));
      }),
      { numRuns: 200 },
    );
  });

  it('permutation invariance: shuffling the input never changes the output (ranks, positions, digest)', () => {
    fc.assert(
      fc.property(withShuffle, ([cs, shuffledCs]) => {
        const a = rankMerit(cs);
        const b = rankMerit(shuffledCs);
        expect(b.rows).toEqual(a.rows);
        expect(b.tieGroups).toBe(a.tieGroups);
        expect(b.tieCandidates).toBe(a.tieCandidates);
        const digest = (rows: typeof a.rows) => meritDigest(rows.map((r) => meritTuple(r, null)));
        expect(digest(b.rows)).toBe(digest(a.rows));
      }),
      { numRuns: 300 },
    );
  });

  it('tied candidates share a rank but never a position, and positions inside a tie follow submittedAt then rollNo', () => {
    fc.assert(
      fc.property(candidates, (cs) => {
        const { rows } = rankMerit(cs);
        for (let i = 1; i < rows.length; i++) {
          const p = rows[i - 1]!;
          const c = rows[i]!;
          if (p.rank === c.rank) {
            expect(c.position).toBeGreaterThan(p.position);
            expect([p.normalisedX100, p.wrong, p.dob]).toEqual([c.normalisedX100, c.wrong, c.dob]);
            const key = (x: MeritCandidate) => `${x.submittedAt}|${x.rollNo}`;
            expect(key(p) < key(c)).toBe(true);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('the digest changes when the list changes (a swapped tie-break must be visible)', () => {
    fc.assert(
      fc.property(candidates.filter((c) => c.length >= 2), (cs) => {
        const base = rankMerit(cs).rows;
        const d0 = meritDigest(base.map((r) => meritTuple(r, null)));
        const bumped = rankMerit(cs.map((c, i) => (i === 0 ? { ...c, normalisedX100: c.normalisedX100 + 1 } : c))).rows;
        expect(meritDigest(bumped.map((r) => meritTuple(r, null)))).not.toBe(d0);
      }),
      { numRuns: 100 },
    );
  });
});

describe('selection properties (fast-check)', () => {
  const posts = fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 6 }).map((v) => v.map((vacancies, i) => ({ postId: `P${i + 1}`, vacancies })));
  const world = fc.tuple(candidates, posts);

  const run = (cs: Array<MeritCandidate & { postPrefs: string[] }>, ps: Array<{ postId: string; vacancies: number }>) => {
    const { rows } = rankMerit(cs);
    const byId = new Map(cs.map((c) => [c.candidateId, c]));
    const sel = selectByMerit(
      rows.map((r) => ({ candidateId: r.candidateId, position: r.position, postPrefs: byId.get(r.candidateId)!.postPrefs })),
      ps,
    );
    return { rows, byId, sel };
  };

  it('never exceeds vacancies, a candidate holds at most one post and only one they asked for', () => {
    fc.assert(
      fc.property(world, ([cs, ps]) => {
        const { byId, sel } = run(cs, ps);
        const used = new Map<string, number>();
        for (const [cand, post] of sel) {
          used.set(post, (used.get(post) ?? 0) + 1);
          expect(byId.get(cand)!.postPrefs).toContain(post);
        }
        for (const p of ps) expect(used.get(p.postId) ?? 0).toBeLessThanOrEqual(p.vacancies);
        expect(sel.size).toBeLessThanOrEqual(cs.length);
      }),
      { numRuns: 300 },
    );
  });

  it('honours preferences and merit order: no candidate has "justified envy" (stability of serial dictatorship)', () => {
    fc.assert(
      fc.property(world, ([cs, ps]) => {
        const { rows, byId, sel } = run(cs, ps);
        const position = new Map(rows.map((r) => [r.candidateId, r.position]));
        const holders = new Map<string, string[]>();
        for (const [cand, post] of sel) holders.set(post, [...(holders.get(post) ?? []), cand]);
        const vac = new Map(ps.map((p) => [p.postId, p.vacancies]));
        for (const r of rows) {
          const prefs = byId.get(r.candidateId)!.postPrefs;
          const got = sel.get(r.candidateId);
          const better = got === undefined ? prefs : prefs.slice(0, prefs.indexOf(got));
          for (const wanted of better) {
            if (!vac.has(wanted)) continue; // unknown post
            const h = holders.get(wanted) ?? [];
            // the preferred post must be full, and full of candidates who rank above this one
            expect(h.length).toBe(vac.get(wanted));
            for (const other of h) expect(position.get(other)!).toBeLessThan(position.get(r.candidateId)!);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('is permutation invariant: input order of candidates and posts does not matter', () => {
    fc.assert(
      fc.property(world.chain(([cs, ps]) => fc.tuple(fc.constant(cs), fc.constant(ps), shuffled(cs), shuffled(ps))), ([cs, ps, cs2, ps2]) => {
        const a = run(cs, ps).sel;
        const b = run(cs2, ps2).sel;
        expect([...b.entries()].sort()).toEqual([...a.entries()].sort());
      }),
      { numRuns: 200 },
    );
  });

  it('diff(prev, next) applied to prev yields next, and notices list exactly the delta', () => {
    fc.assert(
      fc.property(fc.tuple(world, fc.integer({ min: 1, max: 4 })), ([[cs, ps], shift]) => {
        const prevSel = run(cs, ps).sel;
        // a correction: the first `shift` candidates lose five marks
        const nextCs = cs.map((c, i) => (i < shift ? { ...c, normalisedX100: c.normalisedX100 - 5 } : c));
        const next = run(nextCs, ps);
        const d = diffSelections(prevSel, next.sel);
        const rebuilt = new Map(prevSel);
        for (const [, v] of d) for (const id of v.removed) rebuilt.delete(id);
        for (const [post, v] of d) for (const id of v.added) rebuilt.set(id, post);
        expect([...rebuilt.entries()].sort()).toEqual([...next.sel.entries()].sort());

        const defs = ps.map((p) => ({ postId: p.postId, deptId: 'd', deptName: 'D', title: p.postId, vacancies: p.vacancies }));
        const byCand = new Map(next.rows.map((r) => [r.candidateId, r]));
        const prevRows = rankMerit(cs).rows;
        const prevByCand = new Map(prevRows.map((r) => [r.candidateId, r]));
        const notices = buildDepartmentNotices(
          defs,
          [...next.sel].map(([cid, postId]) => ({ candidateId: cid, rollNo: byCand.get(cid)!.rollNo, name: cid, rank: byCand.get(cid)!.rank, position: byCand.get(cid)!.position, normalisedX100: byCand.get(cid)!.normalisedX100, postId })),
          [...prevSel].map(([cid, postId]) => ({ candidateId: cid, rollNo: prevByCand.get(cid)!.rollNo, postId })),
        );
        for (const post of notices[0]?.posts ?? []) {
          const delta = d.get(post.postId);
          expect(post.added).toEqual((delta?.added ?? []).map((id) => byCand.get(id)!.rollNo).sort());
          expect(post.removed).toEqual((delta?.removed ?? []).map((id) => prevByCand.get(id)!.rollNo).sort());
        }
      }),
      { numRuns: 200 },
    );
  });
});
