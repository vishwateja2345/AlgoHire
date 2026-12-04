/**
 * Shift normalisation, exact. No I/O, no floating point in any decision.
 *
 *   normalised = (raw - shift mean) / shift SD * overall SD + overall mean       (rounded to 2 decimals)
 *
 * Marks are integers in hundredths, so for a population of n marks the sums S = sum(raw) and
 * Q = sum(raw^2) are exact integers, the mean is the rational S/n and the variance is the rational
 * (n*Q - S^2) / n^2 (population, divide by n) or (n*Q - S^2) / (n*(n-1)) (sample). Only the SDs are
 * irrational; the rounding decision is nevertheless EXACT:
 *
 *   normalised_g = floor( c + a * sqrt(rho) ),  rho = var_overall / var_shift,  a, c rational
 *
 * We bracket sqrt(rho) with an integer square root at 40 digits (fast path: one pass of BigInt
 * multiplications per candidate) and only when the bracket straddles an integer do we decide by squaring
 * both sides in exact rational arithmetic (slow path, taken for exact ties, e.g. equal SDs).
 *
 * Rounding is HALF UP ON THE EXACT VALUE (toward +infinity on ties: 2.5 -> 3, -2.5 -> -2), to `rounding`
 * decimals of a mark (2 => integer hundredths, 1 => multiples of 10, 0 => multiples of 100).
 *
 * Degenerate populations (documented decisions):
 *  - shift SD = 0 (everybody in the shift has the same mark, or one candidate, or `sample` SD with n = 1)
 *    => the division is undefined; every candidate of that shift gets the OVERALL MEAN (rounded).
 *  - overall SD = 0 => likewise the overall mean.
 *  - n = 0 => no candidates, nothing to normalise.
 *
 * `overrides` of a spec let the board pin a shift's mean and/or SD (in MARKS, e.g. 62.5). They are parsed
 * as exact decimals (62.1 is 621/10, not the nearest double).
 */
import { createHash } from 'node:crypto';

/* ------------------------------------------------------------------ exact rationals (BigInt) */

/** n/d with d > 0 and gcd(n, d) = 1. */
export interface Rational {
  n: bigint;
  d: bigint;
}

const absBig = (a: bigint): bigint => (a < 0n ? -a : a);

function gcdBig(a: bigint, b: bigint): bigint {
  a = absBig(a);
  b = absBig(b);
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

export function rational(n: bigint | number, d: bigint | number = 1n): Rational {
  let nn = BigInt(n);
  let dd = BigInt(d);
  if (dd === 0n) throw new RangeError('zero denominator');
  if (dd < 0n) {
    nn = -nn;
    dd = -dd;
  }
  const g = gcdBig(nn, dd);
  return g > 1n ? { n: nn / g, d: dd / g } : { n: nn, d: dd };
}

export const ratAdd = (a: Rational, b: Rational): Rational => rational(a.n * b.d + b.n * a.d, a.d * b.d);
export const ratSub = (a: Rational, b: Rational): Rational => rational(a.n * b.d - b.n * a.d, a.d * b.d);
export const ratMul = (a: Rational, b: Rational): Rational => rational(a.n * b.n, a.d * b.d);
export const ratDiv = (a: Rational, b: Rational): Rational => {
  if (b.n === 0n) throw new RangeError('division by zero');
  return rational(a.n * b.d, a.d * b.n);
};
export const ratCmp = (a: Rational, b: Rational): -1 | 0 | 1 => {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
};

/** floor(a / b) for b > 0. */
export function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}
export const ratFloor = (a: Rational): bigint => floorDiv(a.n, a.d);

/** Closest double, for display only (never used in a decision). */
export function ratToNumber(a: Rational, digits = 12): number {
  const scale = 10n ** BigInt(digits);
  return Number(floorDiv(a.n * scale, a.d)) / 10 ** digits;
}

