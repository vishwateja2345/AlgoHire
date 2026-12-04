import { sql } from 'drizzle-orm';
import { bigserial, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/*
 * Scoring + normalisation. Where the invariants live (the rest of the code only has to be convenient):
 *
 *  (4) a sheet is never scored twice ........ scores PRIMARY KEY (exam_id, sheet_id, key_version); a row can only be
 *                                              replaced by a score of a NEWER revision of the sheet (trigger)
 *  (5) every mark traces to its inputs ...... scores / norm_marks reference (sheet, revision) -> sheet_revisions
 *                                              (image key + sha256 + responses) and (key version) -> key_sets and
 *                                              (spec version) -> norm_specs and (run) -> norm_runs, all NOT NULL + FKs
 *  (6) all shifts, one key version .......... key_sets/key_entries are the full snapshot of a version; a rescore run
 *                                              cannot be SCORED/DONE unless chunks_done = chunks_total (CHECK)
 *  versioned data, not code ................. key versions, normalisation specs and normalised marks are append-only
 */

/** Marking scheme and shape of the exam (exam.created; defaults apply until it arrives). */
export const exams = pgTable('exams', {
  examId: text('exam_id').primaryKey(),
  marking: jsonb('marking').notNull(),
  questionsPerShift: integer('questions_per_shift').notNull().default(150),
  options: text('options').array().notNull(),
  shifts: integer('shifts').array().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One row per published key version (from key.version_published). Immutable. */
export const keySets = pgTable(
  'key_sets',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull(),
    basedOn: integer('based_on'),
    reason: text('reason').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.version] }), check('key_sets_status_ck', sql`${t.status} in ('PROVISIONAL', 'REVISED')`)],
);

/** key.finalised: kept apart from key_sets because it may arrive before (or without) the version's content. */
export const keyFinals = pgTable(
  'key_finals',
  { examId: text('exam_id').notNull(), version: integer('version').notNull(), finalisedAt: timestamp('finalised_at', { withTimezone: true }).notNull() },
  (t) => [primaryKey({ columns: [t.examId, t.version] })],
);

export const keyEntries = pgTable(
  'key_entries',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    shift: smallint('shift').notNull(),
    q: smallint('q').notNull(),
    answers: text('answers').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.version, t.shift, t.q] }),
    foreignKey({ columns: [t.examId, t.version], foreignColumns: [keySets.examId, keySets.version], name: 'key_entries_version_fk' }),
    check('key_entries_answers_ck', sql`${t.answers} ~ '^(!|[A-Z]+)$'`),
  ],
);

/**
 * The CURRENT state of every answer sheet (from sheet.read / flagged / cleared / voided). A row may exist before
 * the sheet is read (a flag can arrive first): responses IS NULL and content_rev = 0 then.
 * `scorable` is what "eligible" means everywhere: not flagged, not voided, and read.
 */
export const sheets = pgTable(
  'sheets',
  {
    examId: text('exam_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: smallint('shift'),
    responses: text('responses'),
    /** why the responses cannot be scored (wrong length / illegal characters); the sheet then blocks FINAL normalisation */
    responseError: text('response_error'),
    imageKey: text('image_key'),
    imageSha256: text('image_sha256'),
    readBy: text('read_by'),
    /** occurredAt of the sheet.read that produced this content: last write wins by event time, not by arrival */
    readAt: timestamp('read_at', { withTimezone: true }),
    /** increases whenever the responses/image change (a re-read); 0 = never read */
    contentRev: integer('content_rev').notNull().default(0),
    eligible: boolean('eligible').notNull().default(true),
    flagReason: text('flag_reason'),
    voided: boolean('voided').notNull().default(false),
    voidReason: text('void_reason'),
    /** occurredAt of the flagged/cleared event that set `eligible` (last write wins) */
    eligAt: timestamp('elig_at', { withTimezone: true }),
    scorable: boolean('scorable').generatedAlwaysAs(sql`eligible AND NOT voided AND responses IS NOT NULL`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.sheetId] }),
    check('sheets_content_ck', sql`(${t.contentRev} = 0) = (${t.responses} is null)`),
    check('sheets_read_ck', sql`${t.responses} is null or (${t.shift} is not null and ${t.imageKey} is not null and ${t.imageSha256} is not null)`),
    index('sheets_roll_idx').on(t.examId, t.rollNo),
    index('sheets_candidate_idx').on(t.examId, t.candidateId),
    index('sheets_scorable_idx').on(t.examId, t.sheetId).where(sql`scorable`),
  ],
);

