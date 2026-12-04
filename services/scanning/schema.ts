import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, foreignKey, index, integer, jsonb, pgSequence, pgTable, primaryKey, real, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/**
 * Scanning database. Everything that must hold is a constraint here, so that no code path (API,
 * worker, consumer, a bug, a second replica) can break it:
 *
 *   sheets            UNIQUE(exam_id, roll_no)      one sheet per roll number, however often it is uploaded
 *   sheet_images      PK(exam_id, roll_no, sha)     one stored image per distinct content; exactly one read job per working image
 *   uploads           UNIQUE(batch, roll, sha)      one upload session per (batch, roll, content): re-posting returns the same session
 *   review_items      partial UNIQUE                one open item per (sheet, kind)
 *   attendance        PK(exam_id, candidate_id)     last write wins by (recorded_at, arrival_seq), enforced by the upsert predicate
 */

/** Total order for "ties: later arrival wins" in attendance, independent of clocks. */
export const attendanceArrivalSeq = pgSequence('attendance_arrival_seq', { startWith: 1 });

const ts = (name: string) => timestamp(name, { withTimezone: true });

/** Exam facts this service needs (from exam.created; upserted because it may arrive after other events). */
export const exams = pgTable(
  'exams',
  {
    examId: text('exam_id').primaryKey(),
    questionsPerShift: integer('questions_per_shift').notNull().default(150),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [check('exams_questions_chk', sql`${t.questionsPerShift} > 0`)],
);

/**
 * roll number -> candidate / centre / shift, from seat.assigned / seat.released.
 * `assignment_version` makes assignments apply only when newer. A release carries no version, so it
 * only deactivates the exact seat it names; a release that overtakes its own assignment leaves a
 * tombstone (`release_seat`) that swallows that one assignment (see handlers.ts).
 */
export const rollMap = pgTable(
  'roll_map',
  {
    examId: text('exam_id').notNull(),
    rollNo: text('roll_no').notNull(),
    candidateId: text('candidate_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    assignmentVersion: integer('assignment_version').notNull().default(0),
    active: boolean('active').notNull().default(true),
    releaseSeat: text('release_seat'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.rollNo] }),
    index('roll_map_candidate_idx').on(t.examId, t.candidateId),
    index('roll_map_centre_idx').on(t.examId, t.centreId),
    check('roll_map_shift_chk', sql`${t.shift} between 1 and 9`),
  ],
);

