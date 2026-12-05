import { createHash } from 'node:crypto';
import { EXAM_FACTS } from '@ph/contracts';
import { CORRUPT_KINDS, DEGRADES, corruptPng, encodeSheet } from '@ph/domain';
import type { CorruptKind, Degrade } from '@ph/domain';

/**
 * Deterministic generation of what a scanning hub uploads, and of the ground truth about it. Pure (no I/O):
 * the scan-hub simulator renders and uploads the sheets, the scenario runner imports the same function to
 * know the expected answers, and tests use it as an oracle. The same (examId, seed, roll) always yields the
 * same sheet, no matter which other rolls are in the batch, so subsets, shuffles and re-runs agree.
 */

export type SheetKind = 'OK' | 'UNREADABLE' | 'CORRUPT' | 'ABSENT';

export interface SheetSpec {
  rollNo: string;
  shift: number;
  /** the candidate's answers (what a correct reading, or a human, must produce) */
  responses: string;
  /** a machine-unreadable scan (blur / noise / skew / faint ink): the sheet is fine for a human */
  degrade?: Degrade;
  /** replace the image with damaged bytes (truncated, bad CRC, garbage...): `true` lets the generator pick a kind */
  corrupt?: boolean | CorruptKind;
}

export interface ExpectedSheet {
  rollNo: string;
  shift: number;
  responses: string;
  kind: SheetKind;
  degrade?: Degrade;
  corrupt?: CorruptKind;
}

export interface BatchPlan {
  examId: string;
  seed: string;
  /** what the hub uploads (candidates generated as ABSENT have no sheet unless includeAbsentSheets) */
  sheets: SheetSpec[];
  /** ground truth per roll, including the absent ones */
  expected: Record<string, ExpectedSheet>;
  rolls: { ok: string[]; unreadable: string[]; corrupt: string[]; absent: string[] };
}

export interface BuildSheetBatchOptions {
  examId: string;
  /** plain roll numbers, or {rollNo, shift} when the allocation's shift is known (preferred: the paper must match the seat) */
  rollNos: Array<string | { rollNo: string; shift: number }>;
  seed?: string;
  questions?: number;
  /** shift for rolls given as plain strings (default: 1 + (roll number - 1) mod 3) */
  shiftOf?: (rollNo: string, index: number) => number;
  /** fraction of the rolls whose scan the machine cannot read (exact count = round(rate * n), chosen deterministically) */
  unreadableRate?: number;
  /** fraction of the rolls whose image is damaged */
  corruptRate?: number;
  /** fraction of the candidates who were absent (no sheet, unless includeAbsentSheets) */
  absentRate?: number;
  /** explicit absent roll numbers (in addition to absentRate) */
  absentRolls?: string[];
  /** upload a sheet for absent candidates as well (scenario: a sheet for somebody marked absent is flagged, not scored) */
  includeAbsentSheets?: boolean;
  /** exact counts override the rates */
  unreadableCount?: number;
  corruptCount?: number;
  absentCount?: number;
  blankRate?: number;
  multiMarkRate?: number;
  degradeModes?: Degrade[];
  corruptKinds?: CorruptKind[];
}

const h32 = (s: string): number => createHash('sha256').update(s).digest().readUInt32BE(0);

