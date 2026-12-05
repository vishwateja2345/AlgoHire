import { sql } from 'drizzle-orm';
import { bigint, bigserial, check, doublePrecision, foreignKey, index, integer, jsonb, pgSequence, pgTable, primaryKey, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/**
 * Read models of the lookup service. Every table is exam-scoped and is fed ONLY by events
 * (never by calls to other services), so all of it can be rebuilt from the ledger.
 *
 * Design rule: every projection is a join-semilattice (merge = min / max / first-non-null on event
 * content), so the stored state depends on WHICH events were seen, never on the order or the
 * number of times they were delivered. Invariants that must never break are enforced by the
 * database itself: generated columns, CHECKs, a partial unique index and guard triggers
 * (see drizzle/0001_invariants.sql).
 */
const tstz = (name: string) => timestamp(name, { withTimezone: true });

export const cardVersionsRev = pgSequence('card_versions_rev_seq');

/** exam.created: exam name for QR verification pages. */
export const exams = pgTable('exams', {
  examId: text('exam_id').primaryKey(),
  name: text('name').notNull(),
  shortName: text('short_name').notNull(),
  year: integer('year').notNull(),
  shifts: jsonb('shifts').notNull(),
  sourceAt: tstz('source_at').notNull(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

/** centre.upserted: last write wins by (occurredAt, event id), never by arrival order. */
export const centres = pgTable(
  'centres',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    name: text('name').notNull(),
    district: text('district').notNull(),
    address: text('address').notNull(),
    status: text('status').notNull(),
    sourceAt: tstz('source_at').notNull(),
    sourceId: text('source_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.centreId] })],
);

/** application.completed. The date of birth is NEVER stored: only HMAC(qrSecret, rollNo:dob). */
export const candidates = pgTable(
  'candidates',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    name: text('name').notNull(),
    dobHash: text('dob_hash').notNull(),
    sourceAt: tstz('source_at').notNull(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] }), unique('candidates_exam_roll_uq').on(t.examId, t.rollNo)],
);

/**
 * One row per card token (= per candidate and card version). Facts only: when it was issued, when
 * it was invalidated (and why), and when a NEWER version of the same candidate superseded it.
 * `status` is GENERATED from those facts, so a token that has ever been invalidated or superseded
 * can never be VALID again, whatever the application code does; the partial unique index below
 * makes "at most one VALID card version per candidate" a database guarantee.
 * A row may exist before the card.issued event arrives (invalidated-before-issued tombstone):
 * then issued_at and the centre/shift columns are still null.
 */
export const cardVersions = pgTable(
  'card_versions',
  {
    token: text('token').notNull(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    version: integer('version').notNull(),
    issuedAt: tstz('issued_at'),
    invalidatedAt: tstz('invalidated_at'),
    supersededAt: tstz('superseded_at'),
    reason: text('reason'),
    status: text('status')
      .notNull()
      .generatedAlwaysAs(
        sql`(CASE WHEN invalidated_at IS NOT NULL AND reason = 'WITHDRAWN' THEN 'WITHDRAWN' WHEN invalidated_at IS NOT NULL OR superseded_at IS NOT NULL THEN 'SUPERSEDED' ELSE 'VALID' END)`,
      ),
    centreName: text('centre_name'),
    district: text('district'),
    shiftLabel: text('shift_label'),
    shiftDate: text('shift_date'),
    shiftStart: text('shift_start'),
    /** full issued facts (centre, shift, seat, accommodations, runId); null until card.issued is seen */
    detail: jsonb('detail'),
    /**
     * from a global sequence, bumped on every change: versions the verify cache so a stale reader can never overwrite a newer
     * entry, and (the token carries no exam id) orders rows of different exams that happen to share a token
     */
    rev: bigint('rev', { mode: 'number' }).notNull().default(sql`nextval('card_versions_rev_seq')`),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    // the token carries no exam id and ids can repeat across exams (seeded data): a token is only unique within its exam
    primaryKey({ columns: [t.examId, t.token] }),
    index('card_versions_token_idx').on(t.token),
    // exam-day check-in by roll number: one indexed read of the candidate's cards
    index('card_versions_roll_idx').on(t.examId, t.rollNo),
    unique('card_versions_candidate_version_uq').on(t.examId, t.candidateId, t.version),
    uniqueIndex('card_versions_one_valid_per_candidate').on(t.examId, t.candidateId).where(sql`status = 'VALID'`),
    index('card_versions_invalidated_idx').on(t.examId).where(sql`invalidated_at IS NOT NULL`),
    check('card_versions_version_ck', sql`${t.version} > 0`),
    check('card_versions_reason_ck', sql`${t.reason} IS NULL OR ${t.reason} IN ('SEAT_CHANGED','PHOTO_UPDATED','WITHDRAWN','REISSUED')`),
    check('card_versions_reason_pairs_invalidation_ck', sql`(${t.invalidatedAt} IS NULL) = (${t.reason} IS NULL)`),
    check('card_versions_has_a_fact_ck', sql`${t.issuedAt} IS NOT NULL OR ${t.invalidatedAt} IS NOT NULL`),
  ],
);

/**
 * The candidate's current card, derived from card_versions (+ the latest queue fact). state:
 * QUEUED (waiting for generation), ISSUED (a valid card exists), REPLACED (the latest card was
 * invalidated, a new one is expected), WITHDRAWN (application withdrawn).
 */
export const cardsCurrent = pgTable(
  'cards_current',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    state: text('state').notNull(),
    version: integer('version').notNull().default(0),
    token: text('token'),
    ordinal: integer('ordinal'),
    runId: text('run_id'),
    queuedAt: tstz('queued_at'),
    centre: jsonb('centre'),
    shift: jsonb('shift'),
    seatNo: integer('seat_no'),
    accommodations: jsonb('accommodations'),
    issuedAt: tstz('issued_at'),
    invalidatedAt: tstz('invalidated_at'),
    reason: text('reason'),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    index('cards_current_roll_idx').on(t.examId, t.rollNo),
    check('cards_current_state_ck', sql`${t.state} IN ('QUEUED','ISSUED','REPLACED','WITHDRAWN')`),
    check('cards_current_issued_has_token_ck', sql`${t.state} <> 'ISSUED' OR (${t.token} IS NOT NULL AND ${t.version} > 0)`),
    check('cards_current_queued_is_version_zero_ck', sql`${t.state} <> 'QUEUED' OR ${t.version} = 0`),
  ],
);

/** cards.run_progress / cards.run_completed: monotone (counters only grow, COMPLETED is final). */
export const cardRuns = pgTable(
  'card_runs',
  {
    examId: text('exam_id').notNull(),
    runId: text('run_id').notNull(),
    total: integer('total').notNull(),
    done: integer('done').notNull(),
    failed: integer('failed').notNull(),
    ratePerSec: doublePrecision('rate_per_sec').notNull().default(0),
    state: text('state').notNull(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.runId] }), check('card_runs_state_ck', sql`${t.state} IN ('RUNNING','COMPLETED')`)],
);

