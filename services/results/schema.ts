import { sql } from 'drizzle-orm';
import { bigserial, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/*
 * Results service schema. Everything that can be a database invariant is one:
 *   - one in-flight (STAGING|STAGED) and one live (PUBLISHED) revision per exam (partial unique indexes)
 *   - revision >= 2 needs a non-empty reason; published_at >= publish_at; PUBLISHED/SUPERSEDED => lookup acknowledged
 *   - merit positions are a strict order (unique), rank <= position, a candidate is selected at most once per revision
 *   - drizzle/0001_guards.sql adds the state machine + immutability triggers (a published revision can never be
 *     edited, un-published or deleted; its rows can never be updated) and the "selected <= vacancies" constraint.
 */

/** exam.created (display only; may arrive after other events). */
export const examsSeen = pgTable('exams_seen', {
  examId: text('exam_id').primaryKey(),
  name: text('name'),
  shortName: text('short_name'),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
});

/** application.completed: the few candidate facts ranking and selection need (last write wins by event time). */
export const candidates = pgTable(
  'candidates',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    name: text('name').notNull(),
    dob: text('dob').notNull(),
    postPrefs: text('post_prefs').array().notNull().default(sql`'{}'::text[]`),
    submittedAt: text('submitted_at').notNull(),
    sourceAt: timestamp('source_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] }), uniqueIndex('candidates_roll_uq').on(t.examId, t.rollNo)],
);

/** post.defined (last write wins by event time). */
export const posts = pgTable(
  'posts',
  {
    examId: text('exam_id').notNull(),
    postId: text('post_id').notNull(),
    deptId: text('dept_id').notNull(),
    deptName: text('dept_name').notNull(),
    title: text('title').notNull(),
    vacancies: integer('vacancies').notNull(),
    sourceAt: timestamp('source_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.postId] }), check('posts_vacancies_nonneg', sql`${t.vacancies} >= 0`)],
);

/** norm.completed: which normalisation runs exist and what they claim (eligible count, digest, final). */
export const normRunsSeen = pgTable(
  'norm_runs_seen',
  {
    normRunId: text('norm_run_id').notNull(),
    examId: text('exam_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    specVersion: integer('spec_version').notNull(),
    final: boolean('final').notNull(),
    inputDigest: text('input_digest').notNull(),
    eligible: integer('eligible').notNull(),
    stats: jsonb('stats').notNull(),
    seenSeq: bigserial('seen_seq', { mode: 'number' }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.normRunId] }), index('norm_runs_seen_exam_idx').on(t.examId, t.seenSeq)],
);

/** marks.published: every mark of a normalisation run, traceable to sheet image, key version and spec version. */
export const marksIn = pgTable(
  'marks_in',
  {
    examId: text('exam_id').notNull(),
    normRunId: text('norm_run_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: integer('shift').notNull(),
    rawX100: integer('raw_x100').notNull(),
    normalisedX100: integer('normalised_x100').notNull(),
    wrong: integer('wrong').notNull(),
    correct: integer('correct').notNull(),
    blank: integer('blank').notNull(),
    keyVersion: integer('key_version').notNull(),
    specVersion: integer('spec_version').notNull(),
    sheetId: text('sheet_id').notNull(),
    imageKey: text('image_key').notNull(),
    explain: jsonb('explain'),
  },
  // run ids are scoped by exam so two exams on one platform can never collide on a run id
  (t) => [primaryKey({ columns: [t.examId, t.normRunId, t.candidateId] })],
);

/** key.version_published / key.finalised (monotonic: only ever moves forward). */
export const keyState = pgTable('key_state', {
  examId: text('exam_id').primaryKey(),
  latestVersion: integer('latest_version'),
  finalVersion: integer('final_version'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One row per numbered revision. Revision 1 is INITIAL, every later one a CORRECTION (or a re-staged INITIAL
 * after a withdrawal) with a mandatory reason. Timestamps named *_at (except touched_at / wall_created_at) are
 * exam-clock instants; touched_at and wall_created_at are wall-clock and only feed the stuck-job watchdog.
 */
export const revisions = pgTable(
  'revisions',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    normRunId: text('norm_run_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    specVersion: integer('spec_version').notNull(),
    count: integer('count'),
    digest: text('digest'),
    reason: text('reason'),
    previousRevision: integer('previous_revision'),
    changedCount: integer('changed_count').notNull().default(0),
    tieGroups: integer('tie_groups').notNull().default(0),
    tieCandidates: integer('tie_candidates').notNull().default(0),
    lookupReady: boolean('lookup_ready').notNull().default(false),
    pagesTotal: integer('pages_total').notNull().default(0),
    pagesEmitted: integer('pages_emitted').notNull().default(0),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    stagedAt: timestamp('staged_at', { withTimezone: true }),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawReason: text('withdraw_reason'),
    overdueAlertedAt: timestamp('overdue_alerted_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key'),
    /** wall-clock (not exam-clock) instants, only for the stuck-job watchdog */
    wallCreatedAt: timestamp('wall_created_at', { withTimezone: true }).notNull().defaultNow(),
    touchedAt: timestamp('touched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision] }),
    check('revisions_number_pos', sql`${t.revision} >= 1`),
    check('revisions_kind_ck', sql`${t.kind} in ('INITIAL','CORRECTION')`),
    check('revisions_status_ck', sql`${t.status} in ('STAGING','STAGED','PUBLISHED','WITHDRAWN','SUPERSEDED')`),
    // (7) every revision after the first is explained
    check('revisions_reason_ck', sql`${t.revision} = 1 or (${t.reason} is not null and btrim(${t.reason}) <> '')`),
    check('revisions_previous_ck', sql`(${t.kind} = 'INITIAL' and ${t.previousRevision} is null) or (${t.kind} = 'CORRECTION' and ${t.previousRevision} is not null and ${t.previousRevision} < ${t.revision})`),
    check('revisions_sealed_ck', sql`${t.status} in ('STAGING','WITHDRAWN') or (${t.digest} is not null and ${t.count} is not null)`),
    // (6) a revision is recorded as published only after the lookup service holds all of it, and never before its minute
    check('revisions_published_ck', sql`(${t.status} in ('PUBLISHED','SUPERSEDED')) = (${t.publishedAt} is not null)`),
    check('revisions_published_after_minute_ck', sql`${t.publishedAt} is null or ${t.publishedAt} >= ${t.publishAt}`),
    check('revisions_published_ready_ck', sql`${t.status} not in ('PUBLISHED','SUPERSEDED') or ${t.lookupReady}`),
    check('revisions_withdrawn_ck', sql`${t.status} <> 'WITHDRAWN' or (${t.withdrawReason} is not null and btrim(${t.withdrawReason}) <> '')`),
    check('revisions_pages_ck', sql`${t.pagesEmitted} >= 0 and ${t.pagesEmitted} <= ${t.pagesTotal}`),
    uniqueIndex('revisions_one_in_flight_uq').on(t.examId).where(sql`${t.status} in ('STAGING','STAGED')`),
    uniqueIndex('revisions_one_live_uq').on(t.examId).where(sql`${t.status} = 'PUBLISHED'`),
    uniqueIndex('revisions_idem_uq').on(t.examId, t.idempotencyKey).where(sql`${t.idempotencyKey} is not null`),
    index('revisions_status_idx').on(t.status),
  ],
);

/** The posts (and vacancies) a revision was computed with: sealed together with the merit list. */
export const revisionPosts = pgTable(
  'revision_posts',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    postId: text('post_id').notNull(),
    deptId: text('dept_id').notNull(),
    deptName: text('dept_name').notNull(),
    title: text('title').notNull(),
    vacancies: integer('vacancies').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision, t.postId] }),
    foreignKey({ name: 'revision_posts_revision_fk', columns: [t.examId, t.revision], foreignColumns: [revisions.examId, revisions.revision] }),
    check('revision_posts_vacancies_nonneg', sql`${t.vacancies} >= 0`),
  ],
);

/** The merit list of one revision. Inserted once, never updated. */
export const merit = pgTable(
  'merit',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    rank: integer('rank').notNull(),
    position: integer('position').notNull(),
    normalisedX100: integer('normalised_x100').notNull(),
    rawX100: integer('raw_x100').notNull(),
    wrong: integer('wrong').notNull(),
    shift: integer('shift').notNull(),
    dob: text('dob').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision, t.candidateId] }),
    foreignKey({ name: 'merit_revision_fk', columns: [t.examId, t.revision], foreignColumns: [revisions.examId, revisions.revision] }),
    // `position` is a strict order: no two candidates share one; `rank` may be shared (ties) but never exceeds position
    uniqueIndex('merit_position_uq').on(t.examId, t.revision, t.position),
    uniqueIndex('merit_roll_uq').on(t.examId, t.revision, t.rollNo),
    check('merit_rank_ck', sql`${t.rank} >= 1 and ${t.rank} <= ${t.position}`),
  ],
);

/** Who was selected into which post in a revision (serial dictatorship by merit). A candidate appears at most once per revision. */
export const selections = pgTable(
  'selections',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    deptId: text('dept_id').notNull(),
    postId: text('post_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    position: integer('position').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision, t.candidateId] }),
    foreignKey({ name: 'selections_merit_fk', columns: [t.examId, t.revision, t.candidateId], foreignColumns: [merit.examId, merit.revision, merit.candidateId] }),
    foreignKey({ name: 'selections_post_fk', columns: [t.examId, t.revision, t.postId], foreignColumns: [revisionPosts.examId, revisionPosts.revision, revisionPosts.postId] }),
    index('selections_post_idx').on(t.examId, t.revision, t.postId),
    index('selections_dept_idx').on(t.examId, t.revision, t.deptId),
  ],
);