/** mulberry32 seeded from a string: independent per (seed, exam, roll) */
function rng(seed: string): () => number {
  let s = h32(seed);
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const defaultShiftOf = (rollNo: string): number => {
  const n = Number(rollNo.replace(/\D/g, '')) || 1;
  return 1 + ((n - 1) % EXAM_FACTS.shifts);
};

/** Candidate answers: mostly A-D, some blanks and multi-marks, like a real answer sheet. */
export function answersFor(examId: string, seed: string, rollNo: string, questions = EXAM_FACTS.questionsPerShift, blankRate = 0.06, multiMarkRate = 0.03): string {
  const r = rng(`${seed}:${examId}:${rollNo}:answers`);
  const out: string[] = [];
  for (let q = 0; q < questions; q++) {
    const x = r();
    out.push(x < blankRate ? '-' : x < blankRate + multiMarkRate ? '*' : 'ABCD'[Math.floor(r() * 4)]!);
  }
  return out.join('');
}

export function buildSheetBatch(o: BuildSheetBatchOptions): BatchPlan {
  const seed = o.seed ?? 'scan-hub';
  const entries = o.rollNos.map((r, i) => {
    const rollNo = typeof r === 'string' ? r : r.rollNo;
    const shift = typeof r === 'string' ? (o.shiftOf ? o.shiftOf(rollNo, i) : defaultShiftOf(rollNo)) : r.shift;
    return { rollNo, shift };
  });
  const n = entries.length;
  // Rank by one deterministic hash per roll, with the roll number as the tie-breaker.
  const ranked = (kind: string, count: number, excluded: (roll: string) => boolean) => {
    if (count === 0) return [];
    return entries
      .filter(({ rollNo }) => !excluded(rollNo))
      .map(({ rollNo }) => ({ rollNo, order: h32(`${seed}:${o.examId}:${kind}:${rollNo}`) }))
      .sort((a, b) => a.order - b.order || (a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0))
      .slice(0, count)
      .map(({ rollNo }) => rollNo);
  };
  const take = (count: number | undefined, rate: number | undefined) => Math.max(0, Math.min(n, count ?? Math.round((rate ?? 0) * n)));

  const absent = new Set<string>(o.absentRolls ?? []);
  for (const rollNo of ranked('absent', take(o.absentCount, o.absentRate), () => false)) absent.add(rollNo);
  const unreadable = new Set(ranked('unreadable', take(o.unreadableCount, o.unreadableRate), (rollNo) => absent.has(rollNo)));
  const corrupt = new Set(ranked('corrupt', take(o.corruptCount, o.corruptRate), (rollNo) => absent.has(rollNo) || unreadable.has(rollNo)));

  const questions = o.questions ?? EXAM_FACTS.questionsPerShift;
  const modes = o.degradeModes?.filter((d) => d !== 'none') ?? DEGRADES.filter((d) => d !== 'none');
  const kinds = o.corruptKinds ?? CORRUPT_KINDS.filter((k) => k !== 'empty'); // an empty file cannot even be declared (size >= 1)
  const expected: Record<string, ExpectedSheet> = {};
  const sheets: SheetSpec[] = [];
  const plan: BatchPlan['rolls'] = { ok: [], unreadable: [], corrupt: [], absent: [] };

  for (const e of entries) {
    const responses = answersFor(o.examId, seed, e.rollNo, questions, o.blankRate, o.multiMarkRate);
    const kind: SheetKind = absent.has(e.rollNo) ? 'ABSENT' : unreadable.has(e.rollNo) ? 'UNREADABLE' : corrupt.has(e.rollNo) ? 'CORRUPT' : 'OK';
    const spec: SheetSpec = { rollNo: e.rollNo, shift: e.shift, responses };
    const exp: ExpectedSheet = { rollNo: e.rollNo, shift: e.shift, responses, kind };
    if (kind === 'UNREADABLE' || kind === 'CORRUPT') {
      const pick = rng(`${seed}:${o.examId}:${e.rollNo}:kind`)();
      if (kind === 'UNREADABLE') spec.degrade = exp.degrade = modes[Math.floor(pick * modes.length)]!;
      else spec.corrupt = exp.corrupt = kinds[Math.floor(pick * kinds.length)]!;
    }
    expected[e.rollNo] = exp;
    plan[kind === 'OK' ? 'ok' : (kind.toLowerCase() as 'unreadable' | 'corrupt' | 'absent')].push(e.rollNo);
    if (kind !== 'ABSENT' || o.includeAbsentSheets) sheets.push(spec);
  }
  return { examId: o.examId, seed, sheets, expected, rolls: plan };
}

/** The bytes a hub would upload for a sheet (deterministic). */
export function renderSheet(spec: SheetSpec, seed = 'scan-hub'): Buffer {
  const png = encodeSheet({ rollNo: spec.rollNo, shift: spec.shift, responses: spec.responses, degrade: spec.degrade });
  if (!spec.corrupt) return png;
  const kind: CorruptKind = spec.corrupt === true ? 'truncate' : spec.corrupt;
  return corruptPng(png, kind, h32(`${seed}:${spec.rollNo}`));
}

/** The clean rescan a hub would send for a damaged or unreadable sheet. */
export const rescanOf = (spec: SheetSpec): SheetSpec => ({ rollNo: spec.rollNo, shift: spec.shift, responses: spec.responses });

export const sha256Hex = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
