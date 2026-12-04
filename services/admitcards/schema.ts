import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/*
 * Admit cards database.
 *
 * Everything that must hold, holds because Postgres says so:
 *   - at most ONE live (QUEUED/ISSUED) card per candidate      -> partial unique index cards_one_live_per_candidate
 *   - a token identifies exactly one card version of an exam      -> unique(exam_id, token)
 *   - ISSUED cards were issued, invalid cards say when and why   -> CHECK constraints on cards
 *   - at most one planner is active per exam                     -> partial unique index card_runs_one_planning_per_exam
 *   - run counters can never exceed the plan                     -> CHECK on card_runs
 *
 * Timestamps named *_at that are shown to people or sent in events (issued_at, invalidated_at) come from the
 * exam clock. Timestamps used only for scheduling (enqueued_at, attempted_at, progress_at...) are real time
 * (database now()): leases and throttles must not jump when an operator moves the exam clock.
 */

/** Exam configuration copied from `exam.created` (the card prints exam name and shift timetable). */
export const examConfig = pgTable('exam_config', {
  examId: text('exam_id').primaryKey(),
  name: text('name').notNull(),
  shortName: text('short_name').notNull(),
  year: integer('year').notNull(),
  shifts: jsonb('shifts').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Candidate data copied from `application.*`. `completed` stays false for rows created by an out-of-order
 * photo/withdrawal event, so a half-known candidate never gets a card. WITHDRAWN is sticky.
 */
export const candidates = pgTable(
  'candidates',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    name: text('name').notNull().default(''),
    dob: text('dob').notNull().default(''),
    /** reservation category code (GEN, OBC, SC, ST, EWS) printed on the card; null for candidates stored before the column existed (the card then omits the cell) */
    category: text('category'),
    photoKey: text('photo_key'),
    photoSha256: text('photo_sha256'),
    photoVersion: integer('photo_version').notNull().default(0),
    status: text('status').notNull().default('ACTIVE'),
    completed: boolean('completed').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    index('candidates_roll_idx').on(t.examId, t.rollNo),
    check('candidates_status_chk', sql`${t.status} in ('ACTIVE','WITHDRAWN')`),
    check('candidates_photo_version_chk', sql`${t.photoVersion} >= 0`),
  ],
);

/** Centres copied from `centre.upserted`; `event_at` makes the last-writer-wins rule independent of arrival order. */
export const centres = pgTable(
  'centres',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    name: text('name').notNull(),
    district: text('district').notNull(),
    address: text('address').notNull(),
    status: text('status').notNull().default('ACTIVE'),
    eventAt: timestamp('event_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.centreId] }), check('centres_status_chk', sql`${t.status} in ('ACTIVE','CANCELLED')`)],
);

/** Current seat of a candidate (from `seat.assigned` / `seat.released`); only a higher assignment_version overwrites. */
export const seats = pgTable(
  'seats',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    ground: boolean('ground').notNull().default(false),
    scribe: boolean('scribe').notNull().default(false),
    assignmentVersion: integer('assignment_version').notNull(),
    released: boolean('released').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    index('seats_centre_idx').on(t.examId, t.centreId),
    check('seats_version_chk', sql`${t.assignmentVersion} >= 0`),
  ],
);

/**
 * A run = one release (or heal) of the cards. Counters are maintained in the same transaction as the card
 * transitions they count; `done + failed + cancelled = total` means nothing of the run is pending.
 *  - done:      run cards that were issued (stays counted when the card is later replaced)
 *  - failed:    run cards that permanently failed to render (need an operator: bad photo...)
 *  - cancelled: run cards invalidated before they were ever issued (candidate withdrew / photo or seat changed)
 */
export const cardRuns = pgTable(
  'card_runs',
  {
    runId: text('run_id').primaryKey(),
    examId: text('exam_id').notNull(),
    kind: text('kind').notNull().default('RELEASE'),
    healedRunId: text('healed_run_id'),
    requestedBy: text('requested_by'),
    state: text('state').notNull().default('PLANNING'),
    total: integer('total').notNull().default(0),
    done: integer('done').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    cancelled: integer('cancelled').notNull().default(0),
    /** planner cursor: last roll number scanned, and the next ordinal to hand out */
    planCursor: text('plan_cursor'),
    nextOrdinal: integer('next_ordinal').notNull().default(1),
    planHeartbeatAt: timestamp('plan_heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    /** highest ordinal issued so far: the "frontier" the sweeper uses to spot chunks that were lost mid-run */
    maxIssuedOrdinal: integer('max_issued_ordinal').notNull().default(0),
    /** progress throttle + smoothed rate (EWMA of cards/s) */
    progressAt: timestamp('progress_at', { withTimezone: true }),
    rateAt: timestamp('rate_at', { withTimezone: true }),
    rateDone: integer('rate_done').notNull().default(0),
    rateEwma: doublePrecision('rate_ewma').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    index('card_runs_exam_idx').on(t.examId, t.createdAt),
    // one planner per exam at a time: a second release while planning returns the running run
    uniqueIndex('card_runs_one_planning_per_exam').on(t.examId).where(sql`${t.state} = 'PLANNING'`),
    index('card_runs_open_idx').on(t.state).where(sql`${t.state} <> 'COMPLETED'`),
    check('card_runs_state_chk', sql`${t.state} in ('PLANNING','RUNNING','COMPLETED')`),
    check('card_runs_kind_chk', sql`${t.kind} in ('RELEASE','HEAL')`),
    check('card_runs_counters_chk', sql`${t.done} >= 0 and ${t.failed} >= 0 and ${t.cancelled} >= 0 and ${t.done} + ${t.failed} + ${t.cancelled} <= ${t.total}`),
  ],
);

/** Operator alerts are rate limited per (exam, kind) so a systemic failure raises one page, not one per chunk. */
export const alertThrottle = pgTable(
  'alert_throttle',
  {
    examId: text('exam_id').notNull(),
    kind: text('kind').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.kind] })],
);