/** floor(sqrt(n)) for n >= 0 (Newton on integers). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError('isqrt of a negative number');
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1); // >= sqrt(n)
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Exact rational of a decimal number as the user wrote it: 62.1 -> 621/10, 1e-7 -> 1/10000000. */
export function ratFromDecimal(x: number): Rational {
  if (!Number.isFinite(x)) throw new RangeError('not a finite number');
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(x));
  if (!m) throw new RangeError(`cannot parse ${x}`);
  const frac = m[3] ?? '';
  let n = BigInt(`${m[2]}${frac}`);
  if (m[1] === '-') n = -n;
  const e = Number(m[4] ?? 0) - frac.length;
  return e >= 0 ? rational(n * 10n ** BigInt(e), 1n) : rational(n, 10n ** BigInt(-e));
}

/* ------------------------------------------------------------------ statistics */

export type SdKind = 'population' | 'sample';

export interface ExactStats {
  n: number;
  /** sum of raw marks (hundredths) and sum of their squares: exact integers */
  sum: bigint;
  sumSq: bigint;
  sdKind: SdKind;
  /** mean / SD as doubles, in the unit of the inputs (hundredths): for display, never for decisions */
  mean: number;
  sd: number;
  /** exact mean (hundredths) and exact variance (hundredths squared) */
  meanRat: Rational;
  varRat: Rational;
  /** which of mean/sd came from a spec override instead of the data */
  overridden: { mean: boolean; sd: boolean };
}

function finishStats(n: number, sum: bigint, sumSq: bigint, sdKind: SdKind, meanRat: Rational, varRat: Rational, overridden = { mean: false, sd: false }): ExactStats {
  return { n, sum, sumSq, sdKind, mean: ratToNumber(meanRat), sd: Math.sqrt(ratToNumber(varRat, 12)), meanRat, varRat, overridden };
}

/** Stats from the exact sums (this is what the service aggregates in SQL: count, sum, sum of squares). */
export function statsFromSums(n: number, sum: bigint, sumSq: bigint, sdKind: SdKind = 'population'): ExactStats {
  if (n <= 0) return finishStats(0, 0n, 0n, sdKind, rational(0), rational(0));
  const bn = BigInt(n);
  const spread = bn * sumSq - sum * sum; // n^2 * population variance, always >= 0
  if (spread < 0n) throw new RangeError('inconsistent sums (n*Q < S^2)');
  const denom = sdKind === 'population' ? bn * bn : bn * (bn - 1n);
  const varRat = denom === 0n ? rational(0) : rational(spread, denom); // sample SD of one mark is undefined => 0
  return finishStats(n, sum, sumSq, sdKind, rational(sum, bn), varRat);
}

/** Mean and SD of raw marks in hundredths (population SD unless `sample`). */
export function computeStats(rawX100: readonly number[], sdKind: SdKind = 'population'): ExactStats {
  let sum = 0n;
  let sumSq = 0n;
  for (const raw of rawX100) {
    if (!Number.isInteger(raw)) throw new RangeError(`mark ${raw} is not an integer number of hundredths`);
    const b = BigInt(raw);
    sum += b;
    sumSq += b * b;
  }
  return statsFromSums(rawX100.length, sum, sumSq, sdKind);
}

/** Replaces a shift's mean and/or SD (given in MARKS) by the board's pinned values. */
export function applyOverride(stats: ExactStats, o: { mean?: number; sd?: number }): ExactStats {
  let meanRat = stats.meanRat;
  let varRat = stats.varRat;
  if (o.mean !== undefined) meanRat = ratMul(ratFromDecimal(o.mean), rational(100));
  if (o.sd !== undefined) {
    if (o.sd < 0) throw new RangeError('override sd must be >= 0');
    const sd100 = ratMul(ratFromDecimal(o.sd), rational(100));
    varRat = ratMul(sd100, sd100);
  }
  return finishStats(stats.n, stats.sum, stats.sumSq, stats.sdKind, meanRat, varRat, {
    mean: o.mean !== undefined || stats.overridden.mean,
    sd: o.sd !== undefined || stats.overridden.sd,
  });
}