/**
 * Header of a result revision. A row can exist before result.revision_staged arrives (rows or a
 * withdrawal came first): then the header columns are still null and the revision can never be
 * READY. Visible iff status = 'READY' AND examClock.now >= publish_at, evaluated per request:
 * nothing flips at the minute. `received` is maintained by a trigger on result_rows; the CHECK
 * makes "READY implies every announced row is present" a database guarantee.
 */
export const resultRevisions = pgTable(
  'result_revisions',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    kind: text('kind'),
    status: text('status').notNull().default('STAGING'),
    publishAt: tstz('publish_at'),
    count: integer('count'),
    received: integer('received').notNull().default(0),
    digest: text('digest'),
    reason: text('reason'),
    changedCount: integer('changed_count'),
    keyVersion: integer('key_version'),
    specVersion: integer('spec_version'),
    normRunId: text('norm_run_id'),
    previousRevision: integer('previous_revision'),
    /** result.published is informational only: nothing depends on it arriving */
    publishedAt: tstz('published_at'),
    withdrawnReason: text('withdrawn_reason'),
    readyAt: tstz('ready_at'),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision] }),
    check('result_revisions_status_ck', sql`${t.status} IN ('STAGING','READY','WITHDRAWN')`),
    check('result_revisions_kind_ck', sql`${t.kind} IS NULL OR ${t.kind} IN ('INITIAL','CORRECTION')`),
    check('result_revisions_revision_ck', sql`${t.revision} > 0`),
    check('result_revisions_counts_ck', sql`${t.received} >= 0 AND (${t.count} IS NULL OR ${t.count} >= 0)`),
    check(
      'result_revisions_ready_is_complete_ck',
      sql`${t.status} <> 'READY' OR (${t.count} IS NOT NULL AND ${t.publishAt} IS NOT NULL AND ${t.received} = ${t.count})`,
    ),
  ],
);

/** One precomputed public document per (revision, roll number); idempotent on that key. */
export const resultRows = pgTable(
  'result_rows',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    rollNo: text('roll_no').notNull(),
    candidateId: text('candidate_id').notNull(),
    doc: jsonb('doc').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision, t.rollNo] }),
    unique('result_rows_candidate_uq').on(t.examId, t.revision, t.candidateId),
    // cascade: a rebuild deletes whole revisions; the received counter then never sees a READY revision lose rows
    foreignKey({ columns: [t.examId, t.revision], foreignColumns: [resultRevisions.examId, resultRevisions.revision], name: 'result_rows_revision_fk' }).onDelete('cascade'),
  ],
);

/**
 * Statistics of one READY revision for the public results page (GET /results/stats), derived from result_rows and nothing else:
 * computed once, in the transaction that flips the revision to READY (or lazily and idempotently on first use), so a request is one
 * primary-key read. Purely derived, hence rebuilt by a replay and left out of the read-model checksum (the invariants endpoint
 * recomputes it from the rows and compares). The guard trigger lets it describe only a READY revision, and exactly its rows.
 */
export const resultRevisionStats = pgTable(
  'result_revision_stats',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    candidates: integer('candidates').notNull(),
    stats: jsonb('stats').notNull(),
    computedAt: tstz('computed_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.revision] }),
    check('result_revision_stats_candidates_ck', sql`${t.candidates} >= 0`),
    foreignKey({ columns: [t.examId, t.revision], foreignColumns: [resultRevisions.examId, resultRevisions.revision], name: 'result_revision_stats_revision_fk' }).onDelete('cascade'),
  ],
);

/**
 * Per-candidate story for the helpdesk. candidate_id is the candidate uuid, 'roll:<rollNo>' for
 * events that only carry a roll number, or '*' for exam-wide entries (result.published).
 * (exam_id, source_id, candidate_id, kind) makes projecting idempotent.
 */
export const timeline = pgTable(
  'timeline',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    at: tstz('at').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    detail: jsonb('detail').notNull().default(sql`'{}'::jsonb`),
    traceId: text('trace_id').notNull(),
    sourceId: text('source_id').notNull(),
  },
  (t) => [
    unique('timeline_source_uq').on(t.examId, t.sourceId, t.candidateId, t.kind),
    index('timeline_candidate_idx').on(t.examId, t.candidateId, t.at, t.seq),
  ],
);
