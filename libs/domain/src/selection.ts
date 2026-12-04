import { createHash } from 'node:crypto';

/**
 * Selection of candidates into posts (pure, no I/O). Owned by the results service.
 *
 * DECISIONS (quoted by the coordinator):
 *
 *  1. Serial dictatorship by merit with preferences: walk the candidates in `position` order (the strict
 *     total order of ranking.ts); each one takes the FIRST post in their `postPrefs` that still has a
 *     vacancy. A candidate none of whose preferred posts has a vacancy is unselected; a post is never
 *     over-filled, a candidate holds at most one post, and a better-ranked candidate is never displaced
 *     by a worse-ranked one.
 *  2. KNOWN SIMPLIFICATION: there are no reservation categories (community / gender / disability quotas).
 *     Vacancies are one open pool per post. Adding categories means replacing this one function; the
 *     rest of the pipeline (digests, revisions, diffs, notices) only sees "candidate -> post".
 *  3. Unknown posts in a preference list are skipped; a post with 0 vacancies never selects anyone.
 */

export interface SelectionPost {
  postId: string;
  vacancies: number;
}
export interface SelectionCandidate {
  candidateId: string;
  /** strict merit position (1 = best) */
  position: number;
  /** ordered preference list of post ids */
  postPrefs: readonly string[];
}

/** candidateId -> postId for every selected candidate. */
export function selectByMerit(candidates: readonly SelectionCandidate[], posts: readonly SelectionPost[]): Map<string, string> {
  const remaining = new Map<string, number>();
  for (const p of posts) remaining.set(p.postId, Math.max(0, Math.floor(p.vacancies)));
  const order = [...candidates].sort((a, b) => a.position - b.position || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0));
  const out = new Map<string, string>();
  for (const c of order) {
    for (const pref of c.postPrefs) {
      const left = remaining.get(pref);
      if (left !== undefined && left > 0) {
        remaining.set(pref, left - 1);
        out.set(c.candidateId, pref);
        break;
      }
    }
  }
  return out;
}

/** Per-post delta between two selections (candidate ids, sorted). A moved candidate is `removed` from one post and `added` to another. */
export function diffSelections(prev: ReadonlyMap<string, string>, next: ReadonlyMap<string, string>): Map<string, { added: string[]; removed: string[] }> {
  const out = new Map<string, { added: string[]; removed: string[] }>();
  const slot = (postId: string) => {
    let s = out.get(postId);
    if (!s) out.set(postId, (s = { added: [], removed: [] }));
    return s;
  };
  for (const [cand, post] of next) if (prev.get(cand) !== post) slot(post).added.push(cand);
  for (const [cand, post] of prev) if (next.get(cand) !== post) slot(post).removed.push(cand);
  for (const s of out.values()) {
    s.added.sort();
    s.removed.sort();
  }
  return out;
}

export interface PreviousRow {
  rank: number;
  normalisedX100: number;
  postId: string | null;
}

/**
 * A candidate's result "changed" between two revisions when rank, normalised marks or selection differ, or when
 * they were not on the previous list at all. Drives the per-candidate `change` object and the notification audience.
 */
export function resultChanged(prev: PreviousRow | undefined | null, cur: { rank: number; normalisedX100: number; postId: string | null }): boolean {
  if (!prev) return true;
  return prev.rank !== cur.rank || prev.normalisedX100 !== cur.normalisedX100 || prev.postId !== cur.postId;
}

/* ------------------------------------------------------------------ department notices */

export interface SelectionPostDef {
  postId: string;
  deptId: string;
  deptName: string;
  title: string;
  vacancies: number;
}
export interface SelectedCandidate {
  candidateId: string;
  rollNo: string;
  name: string;
  rank: number;
  position: number;
  normalisedX100: number;
  postId: string;
}
export interface PreviousSelection {
  candidateId: string;
  rollNo: string;
  postId: string;
}
export interface NoticePost {
  postId: string;
  title: string;
  vacancies: number;
  selected: Array<{ rollNo: string; candidateId: string; name: string; rank: number; normalisedX100: number }>;
  added: string[];
  removed: string[];
}
export interface DepartmentNotice {
  deptId: string;
  deptName: string;
  posts: NoticePost[];
  digest: string;
}

/**
 * What each department is told about one revision: for every post its selected candidates in merit order and the
 * delta (roll numbers) against the previous published revision. `previous === null` means "first publication":
 * everyone selected counts as added. Every department that owns at least one post gets a notice, changed or not,
 * so a department can always tell "revision N exists and my list is unchanged" from "I missed something".
 */
export function buildDepartmentNotices(posts: readonly SelectionPostDef[], selected: readonly SelectedCandidate[], previous: readonly PreviousSelection[] | null): DepartmentNotice[] {
  const byPost = new Map<string, SelectedCandidate[]>();
  for (const s of selected) {
    let l = byPost.get(s.postId);
    if (!l) byPost.set(s.postId, (l = []));
    l.push(s);
  }
  const prevByPost = new Map<string, PreviousSelection[]>();
  for (const s of previous ?? []) {
    let l = prevByPost.get(s.postId);
    if (!l) prevByPost.set(s.postId, (l = []));
    l.push(s);
  }
  const depts = new Map<string, { deptName: string; posts: NoticePost[] }>();
  for (const p of [...posts].sort((a, b) => (a.postId < b.postId ? -1 : a.postId > b.postId ? 1 : 0))) {
    const now = [...(byPost.get(p.postId) ?? [])].sort((a, b) => a.position - b.position);
    const nowIds = new Set(now.map((s) => s.candidateId));
    const before = prevByPost.get(p.postId) ?? [];
    const beforeIds = new Set(before.map((s) => s.candidateId));
    const post: NoticePost = {
      postId: p.postId,
      title: p.title,
      vacancies: p.vacancies,
      selected: now.map((s) => ({ rollNo: s.rollNo, candidateId: s.candidateId, name: s.name, rank: s.rank, normalisedX100: s.normalisedX100 })),
      added: now.filter((s) => !beforeIds.has(s.candidateId)).map((s) => s.rollNo).sort(),
      removed: before.filter((s) => !nowIds.has(s.candidateId)).map((s) => s.rollNo).sort(),
    };
    let d = depts.get(p.deptId);
    if (!d) depts.set(p.deptId, (d = { deptName: p.deptName, posts: [] }));
    d.posts.push(post);
  }
  return [...depts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([deptId, d]) => ({ deptId, deptName: d.deptName, posts: d.posts, digest: departmentDigest(d.posts) }));
}

/**
 * Digest of one department's list, recomputable by the department from the notification body alone:
 *   sha256( JSON of [ [postId, [[rollNo, rank, normalisedX100], ...]], ... ] )
 * posts sorted by postId, candidates of a post sorted by (rank, rollNo). Equals kernel `digestOf(...)` of that array.
 */
export function departmentDigest(posts: ReadonlyArray<{ postId: string; selected: ReadonlyArray<{ rollNo: string; rank: number; normalisedX100: number }> }>): string {
  const canon = [...posts]
    .sort((a, b) => (a.postId < b.postId ? -1 : a.postId > b.postId ? 1 : 0))
    .map((p) => [
      p.postId,
      [...p.selected].sort((a, b) => a.rank - b.rank || (a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0)).map((s) => [s.rollNo, s.rank, s.normalisedX100]),
    ]);
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}
