import { createHash } from 'node:crypto';

/**
 * Merit ranking (pure, no I/O). Owned by the results service; also used by the scenario oracles and tests.
 *
 * DECISIONS (quoted by the coordinator):
 *
 *  1. Order of merit is: normalised marks DESC, then FEWER wrong answers, then EARLIER date of birth.
 *  2. Candidates that are still identical after those three keys ("residual ties") SHARE a rank number
 *     (competition ranking: 1, 2, 2, 4). A rank is never invented to separate them, because a rank
 *     tells a candidate where they stand against everybody else.
 *  3. A selection cut-off, however, needs a strict order: you cannot select "half" of two candidates
 *     who share the last vacancy. `position` is therefore a STRICT total order (1..n, no gaps, no
 *     repeats) obtained by one more, final and stable tie-break: earlier `submittedAt`, then `rollNo`
 *     (then candidateId, only to stay total on corrupt input). The number of residual ties is
 *     reported in the revision manifest (tieGroups / tieCandidates) so that nobody is surprised.
 *  4. The result never depends on the order of the input array (permutation invariant): every key is
 *     a pure function of the candidate's own data and the final comparator is a total order.
 */

export interface MeritCandidate {
  candidateId: string;
  rollNo: string;
  normalisedX100: number;
  wrong: number;
  /** YYYY-MM-DD */
  dob: string;
  /** ISO instant of the application submission (final, stable tie-break for `position` only) */
  submittedAt: string;
}

export type Ranked<T extends MeritCandidate = MeritCandidate> = T & { rank: number; position: number };

/** The three keys that define merit and therefore the (shared) rank. */
export function sameRankKey(a: Pick<MeritCandidate, 'normalisedX100' | 'wrong' | 'dob'>, b: Pick<MeritCandidate, 'normalisedX100' | 'wrong' | 'dob'>): boolean {
  return a.normalisedX100 === b.normalisedX100 && a.wrong === b.wrong && dobKey(a.dob) === dobKey(b.dob);
}

/** YYYY-MM-DD compares chronologically as text; anything not ISO-shaped is compared verbatim (still deterministic). */
function dobKey(dob: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(dob) ? dob.slice(0, 10) : dob;
}

/** Milliseconds of an ISO instant; unparsable values sort LAST (deterministic, never NaN in a comparison). */
function timeKey(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

const cmp = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

interface Keys {
  n: number;
  w: number;
  d: string;
  t: number;
  r: string;
  c: string;
}
const keysOf = (c: MeritCandidate): Keys => ({ n: c.normalisedX100, w: c.wrong, d: dobKey(c.dob), t: timeKey(c.submittedAt), r: c.rollNo, c: c.candidateId });

function compareKeys(a: Keys, b: Keys): number {
  if (a.n !== b.n) return b.n - a.n; // more marks first
  if (a.w !== b.w) return a.w - b.w; // fewer wrong answers first
  if (a.d !== b.d) return a.d < b.d ? -1 : 1; // older candidate (earlier dob) first
  if (a.t !== b.t) return a.t < b.t ? -1 : 1; // residual tie-break #1: applied earlier
  return cmp(a.r, b.r) || cmp(a.c, b.c); // residual tie-break #2/#3
}

/** Strict total order used for `position` (a < b means a is better). */
export function compareMerit(a: MeritCandidate, b: MeritCandidate): number {
  return compareKeys(keysOf(a), keysOf(b));
}

export interface RankResult<T extends MeritCandidate> {
  /** sorted by position */
  rows: Array<Ranked<T>>;
  /** groups of >= 2 candidates identical in (normalised, wrong, dob): they share a rank */
  tieGroups: number;
  /** candidates inside such groups */
  tieCandidates: number;
}

export function rankMerit<T extends MeritCandidate>(input: readonly T[]): RankResult<T> {
  const order = input.map((c, i) => ({ k: keysOf(c), i }));
  order.sort((a, b) => compareKeys(a.k, b.k));
  const rows: Array<Ranked<T>> = new Array(order.length);
  let tieGroups = 0;
  let tieCandidates = 0;
  let groupSize = 1;
  let rank = 0;
  for (let p = 0; p < order.length; p++) {
    const cur = order[p]!;
    const prev = p > 0 ? order[p - 1]!.k : null;
    const tied = prev !== null && prev.n === cur.k.n && prev.w === cur.k.w && prev.d === cur.k.d;
    if (tied) {
      groupSize++;
    } else {
      if (groupSize > 1) {
        tieGroups++;
        tieCandidates += groupSize;
      }
      groupSize = 1;
      rank = p + 1; // competition ranking: the first of a group takes its position as rank
    }
    rows[p] = { ...input[cur.i]!, rank, position: p + 1 };
  }
  if (groupSize > 1) {
    tieGroups++;
    tieCandidates += groupSize;
  }
  return { rows, tieGroups, tieCandidates };
}

/**
 * Self-check of a merit list sorted by position (used by invariants and tests): every adjacent pair must be
 * in order, ranks must follow competition ranking and positions must be 1..n. Returns human readable violations.
 */
export function meritViolations(rows: ReadonlyArray<Ranked<MeritCandidate>>): string[] {
  const out: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const cur = rows[i]!;
    if (cur.position !== i + 1) out.push(`position ${cur.position} at index ${i}`);
    if (i === 0) {
      if (cur.rank !== 1) out.push(`${cur.rollNo}: first candidate must have rank 1`);
      continue;
    }
    const prev = rows[i - 1]!;
    if (compareMerit(prev, cur) > 0) out.push(`${prev.rollNo} must not rank before ${cur.rollNo}`);
    const expectedRank = sameRankKey(prev, cur) ? prev.rank : i + 1;
    if (cur.rank !== expectedRank) out.push(`${cur.rollNo}: rank ${cur.rank}, expected ${expectedRank}`);
  }
  return out;
}

/* ------------------------------------------------------------------ digest */

/** [rollNo, rank, position, normalisedX100, wrong, postId | null]: one merit row plus its selection. */
export type MeritTuple = readonly [string, number, number, number, number, string | null];

export const meritTuple = (r: { rollNo: string; rank: number; position: number; normalisedX100: number; wrong: number }, postId: string | null): MeritTuple => [
  r.rollNo,
  r.rank,
  r.position,
  r.normalisedX100,
  r.wrong,
  postId,
];

/**
 * Incremental form of kernel `digestOf(tuples)` for lists of 9 lakh rows (no giant intermediate string).
 * Tuples MUST be added in `position` order. The output equals `digestOf(<array of tuples>)`, which is
 * sha256 of the canonical JSON; tuples only contain strings, numbers and null so JSON.stringify is canonical.
 */
export class MeritDigest {
  private readonly h = createHash('sha256').update('[');
  private first = true;
  add(t: MeritTuple): this {
    this.h.update(this.first ? JSON.stringify(t) : `,${JSON.stringify(t)}`);
    this.first = false;
    return this;
  }
  hex(): string {
    return this.h.update(']').digest('hex');
  }
}

export function meritDigest(tuples: Iterable<MeritTuple>): string {
  const d = new MeritDigest();
  for (const t of tuples) d.add(t);
  return d.hex();
}
