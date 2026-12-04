import { sql } from 'drizzle-orm';
import { bigserial, boolean, check, foreignKey, index, integer, pgTable, primaryKey, smallint, text, timestamp, unique } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/*
 * Keys + objections. Every invariant that matters is enforced HERE, not only in code:
 *   - versions are a gap-free chain (PK + self FK + CHECK based_on = version - 1);
 *   - a version is a full snapshot: a deferred constraint trigger (drizzle/0001_guards.sql) checks that
 *     it holds exactly shifts x questions entries when the transaction commits;
 *   - published versions, their entries and their change lists are immutable (triggers);
 *   - an objection has one decision, ever: status can only move AWAITING_PAYMENT -> FILED -> UPHELD|REJECTED
 *     (trigger) and a decided objection cannot be touched again.
 */

/** Facts of the exam this service needs (from exam.created). Defaults apply until that event arrives. */
export const exams = pgTable('exams', {
  examId: text('exam_id').primaryKey(),
  name: text('name'),
  objectionFeePaise: integer('objection_fee_paise').notNull().default(10_000),
  questionsPerShift: integer('questions_per_shift').notNull().default(150),
  options: text('options').array().notNull(),
  shifts: integer('shifts').array().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const keyVersions = pgTable(
  'key_versions',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    basedOn: integer('based_on'),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
    finalisedAt: timestamp('finalised_at', { withTimezone: true }),
    objectionDeadline: timestamp('objection_deadline', { withTimezone: true }),
    shiftCount: smallint('shift_count').notNull(),
    questionCount: smallint('question_count').notNull(),
    /** published although the previous version was already final (the finalisation stays on record) */
    forced: boolean('forced').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.version] }),
    foreignKey({ columns: [t.examId, t.basedOn], foreignColumns: [t.examId, t.version], name: 'key_versions_based_on_fk' }),
    check('key_versions_status_ck', sql`${t.status} in ('PROVISIONAL', 'REVISED')`),
    check(
      'key_versions_chain_ck',
      sql`(${t.version} = 1 and ${t.basedOn} is null and ${t.status} = 'PROVISIONAL') or (${t.version} > 1 and ${t.basedOn} = ${t.version} - 1)`,
    ),
    check('key_versions_reason_ck', sql`length(btrim(${t.reason})) > 0`),
    check('key_versions_shape_ck', sql`${t.shiftCount} >= 1 and ${t.questionCount} >= 1`),
  ],
);

/** One row per (version, shift, question): the FULL snapshot of the key, so a version never depends on another. */
export const keyEntries = pgTable(
  'key_entries',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    shift: smallint('shift').notNull(),
    q: smallint('q').notNull(),
    /** "B", "AC" (any accepted) or "!" (dropped) */
    answers: text('answers').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.version, t.shift, t.q] }),
    foreignKey({ columns: [t.examId, t.version], foreignColumns: [keyVersions.examId, keyVersions.version], name: 'key_entries_version_fk' }),
    check('key_entries_q_ck', sql`${t.q} >= 1`),
    check('key_entries_shift_ck', sql`${t.shift} between 1 and 9`),
    check('key_entries_answers_ck', sql`${t.answers} ~ '^(!|[A-Z]+)$'`),
  ],
);

/** What this version changed relative to the one it is based on. */
export const keyChanges = pgTable(
  'key_changes',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    shift: smallint('shift').notNull(),
    q: smallint('q').notNull(),
    before: text('before').notNull(),
    after: text('after').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.version, t.shift, t.q] }),
    foreignKey({ columns: [t.examId, t.version], foreignColumns: [keyVersions.examId, keyVersions.version], name: 'key_changes_version_fk' }),
    check('key_changes_differs_ck', sql`${t.before} <> ${t.after}`),
  ],
);

/** roll number -> candidate and shift, from seat.assigned (the objection's shift comes from the seat, never from the request). */
export const rollShift = pgTable(
  'roll_shift',
  {
    examId: text('exam_id').notNull(),
    rollNo: text('roll_no').notNull(),
    candidateId: text('candidate_id').notNull(),
    shift: smallint('shift').notNull(),
    assignmentVersion: integer('assignment_version').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.rollNo] }), index('roll_shift_candidate_idx').on(t.examId, t.candidateId)],
);

export const objectionBatches = pgTable(
  'objection_batches',
  {
    batchId: text('batch_id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: smallint('shift').notNull(),
    status: text('status').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    filedAgainstVersion: integer('filed_against_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.examId, t.filedAgainstVersion], foreignColumns: [keyVersions.examId, keyVersions.version], name: 'objection_batches_version_fk' }),
    check('objection_batches_status_ck', sql`${t.status} in ('AWAITING_PAYMENT', 'PAID')`),
    check('objection_batches_amount_ck', sql`${t.amountPaise} > 0`),
    check('objection_batches_paid_ck', sql`(${t.status} = 'PAID') = (${t.paidAt} is not null)`),
    index('objection_batches_candidate_idx').on(t.examId, t.candidateId),
  ],
);

export const objections = pgTable(
  'objections',
  {
    /** stable keyset-pagination order */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    objectionId: text('objection_id').primaryKey(),
    examId: text('exam_id').notNull(),
    batchId: text('batch_id')
      .notNull()
      .references(() => objectionBatches.batchId),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: smallint('shift').notNull(),
    q: smallint('q').notNull(),
    claimed: text('claimed').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull(),
    /** what one question costs / what an upheld objection refunds (fixed when the objection was filed) */
    feePaise: integer('fee_paise').notNull(),
    filedAgainstVersion: integer('filed_against_version').notNull(),
    decidedInVersion: integer('decided_in_version'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    unique('objections_seq_uq').on(t.seq),
    // one objection per candidate per question, however many times / how concurrently they ask
    unique('objections_candidate_question_uq').on(t.examId, t.candidateId, t.shift, t.q),
    foreignKey({ columns: [t.examId, t.filedAgainstVersion], foreignColumns: [keyVersions.examId, keyVersions.version], name: 'objections_filed_version_fk' }),
    check('objections_status_ck', sql`${t.status} in ('AWAITING_PAYMENT', 'FILED', 'UPHELD', 'REJECTED')`),
    check('objections_decided_ck', sql`(${t.status} in ('UPHELD', 'REJECTED')) = (${t.decidedInVersion} is not null)`),
    check('objections_decided_version_ck', sql`${t.decidedInVersion} is null or ${t.decidedInVersion} >= ${t.filedAgainstVersion}`),
    check('objections_q_ck', sql`${t.q} >= 1`),
    index('objections_status_idx').on(t.examId, t.status),
    index('objections_batch_idx').on(t.examId, t.batchId),
    index('objections_candidate_idx').on(t.examId, t.candidateId),
  ],
);
