/**
 * Independent reference implementations used ONLY to check the platform from the outside.
 * They are written to be obviously correct rather than fast, and share no code with the services:
 * if a service and the oracle disagree, one of them is wrong and the scenario fails loudly.
 *
 * Units: marks are integers in hundredths ("x100"): +1 = 100, -0.25 = -25.
 */

export type KeyEntry = string; // accepted options joined ("B", "AC"), or "!" = question dropped

export interface Marking {
  correct: number;
  wrong: number;
  blank: number;
}
export const DEFAULT_MARKING: Marking = { correct: 100, wrong: -25, blank: 0 };

export interface RawScore {
  rawX100: number;
  correct: number;
  wrong: number;
  blank: number;
  bonus: number;
}

/** '-' = blank, '*' = multi-marked (treated as blank), a dropped question gives everybody +1. */
export function scoreSheet(responses: string, key: KeyEntry[], marking: Marking = DEFAULT_MARKING): RawScore {
  let rawX100 = 0;
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let bonus = 0;
  for (let i = 0; i < key.length; i++) {
    const k = key[i]!;
    const r = responses[i] ?? '-';
    if (k === '!') {
      rawX100 += marking.correct;
      bonus++;
    } else if (r === '-' || r === '*') {
      rawX100 += marking.blank;
      blank++;
    } else if (k.includes(r)) {
      rawX100 += marking.correct;
      correct++;
    } else {
      rawX100 += marking.wrong;
      wrong++;
    }
  }
  return { rawX100, correct, wrong, blank, bonus };
}

/** Questions whose key entry differs between two versions of the same shift. */
export function changedQuestions(prev: KeyEntry[], next: KeyEntry[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < prev.length; i++) if (prev[i] !== next[i]) out.push(i + 1);
  return out;
}

/* ---------------------------------------------------------------- exact normalisation */

const SCALE = 10n ** 40n;

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  // Newton from above on exact integers: converges to floor(sqrt(n))
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

export interface ShiftOverride {
  mean?: number; // in marks (e.g. 62.5)
  sd?: number; // in marks
}

export interface NormSpec {
  sd?: 'population' | 'sample';
  overrides?: Record<string, ShiftOverride>;
}

export interface Stats {
  n: number;
  sum: bigint;
  sumsq: bigint;
}

function addTo(map: Map<number, Stats>, shift: number, raw: number): void {
  const s = map.get(shift) ?? { n: 0, sum: 0n, sumsq: 0n };
  s.n++;
  s.sum += BigInt(raw);
  s.sumsq += BigInt(raw) * BigInt(raw);
  map.set(shift, s);
}

/** Exact (rational) mean in x100 units, scaled by SCALE. */
const meanScaled = (s: Stats): bigint => (s.sum * SCALE) / BigInt(s.n);

/** SD in x100 units scaled by SCALE: sqrt(n*sumsq - sum^2) / n  (population) or / (n-1)-style for sample. */
function sdScaled(s: Stats, kind: 'population' | 'sample'): bigint {
  const d = BigInt(s.n) * s.sumsq - s.sum * s.sum; // n^2 * populationVariance
  if (d <= 0n) return 0n;
  if (kind === 'population') return (isqrt(d * SCALE * SCALE) ) / BigInt(s.n);
  // sample variance = d / (n * (n-1))
  if (s.n < 2) return 0n;
  return isqrt((d * SCALE * SCALE) / (BigInt(s.n) * BigInt(s.n - 1)));
}

const roundHalfUp = (scaled: bigint): bigint => {
  const twice = scaled * 2n + SCALE;
  const q = twice / (2n * SCALE);
  return twice < 0n && twice % (2n * SCALE) !== 0n ? q - 1n : q;
};

export interface NormInput {
  id: string;
  shift: number;
  rawX100: number;
}

export interface NormResult {
  normalisedX100: Map<string, number>;
  shiftStats: Record<number, { n: number; mean: number; sd: number }>;
  overall: { n: number; mean: number; sd: number };
}

const toNum = (scaled: bigint, perUnit: number): number => Number((scaled * 1_000_000n) / SCALE) / 1_000_000 / perUnit;

