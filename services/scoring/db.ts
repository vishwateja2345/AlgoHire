import { EXAM_FACTS } from '@ph/contracts';
import type { Clock, Queryable } from '@ph/kernel';
import { DEFAULT_MARKING } from '@ph/domain';
import type { Marking } from '@ph/domain';

export interface Deps {
  clock: Clock;
}

export interface ExamFacts {
  marking: Marking;
  questionsPerShift: number;
  options: string[];
  shifts: number[];
}

/** Used until exam.created arrives (it may come late): the platform's fixed facts. */
export const DEFAULT_EXAM: ExamFacts = {
  marking: { ...DEFAULT_MARKING },
  questionsPerShift: EXAM_FACTS.questionsPerShift,
  options: EXAM_FACTS.options,
  shifts: Array.from({ length: EXAM_FACTS.shifts }, (_, i) => i + 1),
};

const examCache = new Map<string, { at: number; facts: ExamFacts }>();
const EXAM_TTL_MS = 5_000;

export async function loadExam(db: Queryable, examId: string, fresh = false): Promise<ExamFacts> {
  const hit = examCache.get(examId);
  if (!fresh && hit && Date.now() - hit.at < EXAM_TTL_MS) return hit.facts;
  const { rows } = await db.query(`select marking, questions_per_shift, options, shifts from exams where exam_id = $1`, [examId]);
  const r = rows[0];
  const facts: ExamFacts = r
    ? { marking: r.marking as Marking, questionsPerShift: r.questions_per_shift, options: r.options, shifts: [...r.shifts].sort((a: number, b: number) => a - b) }
    : DEFAULT_EXAM;
  examCache.set(examId, { at: Date.now(), facts });
  return facts;
}
export const forgetExam = (examId: string) => examCache.delete(examId);

/*
 * Ordering of "make a sheet scorable / change its content" versus "register a new key version":
 * sheet handlers take the SHARED lock, key registration the EXCLUSIVE one (both transaction-scoped).
 * So for every sheet and every new version V either the sheet change committed before V was registered
 * (and V's re-score run, planned after, sees it) or it starts after V is registered (and scores itself
 * against V inline). There is no window in which a sheet is neither in a run's plan nor scored inline.
 */
const keysLockName = (examId: string) => `scoring-keys:${examId}`;
export const lockKeysExclusive = (db: Queryable, examId: string) => db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [keysLockName(examId)]);
export const lockKeysShared = (db: Queryable, examId: string) => db.query(`select pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [keysLockName(examId)]);
/** Serialises creation of normalisation specs / runs of one exam (version numbers, in-flight dedupe). */
export const lockNorm = (db: Queryable, examId: string) => db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`scoring-norm:${examId}`]);

export type KeyArrays = Map<number, string[]>;

/**
 * Key versions are immutable (append-only tables), so a loaded version can be cached for the life of the
 * process: scoring a sheet never touches key_entries after the first sheet.
 */
class KeyCache {
  private readonly m = new Map<string, KeyArrays>();
  constructor(private readonly max = 64) {}

  async get(db: Queryable, examId: string, version: number): Promise<KeyArrays | null> {
    const k = `${examId}:${version}`;
    const hit = this.m.get(k);
    if (hit) return hit;
    const { rows } = await db.query(`select shift, q, answers from key_entries where exam_id = $1 and version = $2 order by shift, q`, [examId, version]);
    if (rows.length === 0) return null;
    const out: KeyArrays = new Map();
    for (const r of rows) {
      let row = out.get(r.shift);
      if (!row) out.set(r.shift, (row = []));
      row[r.q - 1] = r.answers;
    }
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value!);
    this.m.set(k, out);
    return out;
  }
  clear(): void {
    this.m.clear();
  }
}
export const keyCache = new KeyCache();

export const CHUNK_SIZE = () => Math.max(1, Number(process.env.RESCORE_CHUNK_SIZE ?? 1000));
