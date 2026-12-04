import type { SdKind } from '@ph/domain';

/* =============================================================================================
 * Independent reference. Deliberately shares NO code with libs/domain/src/normalisation.ts:
 * its own gcd, rationals, square root (binary search) and rounding. Strategy:
 *   - variances/means as exact rationals;
 *   - rho = var_overall / var_shift. When rho is a rational square, sqrt(rho) is rational and the whole
 *     value is an exact rational (ties are decided exactly);
 *   - otherwise sqrt(rho) is irrational, the value can never sit exactly on a rounding boundary, and a
 *     100-digit fixed-point square root is more than enough.
 * ========================================================================================== */
type Q = { n: bigint; d: bigint };
const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
};
const q = (n: bigint, d: bigint = 1n): Q => {
  if (d < 0n) [n, d] = [-n, -d];
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
};
const qadd = (a: Q, b: Q) => q(a.n * b.d + b.n * a.d, a.d * b.d);
const qsub = (a: Q, b: Q) => q(a.n * b.d - b.n * a.d, a.d * b.d);
const qmul = (a: Q, b: Q) => q(a.n * b.n, a.d * b.d);
const qdiv = (a: Q, b: Q) => q(a.n * b.d, a.d * b.n);
const fdiv = (a: bigint, b: bigint): bigint => {
  // floor division, b > 0
  let r = a / b;
  if (a % b < 0n) r -= 1n;
  return r;
};
function refSqrt(n: bigint): bigint {
  // binary search, independent of the domain's Newton iteration
  if (n < 2n) return n;
  let lo = 1n;
  let hi = 1n << BigInt(Math.ceil(n.toString(2).length / 2) + 1);
  while (lo < hi) {
    const mid = (lo + hi + 1n) >> 1n;
    if (mid * mid <= n) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}
function refDecimal(x: number): Q {
  // parse the printed decimal (no exponents in the ranges the tests use)
  const s = x.toString();
  if (/e/i.test(s)) throw new Error(`unexpected exponent form ${s}`);
  const neg = s.startsWith('-');
  const [i, f = ''] = s.replace('-', '').split('.');
  const n = BigInt(i! + f);
  return q(neg ? -n : n, 10n ** BigInt(f.length));
}

export interface RefOpts {
  sd: SdKind;
  rounding: 0 | 1 | 2;
  overrides: Record<string, { mean?: number; sd?: number }>;
}
export interface RefOut {
  values: number[];
  ties: number;
  /** exact ties whose exact value is below zero (-50.5 style) */
  negativeTies: number;
}

export function refNormalise(pop: Array<{ shift: number; raw: number }>, o: RefOpts): RefOut {
  const agg = (rows: number[]) => {
    const n = BigInt(rows.length);
    const S = rows.reduce((a, r) => a + BigInt(r), 0n);
    const Qs = rows.reduce((a, r) => a + BigInt(r) * BigInt(r), 0n);
    const mean = n === 0n ? q(0n) : q(S, n);
    const spread = n * Qs - S * S;
    const denom = o.sd === 'population' ? n * n : n * (n - 1n);
    const variance = n === 0n || denom === 0n ? q(0n) : q(spread, denom);
    return { n, mean, variance };
  };
  const all = agg(pop.map((p) => p.raw));
  const g = 10n ** BigInt(2 - o.rounding);
  const half = q(1n, 2n);
  const out: number[] = [];
  let ties = 0;
  let negativeTies = 0;
  const byShift = new Map<number, ReturnType<typeof agg>>();
  for (const s of new Set(pop.map((p) => p.shift))) {
    let a = agg(pop.filter((p) => p.shift === s).map((p) => p.raw));
    const ov = o.overrides[String(s)];
    if (ov?.mean !== undefined) a = { ...a, mean: qmul(refDecimal(ov.mean), q(100n)) };
    if (ov?.sd !== undefined) {
      const sd100 = qmul(refDecimal(ov.sd), q(100n));
      a = { ...a, variance: qmul(sd100, sd100) };
    }
    byShift.set(s, a);
  }
  // sqrt(rho) once per shift (it does not depend on the candidate)
  const tOf = new Map<number, { t: Q; exact: boolean } | null>();
  for (const [shift, s] of byShift) {
    if (s.variance.n === 0n || all.variance.n === 0n) {
      tOf.set(shift, null);
      continue;
    }
    const rho = qdiv(all.variance, s.variance);
    const rn = refSqrt(rho.n);
    const rd = refSqrt(rho.d);
    if (rn * rn === rho.n && rd * rd === rho.d) tOf.set(shift, { t: q(rn, rd), exact: true });
    else {
      const P = 10n ** 100n;
      tOf.set(shift, { t: q(refSqrt((rho.n * P * P) / rho.d), P), exact: false });
    }
  }
  // per candidate: unreduced integer fractions (no gcd in the hot loop)
  //   value = dev * t + mean_all,   dev = (raw*md - mn)/md,   t = tn/td,   mean_all = on/od
  //   w     = value/g + 1/2         (floor(w) is the half-up rounding in granules of g hundredths)
  const meanAll = all.mean;
  for (const p of pop) {
    const s = byShift.get(p.shift)!;
    const tt = tOf.get(p.shift);
    let num: bigint; // w = num / den
    let den: bigint;
    let exact = true;
    const dev = (): { n: bigint; d: bigint } => ({ n: BigInt(p.raw) * s.mean.d - s.mean.n, d: s.mean.d });
    if (!tt || dev().n === 0n) {
      // value = mean_all
      num = 2n * meanAll.n + meanAll.d * g;
      den = 2n * meanAll.d * g;
    } else {
      exact = tt.exact;
      const d = dev();
      const valueNum = d.n * tt.t.n * meanAll.d + meanAll.n * d.d * tt.t.d;
      const valueDen = d.d * tt.t.d * meanAll.d;
      num = 2n * valueNum + valueDen * g;
      den = 2n * valueDen * g;
    }
    if (exact && num % den === 0n) {
      // w = value/g + 1/2 is an integer <=> value/g has fractional part exactly 1/2
      ties++;
      if (num * 2n < den) negativeTies++; // w < 1/2  <=>  value < 0
    }
    out.push(Number(fdiv(num, den) * g));
  }
  return { values: out, ties, negativeTies };
}

