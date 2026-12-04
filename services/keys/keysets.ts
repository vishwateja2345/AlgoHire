import { Rng } from '@ph/kernel';
import { DROPPED, canonicalKeyEntry, validateKeyEntry } from '@ph/domain';

/** A full answer key of every shift of one version: shift -> answers[q-1] ("B", "AC" or "!"). */
export type KeySnapshot = Map<number, string[]>;

export interface ExamShape {
  shifts: number[];
  questionsPerShift: number;
  options: string[];
}

export interface KeyChangeInput {
  shift: number;
  q: number;
  answers?: string;
  drop?: boolean;
}

export interface KeyDelta {
  shift: number;
  q: number;
  before: string;
  after: string;
}

/** A request the client can fix (becomes HTTP 400 with the list of problems). */
export class KeyInputError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.slice(0, 3).join('; ') + (problems.length > 3 ? ` (+${problems.length - 3} more)` : ''));
  }
}

export const snapshotToRecord = (s: KeySnapshot): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const shift of [...s.keys()].sort((a, b) => a - b)) out[String(shift)] = s.get(shift)!;
  return out;
};

export function cloneSnapshot(s: KeySnapshot): KeySnapshot {
  return new Map([...s].map(([k, v]) => [k, [...v]]));
}

/** Validates a full set of keys (every shift, every question, legal options) and returns the canonical snapshot. */
export function parseFullSet(shifts: Record<string, string[]>, exam: ExamShape): KeySnapshot {
  const problems: string[] = [];
  const out: KeySnapshot = new Map();
  const want = new Set(exam.shifts.map(String));
  for (const k of Object.keys(shifts)) if (!want.has(k)) problems.push(`shift "${k}" is not a shift of this exam (${exam.shifts.join(',')})`);
  for (const shift of exam.shifts) {
    const entries = shifts[String(shift)];
    if (!entries) {
      problems.push(`shift ${shift} is missing: a key version covers ALL shifts`);
      continue;
    }
    if (entries.length !== exam.questionsPerShift) {
      problems.push(`shift ${shift}: expected ${exam.questionsPerShift} entries, got ${entries.length}`);
      continue;
    }
    const canon: string[] = [];
    entries.forEach((raw, i) => {
      const err = validateKeyEntry(raw, exam.options);
      if (err) problems.push(`shift ${shift} Q${i + 1}: ${err}`);
      else canon.push(canonicalKeyEntry(raw));
    });
    out.set(shift, canon);
  }
  if (problems.length) throw new KeyInputError(problems);
  return out;
}

/** Applies point changes (a new answer, extra accepted answers, or a dropped question) to a copy of `base`. */
export function applyChanges(base: KeySnapshot, changes: KeyChangeInput[], exam: ExamShape): KeySnapshot {
  const problems: string[] = [];
  const next = cloneSnapshot(base);
  const seen = new Set<string>();
  for (const c of changes) {
    const where = `change shift ${c.shift} Q${c.q}`;
    const row = next.get(c.shift);
    if (!row) {
      problems.push(`${where}: unknown shift`);
      continue;
    }
    if (!Number.isInteger(c.q) || c.q < 1 || c.q > exam.questionsPerShift) {
      problems.push(`${where}: question out of range 1..${exam.questionsPerShift}`);
      continue;
    }
    if ((c.answers === undefined) === (c.drop !== true)) {
      problems.push(`${where}: give exactly one of "answers" or "drop": true`);
      continue;
    }
    const dedupe = `${c.shift}:${c.q}`;
    if (seen.has(dedupe)) {
      problems.push(`${where}: listed twice`);
      continue;
    }
    seen.add(dedupe);
    if (c.drop === true) row[c.q - 1] = DROPPED;
    else {
      const err = validateKeyEntry(c.answers!, exam.options);
      if (err) problems.push(`${where}: ${err}`);
      else row[c.q - 1] = canonicalKeyEntry(c.answers!);
    }
  }
  if (problems.length) throw new KeyInputError(problems);
  return next;
}

/** Entries that differ between two snapshots of the same exam (ordered by shift, question). */
export function diffSnapshots(prev: KeySnapshot, next: KeySnapshot): KeyDelta[] {
  const out: KeyDelta[] = [];
  for (const shift of [...next.keys()].sort((a, b) => a - b)) {
    const a = prev.get(shift);
    const b = next.get(shift)!;
    if (!a) continue;
    for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) out.push({ shift, q: i + 1, before: a[i]!, after: b[i]! });
  }
  return out;
}

/** Deterministic provisional key for demos and scenarios: ~4% of the questions accept two answers. */
export function generateDemoKey(seed: string, exam: ExamShape): KeySnapshot {
  const rng = new Rng(`demo-key:${seed}`);
  const out: KeySnapshot = new Map();
  for (const shift of exam.shifts) {
    const row: string[] = [];
    for (let q = 1; q <= exam.questionsPerShift; q++) {
      const first = rng.pick(exam.options);
      if (rng.chance(0.04)) {
        const others = exam.options.filter((o) => o !== first);
        row.push(canonicalKeyEntry(first + rng.pick(others)));
      } else row.push(first);
    }
    out.set(shift, row);
  }
  return out;
}

/** Sentence stored with a decision and sent to the candidate ("Q17 key changed from B to C in version 2"). */
export function decisionNote(q: number, before: string, after: string, version: number): string {
  const shown = (a: string) => (a === DROPPED ? 'dropped' : a);
  if (before === after) return `Q${q} key unchanged (${shown(after)}) in version ${version}`;
  if (after === DROPPED) return `Q${q} was dropped in version ${version} (key was ${before})`;
  return `Q${q} key changed from ${shown(before)} to ${after} in version ${version}`;
}