/**
 * normalised = (raw - shift mean) / shift SD * overall SD + overall mean, rounded to 2 decimals.
 * Computed on exact integers (BigInt, 40 decimal digits) - no floating point anywhere in the maths.
 * Degenerate shift (SD = 0): everyone gets the overall mean.
 */
export function normalise(inputs: NormInput[], spec: NormSpec = {}): NormResult {
  const kind = spec.sd ?? 'population';
  const byShift = new Map<number, Stats>();
  const all: Stats = { n: 0, sum: 0n, sumsq: 0n };
  for (const i of inputs) {
    addTo(byShift, i.shift, i.rawX100);
    all.n++;
    all.sum += BigInt(i.rawX100);
    all.sumsq += BigInt(i.rawX100) * BigInt(i.rawX100);
  }
  const overallMean = all.n ? meanScaled(all) : 0n;
  const overallSd = all.n ? sdScaled(all, kind) : 0n;

  const shiftMean = new Map<number, bigint>();
  const shiftSd = new Map<number, bigint>();
  for (const [shift, s] of byShift) {
    let m = meanScaled(s);
    let sd = sdScaled(s, kind);
    const o = spec.overrides?.[String(shift)];
    // overrides are given in marks; x100 units => * 100
    if (o?.mean !== undefined) m = (BigInt(Math.round(o.mean * 1e6)) * SCALE) / 10_000n;
    if (o?.sd !== undefined) sd = (BigInt(Math.round(o.sd * 1e6)) * SCALE) / 10_000n;
    shiftMean.set(shift, m);
    shiftSd.set(shift, sd);
  }

  const out = new Map<string, number>();
  for (const i of inputs) {
    const m = shiftMean.get(i.shift)!;
    const sd = shiftSd.get(i.shift)!;
    let v: bigint;
    if (sd === 0n) v = overallMean;
    else v = ((BigInt(i.rawX100) * SCALE - m) * overallSd) / sd + overallMean;
    out.set(i.id, Number(roundHalfUp(v)));
  }
  const shiftStats: NormResult['shiftStats'] = {};
  for (const [shift, s] of byShift) shiftStats[shift] = { n: s.n, mean: toNum(shiftMean.get(shift)!, 100), sd: toNum(shiftSd.get(shift)!, 100) };
  return { normalisedX100: out, shiftStats, overall: { n: all.n, mean: toNum(overallMean, 100), sd: toNum(overallSd, 100) } };
}

/* ---------------------------------------------------------------- ranking & selection */

export interface RankInput {
  id: string;
  normalisedX100: number;
  wrong: number;
  dob: string; // YYYY-MM-DD
  submittedAt: string;
  rollNo: string;
  postPrefs?: string[];
}
export interface Ranked extends RankInput {
  rank: number;
  position: number;
}

/** Normalised desc, fewer wrong, earlier DOB. Residual ties share a rank; `position` is a strict order (submittedAt, rollNo). */
export function rankMerit(rows: RankInput[]): Ranked[] {
  const sorted = [...rows].sort(
    (a, b) =>
      b.normalisedX100 - a.normalisedX100 ||
      a.wrong - b.wrong ||
      (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) ||
      (a.submittedAt < b.submittedAt ? -1 : a.submittedAt > b.submittedAt ? 1 : 0) ||
      (a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0),
  );
  const out: Ranked[] = [];
  let rank = 0;
  sorted.forEach((r, i) => {
    const prev = sorted[i - 1];
    const tied = prev && prev.normalisedX100 === r.normalisedX100 && prev.wrong === r.wrong && prev.dob === r.dob;
    if (!tied) rank = i + 1;
    out.push({ ...r, rank, position: i + 1 });
  });
  return out;
}

/** Merit order, each candidate takes the first preference that still has a vacancy. */
export function selectByPreference(ranked: Ranked[], vacancies: Record<string, number>): Map<string, string> {
  const left = { ...vacancies };
  const chosen = new Map<string, string>();
  for (const r of ranked) {
    for (const post of r.postPrefs ?? []) {
      if ((left[post] ?? 0) > 0) {
        left[post]!--;
        chosen.set(r.id, post);
        break;
      }
    }
  }
  return chosen;
}