/* ------------------------------------------------------------------ the normalisation formula */

/**
 * floor(c + a * sqrt(rho)) for rational a, c and rho >= 0, decided exactly.
 * Slow path of {@link makeNormaliser}; also the reference for its fast path in the tests.
 */
export function floorAffineSqrt(a: Rational, rho: Rational, c: Rational): bigint {
  if (a.n === 0n || rho.n === 0n) return ratFloor(c);
  if (rho.n < 0n) throw new RangeError('rho must be >= 0');
  const sgn = a.n > 0n ? 1n : -1n;
  const m = ratMul(ratMul(a, a), rho); // (a * sqrt(rho))^2
  const digits = 60;
  const s = isqrt((m.n * 10n ** BigInt(2 * digits)) / m.d); // floor(sqrt(m) * 10^60)
  let k = ratFloor(ratAdd(c, rational(sgn * s, 10n ** BigInt(digits))));
  // value >= k  <=>  sgn * sqrt(m) >= k - c ; both sides squared when the signs allow it
  const geq = (kk: bigint): boolean => {
    const x = ratSub(rational(kk), c);
    if (sgn > 0n) return x.n <= 0n || ratCmp(m, ratMul(x, x)) >= 0;
    return x.n <= 0n && ratCmp(m, ratMul(x, x)) <= 0;
  };
  while (!geq(k)) k -= 1n;
  while (geq(k + 1n)) k += 1n;
  return k;
}

const SCALE_DIGITS = 40;
const SCALE = 10n ** BigInt(SCALE_DIGITS);

/**
 * Builds `rawX100 -> normalisedX100` for one shift. Use this for bulk work (parameters are prepared
 * once); {@link normalise} is the one-shot form. Result = integer hundredths.
 */
export function makeNormaliser(shift: ExactStats, overall: ExactStats, rounding = 2): (rawX100: number) => number {
  if (!Number.isInteger(rounding) || rounding < 0 || rounding > 2) throw new RangeError('rounding must be 0, 1 or 2 decimals');
  const g = 10n ** BigInt(2 - rounding); // granularity in hundredths
  const half = rational(1, 2);
  const muO = overall.meanRat;
  const constant = Number(ratFloor(ratAdd(ratDiv(muO, rational(g)), half)) * g); // overall mean, rounded half up
  if (shift.n === 0 || shift.varRat.n === 0n || overall.varRat.n === 0n) return () => constant;

  const rho = ratDiv(overall.varRat, shift.varRat);
  const t = isqrt((rho.n * SCALE * SCALE) / rho.d); // floor(sqrt(rho) * 10^40): sqrt(rho) in [t/S, (t+1)/S)
  const muS = shift.meanRat;
  const c = ratAdd(ratDiv(muO, rational(g)), half); // value + 1/2, in units of g
  // unreduced integer fractions for the hot path: a = an/ad, c = cn/cd
  const ad = muS.d * g;
  const cn = c.n;
  const cd = c.d;
  const lcmDen = cd * ad * SCALE;
  const baseC = cn * ad * SCALE; // c scaled to the common denominator
  const tLo = t;
  const tHi = t + 1n;

  return (rawX100: number): number => {
    const an = BigInt(rawX100) * muS.d - muS.n; // (raw - mean_s) * d_s, divided by (d_s * g)
    if (an === 0n) return Number(ratFloor(c) * g);
    // value in [lo, hi] (a >= 0) or [hi', lo'] (a < 0), as numerators over lcmDen
    const v1 = baseC + an * tLo * cd;
    const v2 = baseC + an * tHi * cd;
    const lo = v1 < v2 ? v1 : v2;
    const hi = v1 < v2 ? v2 : v1;
    const fl = floorDiv(lo, lcmDen);
    if (hi < (fl + 1n) * lcmDen) return Number(fl * g);
    // the bracket straddles an integer: decide exactly
    return Number(floorAffineSqrt(rational(an, ad), rho, c) * g);
  };
}