export const batches = pgTable(
  'batches',
  {
    examId: text('exam_id').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    expected: integer('expected').notNull(),
    state: text('state').notNull().default('OPEN'),
    createdAt: ts('created_at').notNull().defaultNow(),
    completedAt: ts('completed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.hubId, t.batchId] }),
    check('batches_state_chk', sql`${t.state} in ('OPEN','COMPLETE')`),
    check('batches_expected_chk', sql`${t.expected} >= 0`),
    check('batches_completed_chk', sql`(${t.state} = 'COMPLETE') = (${t.completedAt} is not null)`),
  ],
);

/** One resumable upload session. Bytes are staged in Redis; this row is the durable record. */
export const uploads = pgTable(
  'uploads',
  {
    uploadId: uuid('upload_id').primaryKey().defaultRandom(),
    examId: text('exam_id').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    rollNo: text('roll_no').notNull(),
    sha256: text('sha256').notNull(),
    size: integer('size').notNull(),
    state: text('state').notNull().default('OPEN'),
    /** STORED (first image) | REPLACED (rescan of a corrupt/unreadable sheet) | DUPLICATE | CONFLICT (second image kept aside) */
    outcome: text('outcome'),
    /** how often the same (batch, roll, content) was posted again after completion: a hub re-uploading a batch */
    reposts: integer('reposts').notNull().default(0),
    createdAt: ts('created_at').notNull().defaultNow(),
    completedAt: ts('completed_at'),
  },
  (t) => [
    foreignKey({ columns: [t.examId, t.hubId, t.batchId], foreignColumns: [batches.examId, batches.hubId, batches.batchId], name: 'uploads_batch_fk' }),
    unique('uploads_session_uq').on(t.examId, t.hubId, t.batchId, t.rollNo, t.sha256),
    index('uploads_roll_idx').on(t.examId, t.rollNo),
    index('uploads_batch_state_idx').on(t.examId, t.hubId, t.batchId, t.state),
    check('uploads_state_chk', sql`${t.state} in ('OPEN','COMPLETE','ABORTED')`),
    check('uploads_outcome_chk', sql`${t.outcome} is null or ${t.outcome} in ('STORED','REPLACED','DUPLICATE','CONFLICT')`),
    check('uploads_complete_outcome_chk', sql`(${t.state} = 'COMPLETE') = (${t.outcome} is not null)`),
    check('uploads_size_chk', sql`${t.size} > 0 and ${t.size} <= 8388608`),
    check('uploads_sha_chk', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * The sheet of one candidate. UNIQUE(exam_id, roll_no) is THE invariant: no matter how many times or by
 * whom a roll is uploaded, there is exactly one row (and sheet_id is a pure function of exam + roll).
 * `status` is the pipeline; `voided` is an overlay; "flagged" is derived from open review items.
 */
export const sheets = pgTable(
  'sheets',
  {
    examId: text('exam_id').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    rollNo: text('roll_no').notNull(),
    candidateId: text('candidate_id'),
    /** shift printed on the sheet (decoded, or given by the human transcriber): the paper that was answered */
    shift: integer('shift'),
    allocatedShift: integer('allocated_shift'),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    status: text('status').notNull().default('RECEIVED'),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    responses: text('responses'),
    readBy: text('read_by'),
    reviewId: uuid('review_id'),
    confidence: real('confidence'),
    reason: text('reason'),
    voided: boolean('voided').notNull().default(false),
    voidReason: text('void_reason'),
    /** per-sheet event revision: consumers apply sheet.* events only when newer */
    rev: integer('rev').notNull().default(0),
    /** true once scoring was told "flagged" and not yet "cleared" */
    flagAnnounced: boolean('flag_announced').notNull().default(false),
    receivedAt: ts('received_at').notNull().defaultNow(),
    readAt: ts('read_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.sheetId] }),
    unique('sheets_roll_uq').on(t.examId, t.rollNo),
    index('sheets_status_idx').on(t.examId, t.status),
    index('sheets_candidate_idx').on(t.examId, t.candidateId),
    index('sheets_batch_idx').on(t.examId, t.hubId, t.batchId),
    check('sheets_status_chk', sql`${t.status} in ('RECEIVED','READ','UNREADABLE','CORRUPT')`),
    check('sheets_read_by_chk', sql`${t.readBy} is null or ${t.readBy} in ('OMR','HUMAN')`),
    check('sheets_read_complete_chk', sql`${t.status} <> 'READ' or (${t.responses} is not null and ${t.readBy} is not null and ${t.shift} is not null)`),
    check('sheets_void_reason_chk', sql`not ${t.voided} or ${t.voidReason} is not null`),
    check('sheets_shift_chk', sql`${t.shift} is null or ${t.shift} between 1 and 9`),
    check('sheets_sha_chk', sql`${t.imageSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Every distinct image ever stored for a roll (nothing is ever overwritten or deleted).
 * `working_since` is set when an image becomes the one that is read; the read job is enqueued in the
 * same transaction, so (images with working_since) == (read jobs enqueued).
 */
export const sheetImages = pgTable(
  'sheet_images',
  {
    examId: text('exam_id').notNull(),
    rollNo: text('roll_no').notNull(),
    imageSha256: text('image_sha256').notNull(),
    imageKey: text('image_key').notNull(),
    /** WORKING | SECOND (conflicting upload kept aside) | SUPERSEDED (replaced or swapped out) | REJECTED (reviewer kept the first) */
    role: text('role').notNull(),
    size: integer('size').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    uploadId: uuid('upload_id'),
    workingSince: ts('working_since'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.rollNo, t.imageSha256] }),
    foreignKey({ columns: [t.examId, t.rollNo], foreignColumns: [sheets.examId, sheets.rollNo], name: 'sheet_images_sheet_fk' }),
    check('sheet_images_role_chk', sql`${t.role} in ('WORKING','SECOND','SUPERSEDED','REJECTED')`),
    check('sheet_images_working_chk', sql`${t.role} <> 'WORKING' or ${t.workingSince} is not null`),
    // at most one working image per sheet
    uniqueIndex('sheet_images_one_working_uq').on(t.examId, t.rollNo).where(sql`${t.role} = 'WORKING'`),
  ],
);

/** Audit trail: every upload decision (accepted, duplicate, conflicting, replacement). One row per upload session. */
export const uploadsLog = pgTable(
  'uploads_log',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    uploadId: uuid('upload_id').notNull(),
    examId: text('exam_id').notNull(),
    hubId: text('hub_id').notNull(),
    batchId: text('batch_id').notNull(),
    rollNo: text('roll_no').notNull(),
    sha256: text('sha256').notNull(),
    outcome: text('outcome').notNull(),
    detail: jsonb('detail').notNull().default(sql`'{}'::jsonb`),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.uploadId], foreignColumns: [uploads.uploadId], name: 'uploads_log_upload_fk' }),
    unique('uploads_log_upload_uq').on(t.uploadId),
    index('uploads_log_roll_idx').on(t.examId, t.rollNo),
  ],
);

export const attendance = pgTable(
  'attendance',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    status: text('status').notNull(),
    /** previous effective status (NULL for the first record): lets the upsert report "effective change" atomically */
    prevStatus: text('prev_status'),
    /** device time of the entry: the LWW key */
    recordedAt: ts('recorded_at').notNull(),
    /** arrival order (sequence): breaks ties between equal recorded_at */
    arrivalSeq: bigint('arrival_seq', { mode: 'number' }).notNull(),
    receivedAt: ts('received_at').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    source: text('source').notNull().default('DEVICE'),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    unique('attendance_roll_uq').on(t.examId, t.rollNo),
    index('attendance_status_idx').on(t.examId, t.status),
    index('attendance_centre_idx').on(t.examId, t.centreId),
    check('attendance_status_chk', sql`${t.status} in ('PRESENT','ABSENT')`),
    check('attendance_source_chk', sql`${t.source} in ('DEVICE','MANUAL')`),
  ],
);

export const reviewItems = pgTable(
  'review_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    examId: text('exam_id').notNull(),
    kind: text('kind').notNull(),
    sheetId: uuid('sheet_id').notNull(),
    rollNo: text('roll_no').notNull(),
    state: text('state').notNull().default('OPEN'),
    claimedBy: text('claimed_by'),
    claimExpiresAt: ts('claim_expires_at'),
    detail: jsonb('detail').notNull().default(sql`'{}'::jsonb`),
    resolution: jsonb('resolution'),
    createdAt: ts('created_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
    resolvedBy: text('resolved_by'),
  },
  (t) => [
    foreignKey({ columns: [t.examId, t.sheetId], foreignColumns: [sheets.examId, sheets.sheetId], name: 'review_items_sheet_fk' }),
    // one OPEN/CLAIMED item per (sheet, kind): detectors can fire repeatedly without piling up work
    uniqueIndex('review_items_open_uq').on(t.examId, t.sheetId, t.kind).where(sql`${t.state} <> 'RESOLVED'`),
    index('review_items_queue_idx').on(t.examId, t.state, t.kind, t.seq),
    index('review_items_seq_idx').on(t.examId, t.seq),
    index('review_items_sheet_idx').on(t.examId, t.sheetId),
    check('review_items_kind_chk', sql`${t.kind} in ('UNREADABLE','CORRUPT','ABSENT_CONFLICT','CONFLICTING_UPLOAD','NOT_ALLOCATED')`),
    check('review_items_state_chk', sql`${t.state} in ('OPEN','CLAIMED','RESOLVED')`),
    check('review_items_resolved_chk', sql`(${t.state} = 'RESOLVED') = (${t.resolvedAt} is not null and ${t.resolution} is not null)`),
    check('review_items_claim_chk', sql`${t.state} <> 'CLAIMED' or (${t.claimedBy} is not null and ${t.claimExpiresAt} is not null)`),
  ],
);
