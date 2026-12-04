import type { AllocApplicant, AllocSlot } from '@ph/domain';

/** Small seeded PRNG so unit tests need not load the kernel. */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const dcode = (i: number): string => `D${String(i).padStart(2, '0')}`;
export const ccode = (i: number): string => `C-${String(i).padStart(3, '0')}`;

export interface BoardSpec {
  districts: number;
  centresPerDistrict: number;
  shifts?: number[];
  seats: number | ((centreNo: number, shift: number) => number);
  ground?: number | ((seats: number) => number);
  scribe?: number | ((seats: number) => number);
}

/** Regular board: centre numbers run 1..districts*centresPerDistrict, district of centre n = ((n-1) % districts)+1. */
export function makeBoard(spec: BoardSpec): AllocSlot[] {
  const shifts = spec.shifts ?? [1, 2, 3];
  const out: AllocSlot[] = [];
  const total = spec.districts * spec.centresPerDistrict;
  for (let n = 1; n <= total; n++) {
    for (const shift of shifts) {
      const capacity = typeof spec.seats === 'number' ? spec.seats : spec.seats(n, shift);
      const g = typeof spec.ground === 'function' ? spec.ground(capacity) : (spec.ground ?? 0);
      const s = typeof spec.scribe === 'function' ? spec.scribe(capacity) : (spec.scribe ?? 0);
      out.push({ centreId: ccode(n), shift, district: dcode(((n - 1) % spec.districts) + 1), capacity, groundCapacity: Math.min(g, capacity), scribeCapacity: Math.min(s, capacity) });
    }
  }
  return out;
}

export interface ApplicantSpec {
  n: number;
  districts: number;
  rng: () => number;
  groundRate?: number;
  scribeRate?: number;
  /** most applicants prefer the first districts: skew > 0 concentrates demand */
  skew?: number;
  prefsMax?: number;
  base?: number;
  /** milliseconds between applications (0 creates many ties on submittedAt) */
  gapMs?: number;
}

export function makeApplicants(spec: ApplicantSpec): AllocApplicant[] {
  const { rng } = spec;
  const out: AllocApplicant[] = [];
  const base = spec.base ?? Date.parse('2026-11-01T04:30:00Z');
  const pickDistrict = (): string => {
    const r = Math.pow(rng(), 1 + (spec.skew ?? 0));
    return dcode(1 + Math.floor(r * spec.districts));
  };
  for (let i = 1; i <= spec.n; i++) {
    const k = 1 + Math.floor(rng() * (spec.prefsMax ?? 3));
    const prefs: string[] = [];
    for (let t = 0; t < k * 3 && prefs.length < k; t++) {
      const d = pickDistrict();
      if (!prefs.includes(d)) prefs.push(d);
    }
    out.push({
      candidateId: `cand-${String(i).padStart(7, '0')}`,
      rollNo: `SG26${String(i).padStart(6, '0')}`,
      submittedAt: new Date(base + Math.floor(rng() * (spec.gapMs ?? 5000)) + i * (spec.gapMs ?? 5000)).toISOString(),
      prefs,
      groundFloor: rng() < (spec.groundRate ?? 0),
      scribe: rng() < (spec.scribeRate ?? 0),
    });
  }
  return out;
}

export function shuffled<T>(arr: readonly T[], rng: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