/** Every content a sheet ever had: what a score or a normalised mark was computed FROM (image + responses). Append-only. */
export const sheetRevisions = pgTable(
  'sheet_revisions',
  {
    examId: text('exam_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    rev: integer('rev').notNull(),
    shift: smallint('shift').notNull(),
    responses: text('responses').notNull(),
    responseError: text('response_error'),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    readBy: text('read_by').notNull(),
    readAt: timestamp('read_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.sheetId, t.rev] }),
    foreignKey({ columns: [t.examId, t.sheetId], foreignColumns: [sheets.examId, sheets.sheetId], name: 'sheet_revisions_sheet_fk' }),
    check('sheet_revisions_rev_ck', sql`${t.rev} >= 1`),
  ],
);

/** INVARIANT 4: the primary key. A sheet has exactly one score per key version. */
export const scores = pgTable(
  'scores',
  {
    examId: text('exam_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    rawX100: integer('raw_x100').notNull(),
    correct: smallint('correct').notNull(),
    wrong: smallint('wrong').notNull(),
    blank: smallint('blank').notNull(),
    bonus: smallint('bonus').notNull(),
    /** one character per question: C correct, W wrong, B blank, D dropped (bonus) */
    outcome: text('outcome').notNull(),
    /** the sheet revision (image + responses) this score was computed from */
    sheetRev: integer('sheet_rev').notNull(),
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.sheetId, t.keyVersion] }),
    foreignKey({ columns: [t.examId, t.sheetId, t.sheetRev], foreignColumns: [sheetRevisions.examId, sheetRevisions.sheetId, sheetRevisions.rev], name: 'scores_sheet_revision_fk' }),
    foreignKey({ columns: [t.examId, t.keyVersion], foreignColumns: [keySets.examId, keySets.version], name: 'scores_key_set_fk' }),
    check('scores_partition_ck', sql`char_length(${t.outcome}) = ${t.correct} + ${t.wrong} + ${t.blank} + ${t.bonus}`),
    // No secondary index on (exam, key_version): every query reaches a score through the PK with all three columns.
    // A (exam, key_version, sheet) index tempted the planner into scanning a whole version per sheet (quadratic).
  ],
);

/** The re-score saga for one key version: all shifts, chunked by sheet id. One run per version (unique). */
export const rescoreRuns = pgTable(
  'rescore_runs',
  {
    runId: text('run_id').primaryKey(),
    examId: text('exam_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    state: text('state').notNull(),
    total: integer('total').notNull(),
    chunksTotal: integer('chunks_total').notNull(),
    chunksDone: integer('chunks_done').notNull().default(0),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    /** real (wall-clock) liveness of the run: moved by every finished chunk; the watchdog reads it */
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    startedRealAt: timestamp('started_real_at', { withTimezone: true }).notNull().defaultNow(),
    alertedAt: timestamp('alerted_at', { withTimezone: true }),
  },
  (t) => [
    unique('rescore_runs_version_uq').on(t.examId, t.keyVersion),
    foreignKey({ columns: [t.examId, t.keyVersion], foreignColumns: [keySets.examId, keySets.version], name: 'rescore_runs_key_set_fk' }),
    check('rescore_runs_state_ck', sql`${t.state} in ('RUNNING', 'SCORED', 'DONE', 'FAILED')`),
    check('rescore_runs_chunks_ck', sql`${t.chunksDone} >= 0 and ${t.chunksDone} <= ${t.chunksTotal}`),
    // all-or-nothing: a run is only SCORED/DONE when EVERY chunk (every shift) is done
    check('rescore_runs_complete_ck', sql`${t.state} not in ('SCORED', 'DONE') or ${t.chunksDone} = ${t.chunksTotal}`),
  ],
);

export const rescoreChunks = pgTable(
  'rescore_chunks',
  {
    runId: text('run_id')
      .notNull()
      .references(() => rescoreRuns.runId),
    chunkNo: integer('chunk_no').notNull(),
    state: text('state').notNull(),
    /** sheet ids in [sheet_lo, sheet_hi) (sheet_hi NULL = to the end); chunks cover the whole id space */
    sheetLo: text('sheet_lo').notNull(),
    sheetHi: text('sheet_hi'),
    scored: integer('scored').notNull().default(0),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.chunkNo] }),
    check('rescore_chunks_state_ck', sql`${t.state} in ('PENDING', 'DONE')`),
    check('rescore_chunks_done_ck', sql`(${t.state} = 'DONE') = (${t.doneAt} is not null)`),
  ],
);