/** normalised = (raw - shift mean) / shift SD * overall SD + overall mean, exact, half up, in hundredths. */
export function normalise(rawX100: number, shiftStats: ExactStats, overallStats: ExactStats, rounding = 2): number {
  return makeNormaliser(shiftStats, overallStats, rounding)(rawX100);
}

/* ------------------------------------------------------------------ specification (versioned data) */

export interface NormSpec {
  method: 'zscore-v1';
  sd: SdKind;
  rounding: 0 | 1 | 2;
  /** per shift id ("1".."9"): pinned mean / SD in MARKS */
  overrides: Record<string, { mean?: number; sd?: number }>;
}

export const DEFAULT_NORM_SPEC: NormSpec = Object.freeze({ method: 'zscore-v1', sd: 'population', rounding: 2, overrides: {} }) as NormSpec;

/** Validates and completes (defaults) a normalisation spec. */
export function parseNormSpec(input: unknown): { ok: true; spec: NormSpec } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, errors: ['spec must be an object'] };
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['method', 'sd', 'rounding', 'overrides'].includes(k)) errors.push(`unknown field "${k}"`);
  const method = o.method ?? 'zscore-v1';
  if (method !== 'zscore-v1') errors.push('method must be "zscore-v1"');
  const sd = o.sd ?? 'population';
  if (sd !== 'population' && sd !== 'sample') errors.push('sd must be "population" or "sample"');
  const rounding = o.rounding ?? 2;
  if (rounding !== 0 && rounding !== 1 && rounding !== 2) errors.push('rounding must be 0, 1 or 2 (decimals of a mark)');
  const overrides: NormSpec['overrides'] = {};
  const rawOv = o.overrides ?? {};
  if (typeof rawOv !== 'object' || rawOv === null || Array.isArray(rawOv)) errors.push('overrides must be an object keyed by shift');
  else {
    for (const [shift, v] of Object.entries(rawOv as Record<string, unknown>)) {
      if (!/^[1-9]$/.test(shift)) {
        errors.push(`overrides: "${shift}" is not a shift id (1-9)`);
        continue;
      }
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        errors.push(`overrides.${shift} must be an object {mean?, sd?}`);
        continue;
      }
      const ov = v as Record<string, unknown>;
      const entry: { mean?: number; sd?: number } = {};
      for (const k of Object.keys(ov)) if (k !== 'mean' && k !== 'sd') errors.push(`overrides.${shift}: unknown field "${k}"`);
      if (ov.mean !== undefined) {
        if (typeof ov.mean !== 'number' || !Number.isFinite(ov.mean)) errors.push(`overrides.${shift}.mean must be a finite number of marks`);
        else entry.mean = ov.mean;
      }
      if (ov.sd !== undefined) {
        if (typeof ov.sd !== 'number' || !Number.isFinite(ov.sd) || ov.sd < 0) errors.push(`overrides.${shift}.sd must be a finite number of marks >= 0`);
        else entry.sd = ov.sd;
      }
      if (entry.mean === undefined && entry.sd === undefined) errors.push(`overrides.${shift} pins neither mean nor sd`);
      overrides[shift] = entry;
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, spec: { method: 'zscore-v1', sd: sd as SdKind, rounding: rounding as 0 | 1 | 2, overrides } };
}

/* ------------------------------------------------------------------ a whole run */

export interface ShiftSums {
  n: number;
  sum: bigint;
  sumSq: bigint;
}

export interface ResolvedStats {
  overall: ExactStats;
  shifts: Record<string, ExactStats>;
}

/**
 * Overall and per-shift statistics from the exact per-shift sums, with the spec's pinned values applied
 * to the shifts. The overall population is every eligible sheet of every shift (data only, never pinned).
 */
