import { EXAM_FACTS } from '@ph/contracts';
import type { Queryable } from '@ph/kernel';
import type { KeySnapshot } from './keysets';

export interface ExamFacts {
  objectionFeePaise: number;
  questionsPerShift: number;
  options: string[];
  shifts: number[];
}

/** Used until exam.created arrives (that event may be late): the platform's fixed facts. */
export const DEFAULT_EXAM: ExamFacts = {
  objectionFeePaise: EXAM_FACTS.objectionFeePaise,
  questionsPerShift: EXAM_FACTS.questionsPerShift,
  options: EXAM_FACTS.options,
  shifts: Array.from({ length: EXAM_FACTS.shifts }, (_, i) => i + 1),
};

export async function loadExam(db: Queryable, examId: string): Promise<ExamFacts> {
  const { rows } = await db.query(`select objection_fee_paise, questions_per_shift, options, shifts from exams where exam_id = $1`, [examId]);
  const r = rows[0];
  if (!r) return DEFAULT_EXAM;
  return { objectionFeePaise: r.objection_fee_paise, questionsPerShift: r.questions_per_shift, options: r.options, shifts: [...r.shifts].sort((a: number, b: number) => a - b) };
}

/*
 * One advisory lock per exam serialises everything that changes "which version is the latest and which
 * objections are open": publishing a version, finalising, deciding (exclusive) versus filing a paid batch or
 * creating objections (shared, so they run in parallel with each other but never interleave with the above).
 * Without it a payment landing while a revised key is being published could leave a FILED objection that
 * nobody ever decides. Transaction-scoped: released at commit/rollback, also when the process is SIGKILLed.
 */
const lockKey = (examId: string) => `keys:${examId}`;
export const lockExamExclusive = (db: Queryable, examId: string) => db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockKey(examId)]);
export const lockExamShared = (db: Queryable, examId: string) => db.query(`select pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [lockKey(examId)]);
/** Serialises one candidate's objection submissions (the unique constraint stays the backstop). */
export const lockCandidate = (db: Queryable, examId: string, candidateId: string) =>
  db.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`keys-candidate:${examId}:${candidateId}`]);

export interface VersionRow {
  examId: string;
  version: number;
  status: 'PROVISIONAL' | 'REVISED';
  basedOn: number | null;
  reason: string;
  createdBy: string;
  publishedAt: Date;
  finalisedAt: Date | null;
  objectionDeadline: Date | null;
  shiftCount: number;
  questionCount: number;
  forced: boolean;
}

export const mapVersion = (r: Record<string, any>): VersionRow => ({
  examId: r.exam_id,
  version: r.version,
  status: r.status,
  basedOn: r.based_on,
  reason: r.reason,
  createdBy: r.created_by,
  publishedAt: r.published_at,
  finalisedAt: r.finalised_at,
  objectionDeadline: r.objection_deadline,
  shiftCount: r.shift_count,
  questionCount: r.question_count,
  forced: r.forced,
});

export async function latestVersion(db: Queryable, examId: string): Promise<VersionRow | null> {
  const { rows } = await db.query(`select * from key_versions where exam_id = $1 order by version desc limit 1`, [examId]);
  return rows[0] ? mapVersion(rows[0]) : null;
}

export async function getVersion(db: Queryable, examId: string, version: number): Promise<VersionRow | null> {
  const { rows } = await db.query(`select * from key_versions where exam_id = $1 and version = $2`, [examId, version]);
  return rows[0] ? mapVersion(rows[0]) : null;
}

export async function loadSnapshot(db: Queryable, examId: string, version: number): Promise<KeySnapshot> {
  const { rows } = await db.query(`select shift, q, answers from key_entries where exam_id = $1 and version = $2 order by shift, q`, [examId, version]);
  const out: KeySnapshot = new Map();
  for (const r of rows) {
    let row = out.get(r.shift);
    if (!row) out.set(r.shift, (row = []));
    row[r.q - 1] = r.answers;
  }
  return out;
}

/** The latest FINAL version, if any (finalisation of an older version stays on record after a forced newer one). */
export async function finalVersionNumber(db: Queryable, examId: string): Promise<number | null> {
  const { rows } = await db.query(`select max(version) as v from key_versions where exam_id = $1 and finalised_at is not null`, [examId]);
  return rows[0]?.v ?? null;
}