/** Normalisation specification = versioned DATA (shift overrides included). Append-only. */
export const normSpecs = pgTable(
  'norm_specs',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    spec: jsonb('spec').notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.version] }), check('norm_specs_reason_ck', sql`length(btrim(${t.reason})) > 0`), check('norm_specs_version_ck', sql`${t.version} >= 1`)],
);

export const normRuns = pgTable(
  'norm_runs',
  {
    normRunId: text('norm_run_id').primaryKey(),
    examId: text('exam_id').notNull(),
    runSeq: bigserial('run_seq', { mode: 'number' }).notNull(),
    keyVersion: integer('key_version').notNull(),
    specVersion: integer('spec_version').notNull(),
    final: boolean('final').notNull(),
    state: text('state').notNull(),
    /** RESCORE (provisional, after a re-score) or MANUAL (results desk) */
    trigger: text('trigger').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    inputDigest: text('input_digest'),
    eligibleCount: integer('eligible_count'),
    /** exact per-shift sums (n, sum, sum of squares) + display mean/sd, in marks */
    stats: jsonb('stats'),
    /** set when every norm_mark of the run is stored (phase 1); marks.published batches follow (phase 2) */
    computedAt: timestamp('computed_at', { withTimezone: true }),
    batchesTotal: integer('batches_total'),
    batchesEmitted: integer('batches_emitted').notNull().default(0),
    emitCursor: text('emit_cursor'),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    startedRealAt: timestamp('started_real_at', { withTimezone: true }).notNull().defaultNow(),
    alertedAt: timestamp('alerted_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    failReason: text('fail_reason'),
  },
  (t) => [
    unique('norm_runs_seq_uq').on(t.runSeq),
    foreignKey({ columns: [t.examId, t.keyVersion], foreignColumns: [keySets.examId, keySets.version], name: 'norm_runs_key_set_fk' }),
    foreignKey({ columns: [t.examId, t.specVersion], foreignColumns: [normSpecs.examId, normSpecs.version], name: 'norm_runs_spec_fk' }),
    check('norm_runs_state_ck', sql`${t.state} in ('RUNNING', 'DONE', 'FAILED')`),
    check('norm_runs_done_ck', sql`${t.state} <> 'DONE' or (${t.computedAt} is not null and ${t.batchesEmitted} = ${t.batchesTotal} and ${t.inputDigest} is not null)`),
    check('norm_runs_failed_ck', sql`(${t.state} = 'FAILED') = (${t.failReason} is not null)`),
    // at most one run in flight per (key version, spec version, kind): a repeated request gets the same run back
    uniqueIndex('norm_runs_inflight_uq').on(t.examId, t.keyVersion, t.specVersion, t.final).where(sql`state = 'RUNNING'`),
    index('norm_runs_exam_seq_idx').on(t.examId, t.runSeq),
  ],
);

/** A normalised mark and everything it came from. Append-only; one per (run, sheet). */
export const normMarks = pgTable(
  'norm_marks',
  {
    examId: text('exam_id').notNull(),
    normRunId: text('norm_run_id')
      .notNull()
      .references(() => normRuns.normRunId),
    sheetId: text('sheet_id').notNull(),
    sheetRev: integer('sheet_rev').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    shift: smallint('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    specVersion: integer('spec_version').notNull(),
    rawX100: integer('raw_x100').notNull(),
    correct: smallint('correct').notNull(),
    wrong: smallint('wrong').notNull(),
    blank: smallint('blank').notNull(),
    bonus: smallint('bonus').notNull(),
    normalisedX100: integer('normalised_x100').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.normRunId, t.sheetId] }),
    foreignKey({ columns: [t.examId, t.sheetId, t.sheetRev], foreignColumns: [sheetRevisions.examId, sheetRevisions.sheetId, sheetRevisions.rev], name: 'norm_marks_sheet_revision_fk' }),
    index('norm_marks_sheet_idx').on(t.examId, t.sheetId),
    index('norm_marks_candidate_idx').on(t.examId, t.candidateId),
  ],
);

/** Which norm runs results published (result.published + result.revision_staged): gates what candidates may see. */
export const publishedRuns = pgTable(
  'published_runs',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    normRunId: text('norm_run_id'),
    publishAt: timestamp('publish_at', { withTimezone: true }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.examId, t.revision] })],
);