export function resolveStats(byShift: Record<string, ShiftSums>, spec: NormSpec): ResolvedStats {
  let n = 0;
  let sum = 0n;
  let sumSq = 0n;
  for (const s of Object.values(byShift)) {
    n += s.n;
    sum += s.sum;
    sumSq += s.sumSq;
  }
  const overall = statsFromSums(n, sum, sumSq, spec.sd);
  const shifts: Record<string, ExactStats> = {};
  for (const [shift, s] of Object.entries(byShift)) {
    let st = statsFromSums(s.n, s.sum, s.sumSq, spec.sd);
    const ov = spec.overrides[shift];
    if (ov) st = applyOverride(st, ov);
    shifts[shift] = st;
  }
  return { overall, shifts };
}

export interface NormInput {
  sheetId: string;
  shift: number;
  rawX100: number;
}
export interface NormMark extends NormInput {
  normalisedX100: number;
}

/** Reference implementation of a whole normalisation run in memory (tests, oracles, small exams). */
export function normaliseAll(inputs: readonly NormInput[], spec: NormSpec = DEFAULT_NORM_SPEC): { stats: ResolvedStats; marks: NormMark[] } {
  const acc: Record<string, { raws: number[] }> = {};
  for (const i of inputs) (acc[String(i.shift)] ??= { raws: [] }).raws.push(i.rawX100);
  const byShift: Record<string, ShiftSums> = {};
  for (const [shift, v] of Object.entries(acc)) {
    const st = computeStats(v.raws, spec.sd);
    byShift[shift] = { n: st.n, sum: st.sum, sumSq: st.sumSq };
  }
  const stats = resolveStats(byShift, spec);
  const fns = new Map<string, (r: number) => number>();
  const marks = inputs.map((i) => {
    const key = String(i.shift);
    let fn = fns.get(key);
    if (!fn) {
      fn = makeNormaliser(stats.shifts[key]!, stats.overall, spec.rounding);
      fns.set(key, fn);
    }
    return { ...i, normalisedX100: fn(i.rawX100) };
  });
  return { stats, marks };
}

/* ------------------------------------------------------------------ stats <-> JSON (stored on norm runs) */

export interface StatsJson {
  n: number;
  sum: string;
  sumSq: string;
  /** marks (not hundredths) */
  mean: number;
  sd: number;
  overridden?: { mean: boolean; sd: boolean };
}

export function statsToJson(s: ExactStats): StatsJson {
  return { n: s.n, sum: s.sum.toString(), sumSq: s.sumSq.toString(), mean: s.mean / 100, sd: s.sd / 100, overridden: s.overridden };
}

/** Exact sums of a stored run (what is needed to recompute it). */
export function sumsFromJson(j: Pick<StatsJson, 'n' | 'sum' | 'sumSq'>): ShiftSums {
  return { n: j.n, sum: BigInt(j.sum), sumSq: BigInt(j.sumSq) };
}

/* ------------------------------------------------------------------ input digest */

export interface DigestRow {
  sheetId: string;
  shift: number;
  rawX100: number;
}

export const digestLine = (r: DigestRow): string => `${r.sheetId}:${r.shift}:${r.rawX100}`;

/**
 * Digest of what a normalisation run consumed: sha256 over the lines `sheetId:shift:rawX100` ordered by
 * sheet id (byte order). Same eligible sheets + same raw marks => same digest, in any arrival order.
 * The scoring service computes the same value in SQL
 * (`string_agg(sheet_id || ':' || shift || ':' || raw_x100, E'\n' ORDER BY sheet_id COLLATE "C")`);
 * sheet ids are ASCII (uuids), for which UTF-16 and byte order agree.
 */
export function inputDigest(rows: readonly DigestRow[]): string {
  const lines = rows.map((r) => ({ id: r.sheetId, line: digestLine(r) }));
  lines.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return createHash('sha256').update(lines.map((l) => l.line).join('\n')).digest('hex');
}
