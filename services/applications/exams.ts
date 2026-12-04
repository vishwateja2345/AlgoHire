import { randomBytes } from 'node:crypto';
import { conflict, emit, notFound, withTx } from '@ph/kernel';
import type { Pool } from '@ph/kernel';
import type { Deps } from './deps';
import { validationError } from './errors';
import { buildExam, examCreatedPayload, slugify, windowState } from './exam';
import type { CreateExamInput, ExamConfig } from './exam';

export interface ExamRow {
  id: string;
  name: string;
  short_name: string;
  year: number;
  config: ExamConfig;
  created_at: Date;
}

// Exams are immutable (a database trigger refuses UPDATE/DELETE), so a cached row can never be stale.
const cache = new WeakMap<Pool, Map<string, ExamRow>>();
const COLUMNS = 'id, name, short_name, year, config, created_at';

export async function getExam(pool: Pool, examId: string): Promise<ExamRow | null> {
  let hits = cache.get(pool);
  if (!hits) cache.set(pool, (hits = new Map()));
  const hit = hits.get(examId);
  if (hit) return hit;
  const { rows } = await pool.query<ExamRow>(`select ${COLUMNS} from exams where id = $1`, [examId]);
  const row = rows[0];
  if (!row) return null;
  if (hits.size > 5_000) hits.clear();
  hits.set(examId, row);
  return row;
}

export async function requireExam(pool: Pool, examId: string): Promise<ExamRow> {
  const row = await getExam(pool, examId);
  if (!row) throw notFound(`exam ${examId} does not exist`, 'EXAM_NOT_FOUND');
  return row;
}

export async function listExams(pool: Pool, limit: number): Promise<ExamRow[]> {
  const { rows } = await pool.query<ExamRow>(`select ${COLUMNS} from exams order by created_at desc, id limit $1`, [limit]);
  return rows;
}

/** Public representation. `now` is the exam's own clock, so a client can render the window without trusting its own time. */
export function examView(row: ExamRow, nowMs: number) {
  const c = row.config;
  return {
    id: row.id,
    name: row.name,
    shortName: row.short_name,
    year: row.year,
    examDate: c.examDate,
    shifts: c.shifts,
    applicationOpensAt: c.applicationOpensAt,
    applicationClosesAt: c.applicationClosesAt,
    applicationStatus: windowState(c, nowMs),
    feePaise: c.feePaise,
    objectionFeePaise: c.objectionFeePaise,
    questionsPerShift: c.questionsPerShift,
    options: c.options,
    marking: c.marking,
    createdAt: row.created_at.toISOString(),
    now: new Date(nowMs).toISOString(),
  };
}

/**
 * Creates an exam cycle. The exam row, its roll counter and the `exam.created` event commit together; the event is the
 * first thing every other service learns about the exam. 409 when the id is taken (a retry of a successful create sees it).
 */
export async function createExam(d: Deps, input: CreateExamInput) {
  const suffix = randomBytes(3).toString('hex');
  const id = input.id ?? `${slugify(input.shortName) || 'exam'}-${suffix}`;
  const built = buildExam({ ...input, id }, d.clock.iso(id), suffix);
  if (!built.ok) throw validationError(built.issues, 'invalid exam definition');
  const exam = built.exam;
  const createdAt = await withTx(d.pool, async (tx) => {
    const ins = await tx.query<{ created_at: Date }>(
      `insert into exams (id, name, short_name, year, config) values ($1, $2, $3, $4, $5) on conflict (id) do nothing returning created_at`,
      [exam.id, exam.name, exam.shortName, exam.year, JSON.stringify(exam.config)],
    );
    if (ins.rowCount === 0) throw conflict(`exam ${exam.id} already exists`, 'EXAM_EXISTS', { id: exam.id });
    await tx.query(`insert into roll_counters (exam_id, next) values ($1, 1)`, [exam.id]);
    await emit(tx, { type: 'exam.created', examId: exam.id, payload: examCreatedPayload(exam) });
    return ins.rows[0]!.created_at;
  });
  const row: ExamRow = { id: exam.id, name: exam.name, short_name: exam.shortName, year: exam.year, config: exam.config, created_at: createdAt };
  return examView(row, d.clock.nowMs(exam.id));
}
