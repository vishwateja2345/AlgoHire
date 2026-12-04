import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/*
 * Departments service schema.
 *   feed        the append-only, per-department notification log: seq is 1..n without gaps (a trigger refuses anything
 *               else), one entry per revision, rows are immutable (the audit trail of what each department was told)
 *   deliveries  one row per feed entry (a deferred constraint trigger guarantees it); DELIVERED is terminal and needs
 *               attempts >= 1 and delivered_at (checks + trigger), so "delivered twice" cannot be recorded
 * drizzle/0001_guards.sql adds the triggers.
 */

export const examsSeen = pgTable('exams_seen', {
  examId: text('exam_id').primaryKey(),
  name: text('name'),
  shortName: text('short_name'),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
});

export const departments = pgTable(
  'departments',
  {
    examId: text('exam_id').notNull(),
    deptId: text('dept_id').notNull(),
    name: text('name').notNull(),
    webhookUrl: text('webhook_url'),
    /** HMAC key shared with the department; shown only on create / rotate, never logged */
    secret: text('secret').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.deptId] })],
);

export const posts = pgTable(
  'posts',
  {
    examId: text('exam_id').notNull(),
    postId: text('post_id').notNull(),
    deptId: text('dept_id').notNull(),
    title: text('title').notNull(),
    vacancies: integer('vacancies').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.postId] }),
    foreignKey({ name: 'posts_department_fk', columns: [t.examId, t.deptId], foreignColumns: [departments.examId, departments.deptId] }),
    check('posts_vacancies_nonneg', sql`${t.vacancies} >= 0`),
    index('posts_dept_idx').on(t.examId, t.deptId),
  ],
);

export const feed = pgTable(
  'feed',
  {
    examId: text('exam_id').notNull(),
    deptId: text('dept_id').notNull(),
    seq: integer('seq').notNull(),
    eventId: text('event_id').notNull(),
    kind: text('kind').notNull(),
    revision: integer('revision').notNull(),
    reason: text('reason').notNull(),
    body: jsonb('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.deptId, t.seq] }),
    // a department hears about each revision exactly once, and never about the same event twice
    uniqueIndex('feed_revision_uq').on(t.examId, t.deptId, t.revision),
    uniqueIndex('feed_event_uq').on(t.examId, t.deptId, t.eventId),
    check('feed_seq_pos', sql`${t.seq} >= 1`),
    check('feed_kind_ck', sql`${t.kind} in ('SELECTION_LIST','SELECTION_REVISION')`),
  ],
);

/** next seq to hand out per department: allocated under a row lock inside the transaction that appends the entry. */
export const feedSeq = pgTable(
  'feed_seq',
  {
    examId: text('exam_id').notNull(),
    deptId: text('dept_id').notNull(),
    next: integer('next').notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.examId, t.deptId] }), check('feed_seq_next_pos', sql`${t.next} >= 1`)],
);

export const deliveries = pgTable(
  'deliveries',
  {
    examId: text('exam_id').notNull(),
    deptId: text('dept_id').notNull(),
    seq: integer('seq').notNull(),
    state: text('state').notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    /** exam-clock instants: the retry schedule follows the exam clock so a runner can advance a day at once */
    firstDueAt: timestamp('first_due_at', { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lastStatus: integer('last_status'),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    /** wall-clock lease while one worker is posting this delivery (a crashed worker's lease simply expires) */
    leaseToken: text('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.deptId, t.seq] }),
    foreignKey({ name: 'deliveries_feed_fk', columns: [t.examId, t.deptId, t.seq], foreignColumns: [feed.examId, feed.deptId, feed.seq] }),
    check('deliveries_state_ck', sql`${t.state} in ('PENDING','DELIVERED','DEAD')`),
    check('deliveries_attempts_ck', sql`${t.attempts} >= 0`),
    // DEPT-3: delivered => attempted at least once and stamped
    check('deliveries_delivered_ck', sql`${t.state} <> 'DELIVERED' or (${t.attempts} >= 1 and ${t.deliveredAt} is not null)`),
    index('deliveries_due_idx').on(t.examId, t.nextAttemptAt).where(sql`${t.state} = 'PENDING'`),
  ],
);
