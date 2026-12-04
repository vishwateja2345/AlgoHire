import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/**
 * Exam cycles. Immutable after creation (a trigger in 0001_guards.sql refuses UPDATE/DELETE), which is what lets
 * every process cache an exam's configuration safely.
 */
export const exams = pgTable(
  'exams',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    shortName: text('short_name').notNull(),
    year: integer('year').notNull(),
    /** shifts, application window, fees, marking scheme: exactly what `exam.created` announced */
    config: jsonb('config').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('exams_id_format', sql`${t.id} ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$'`)],
);

/**
 * One application per (exam, candidate). Invariants enforced by the database itself:
 *  - roll numbers are unique per exam and always `SG26` + zero-padded `roll_seq` (CHECK), never reassigned or reused (trigger),
 *  - rows are never deleted (a delete would leave a hole in the gap-free roll number sequence),
 *  - the status machine DRAFT -> SUBMITTED -> COMPLETE (+ WITHDRAWN) cannot be bypassed (trigger),
 *  - COMPLETE implies the fee is PAID / WAIVED / SEEDED, SUBMITTED implies a roll number, a photo and a submission time (CHECKs),
 *  - the profile is frozen after submission and photo versions only grow (trigger).
 */
export const applications = pgTable(
  'applications',
  {
    examId: text('exam_id')
      .notNull()
      .references(() => exams.id),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no'),
    /** numeric part of the roll number; the range/ordering key (roll numbers sort numerically, not lexically, past 999,999) */
    rollSeq: integer('roll_seq'),
    status: text('status').notNull().default('DRAFT'),
    profile: jsonb('profile').notNull().default(sql`'{}'::jsonb`),
    feeStatus: text('fee_status').notNull().default('PENDING'),
    /** fee waived (payments decided) - or, for seeded rows, drawn by the generator's waiver rate */
    waived: boolean('waived').notNull().default(false),
    /** intent id of the capture, or `waiver:<reason>` */
    feeRef: text('fee_ref'),
    /** demo/test backdoor rows (fee_status SEEDED): created COMPLETE without the payment flow */
    seeded: boolean('seeded').notNull().default(false),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawReason: text('withdraw_reason'),
    photoKey: text('photo_key'),
    photoVersion: integer('photo_version').notNull().default(0),
    photoSha256: text('photo_sha256'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    unique('applications_exam_roll_no_uq').on(t.examId, t.rollNo),
    unique('applications_exam_roll_seq_uq').on(t.examId, t.rollSeq),
    // tiny index over the few organically numbered rows: lets the seeder prove its index range is free
    index('applications_organic_roll_idx')
      .on(t.examId, t.rollSeq)
      .where(sql`${t.seeded} = false and ${t.rollSeq} is not null`),
    check('applications_status_valid', sql`${t.status} in ('DRAFT', 'SUBMITTED', 'COMPLETE', 'WITHDRAWN')`),
    check('applications_fee_status_valid', sql`${t.feeStatus} in ('PENDING', 'PAID', 'WAIVED', 'SEEDED')`),
    check(
      'applications_roll_consistent',
      sql`(${t.rollNo} is null and ${t.rollSeq} is null) or (${t.rollSeq} > 0 and ${t.rollNo} = 'SG26' || case when ${t.rollSeq} < 1000000 then lpad(${t.rollSeq}::text, 6, '0') else ${t.rollSeq}::text end)`,
    ),
    check('applications_roll_after_draft', sql`${t.status} = 'DRAFT' or ${t.rollNo} is not null`),
    check('applications_submitted_has_inputs', sql`${t.status} = 'DRAFT' or (${t.submittedAt} is not null and ${t.photoKey} is not null)`),
    check('applications_complete_is_paid', sql`${t.status} <> 'COMPLETE' or (${t.feeStatus} in ('PAID', 'WAIVED', 'SEEDED') and ${t.completedAt} is not null)`),
    check('applications_unpaid_until_complete', sql`${t.status} not in ('DRAFT', 'SUBMITTED') or ${t.feeStatus} = 'PENDING'`),
    check('applications_completed_at_scope', sql`${t.completedAt} is null or ${t.status} in ('COMPLETE', 'WITHDRAWN')`),
    check('applications_withdrawn_marked', sql`(${t.status} = 'WITHDRAWN') = (${t.withdrawnAt} is not null)`),
    check(
      'applications_photo_consistent',
      sql`(${t.photoKey} is null and ${t.photoVersion} = 0 and ${t.photoSha256} is null) or (${t.photoKey} is not null and ${t.photoVersion} >= 1 and ${t.photoSha256} is not null)`,
    ),
    check('applications_waived_matches_fee', sql`${t.seeded} or ${t.waived} = (${t.feeStatus} = 'WAIVED')`),
    check('applications_seeded_flag', sql`${t.seeded} = (${t.feeStatus} = 'SEEDED')`),
  ],
);

/**
 * Next roll number to hand out, per exam. Increment and the application's status change happen in ONE
 * transaction, so a rolled-back submit gives its number back: the sequence is gap-free (a sequence object would not be).
 * The row lock also serialises submitters, which makes roll numbers appear in commit order.
 */
export const rollCounters = pgTable(
  'roll_counters',
  {
    examId: text('exam_id')
      .primaryKey()
      .references(() => exams.id),
    next: integer('next').notNull().default(1),
  },
  (t) => [check('roll_counters_next_positive', sql`${t.next} >= 1`)],
);

/**
 * Append-only ledger of `application.completed` announcements: the primary key makes a second announcement of the
 * same candidate impossible (the transaction that tries it fails and its event rolls back with it), and APPS-3
 * reconciles it against the outbox. Written in the same transaction as the event itself.
 */
export const completedEmitted = pgTable(
  'completed_emitted',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    eventId: uuid('event_id').notNull(),
    emittedAt: timestamp('emitted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    foreignKey({ columns: [t.examId, t.candidateId], foreignColumns: [applications.examId, applications.candidateId], name: 'completed_emitted_application_fk' }),
    index('completed_emitted_event_idx').on(t.eventId),
  ],
);