/** One row per card version. The row carries a full snapshot (seat + photo) so a PDF is always rendered from exactly what the card claims. */
export const cards = pgTable(
  'cards',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    version: integer('version').notNull(),
    token: text('token').notNull(),
    status: text('status').notNull(),
    objectKey: text('object_key').notNull(),
    runId: text('run_id'),
    ordinal: integer('ordinal'),
    rollNo: text('roll_no').notNull(),
    // seat snapshot
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    ground: boolean('ground').notNull().default(false),
    scribe: boolean('scribe').notNull().default(false),
    assignmentVersion: integer('assignment_version').notNull(),
    // photo snapshot
    photoKey: text('photo_key').notNull(),
    photoSha256: text('photo_sha256'),
    photoVersion: integer('photo_version').notNull(),
    urgent: boolean('urgent').notNull().default(false),
    // render bookkeeping (real time)
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull().defaultNow(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }),
    failCount: integer('fail_count').notNull().default(0),
    firstFailedAt: timestamp('first_failed_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    lastError: text('last_error'),
    /** the time printed on the PDF; fixed on the first attempt so every retry renders identical bytes */
    issueStamp: text('issue_stamp'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // business time (exam clock)
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    sizeBytes: integer('size_bytes'),
    invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
    reason: text('reason'),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId, t.version] }),
    // The token format (candidate id + version, MAC'd) carries no exam, so the SAME candidate id in another exam yields the
    // SAME token: uniqueness is per exam (a global unique would silently refuse the second exam's cards).
    unique('cards_exam_token_uq').on(t.examId, t.token),
    // invariant: at most one live card per candidate (CARD-1)
    uniqueIndex('cards_one_live_per_candidate').on(t.examId, t.candidateId).where(sql`${t.status} in ('QUEUED','ISSUED')`),
    index('cards_stale_queued_idx').on(t.enqueuedAt).where(sql`${t.status} = 'QUEUED' and ${t.failedAt} is null`),
    index('cards_queued_urgent_idx').on(t.enqueuedAt).where(sql`${t.status} = 'QUEUED' and ${t.failedAt} is null and ${t.urgent}`),
    index('cards_queued_run_ordinal_idx').on(t.runId, t.ordinal).where(sql`${t.status} = 'QUEUED' and ${t.failedAt} is null`),
    index('cards_run_ordinal_idx').on(t.runId, t.ordinal),
    index('cards_exam_status_idx').on(t.examId, t.status),
    index('cards_live_centre_idx').on(t.examId, t.centreId).where(sql`${t.status} in ('QUEUED','ISSUED')`),
    check('cards_status_chk', sql`${t.status} in ('QUEUED','ISSUED','SUPERSEDED','WITHDRAWN')`),
    check('cards_version_chk', sql`${t.version} >= 1 and ${t.version} <= 65535`),
    // CARD-3 and friends, enforced by the database
    check('cards_issued_has_time_chk', sql`${t.status} <> 'ISSUED' or ${t.issuedAt} is not null`),
    check('cards_invalid_has_time_chk', sql`${t.status} not in ('SUPERSEDED','WITHDRAWN') or (${t.invalidatedAt} is not null and ${t.reason} is not null)`),
    check('cards_queued_not_issued_chk', sql`${t.status} <> 'QUEUED' or ${t.issuedAt} is null`),
  ],
);
