import { sql } from 'drizzle-orm';
import { boolean, check, customType, foreignKey, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/**
 * Allocation owns the truth about who sits where. The database enforces the invariants, not the code:
 *  - slots.assigned <= capacity (CHECK) and the counters are maintained by triggers on `assignments`
 *    (see drizzle/0001_invariants.sql), so no writer can ever put more candidates in a slot than it has seats;
 *  - PRIMARY KEY (exam_id, candidate_id) = "each candidate holds exactly one seat";
 *  - UNIQUE (exam_id, centre_id, shift, seat_no) = "no seat is given twice";
 *  - a cancelled centre has capacity 0 forever (CHECKs + trigger), so nobody can be seated in it.
 */

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/** exam.created: which shifts exist (slots are created per shift) and the seed of the current allocation. */
export const exams = pgTable('exams', {
  examId: text('exam_id').primaryKey(),
  name: text('name').notNull().default(''),
  shifts: jsonb('shifts').notNull(),
  shiftIds: smallint('shift_ids').array().notNull(),
  /** seed of the last FULL layout; cancellations reuse it so their tie-breaks agree with it */
  seed: text('seed').notNull().default('ssrb'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const centres = pgTable(
  'centres',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    name: text('name').notNull(),
    district: text('district').notNull(),
    address: text('address').notNull().default(''),
    seatsPerShift: integer('seats_per_shift').notNull(),
    groundSeats: integer('ground_seats').notNull().default(0),
    scribeSlots: integer('scribe_slots').notNull().default(0),
    status: text('status').notNull().default('ACTIVE'),
    cancelReason: text('cancel_reason'),
    cancelOperationId: text('cancel_operation_id'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.centreId] }),
    check('centres_status_ck', sql`${t.status} in ('ACTIVE', 'CANCELLED')`),
    check('centres_seats_ck', sql`${t.seatsPerShift} >= 0 and ${t.groundSeats} between 0 and ${t.seatsPerShift} and ${t.scribeSlots} between 0 and ${t.seatsPerShift}`),
    // a cancelled centre has no capacity, ever
    check('centres_cancelled_empty_ck', sql`${t.status} = 'ACTIVE' or ${t.seatsPerShift} = 0`),
    index('centres_district_idx').on(t.examId, t.district),
  ],
);

/** One (centre, shift): the unit whose capacity must never be exceeded. */
export const slots = pgTable(
  'slots',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: smallint('shift').notNull(),
    capacity: integer('capacity').notNull(),
    groundCapacity: integer('ground_capacity').notNull(),
    scribeCapacity: integer('scribe_capacity').notNull(),
    // maintained by triggers on `assignments`; never written by application code
    assigned: integer('assigned').notNull().default(0),
    groundAssigned: integer('ground_assigned').notNull().default(0),
    scribeAssigned: integer('scribe_assigned').notNull().default(0),
    cancelled: boolean('cancelled').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.centreId, t.shift] }),
    foreignKey({ columns: [t.examId, t.centreId], foreignColumns: [centres.examId, centres.centreId], name: 'slots_centre_fk' }),
    check('slots_capacity_ck', sql`${t.capacity} >= 0 and ${t.groundCapacity} between 0 and ${t.capacity} and ${t.scribeCapacity} between 0 and ${t.capacity}`),
    check('slots_assigned_le_capacity_ck', sql`${t.assigned} between 0 and ${t.capacity}`),
    check('slots_ground_assigned_ck', sql`${t.groundAssigned} between 0 and ${t.groundCapacity} and ${t.groundAssigned} <= ${t.assigned}`),
    check('slots_scribe_assigned_ck', sql`${t.scribeAssigned} between 0 and ${t.scribeCapacity} and ${t.scribeAssigned} <= ${t.assigned}`),
    check('slots_cancelled_empty_ck', sql`not ${t.cancelled} or ${t.capacity} = 0`),
  ],
);

/** Local copy of the eligible applicants (application.completed) with a withdrawal tombstone. */
export const applicants = pgTable(
  'applicants',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
    districtPrefs: text('district_prefs').array().notNull().default(sql`'{}'::text[]`),
    needsGround: boolean('needs_ground').notNull().default(false),
    needsScribe: boolean('needs_scribe').notNull().default(false),
    status: text('status').notNull().default('ACTIVE'),
    /** highest assignment version ever released/replaced; the live assignment is always seatVersion + 1 */
    seatVersion: integer('seat_version').notNull().default(0),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawReason: text('withdraw_reason'),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    check('applicants_status_ck', sql`${t.status} in ('ACTIVE', 'WITHDRAWN')`),
    index('applicants_status_idx').on(t.examId, t.status),
    index('applicants_roll_idx').on(t.examId, t.rollNo),
  ],
);

/**
 * Who sits where. No foreign keys on purpose (900k-row bulk writes): the statement-level triggers validate
 * slot existence, seat range, the ground flag, applicant status and version monotonicity set-based.
 */
export const assignments = pgTable(
  'assignments',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: smallint('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    ground: boolean('ground').notNull(),
    scribe: boolean('scribe').notNull(),
    needsGround: boolean('needs_ground').notNull().default(false),
    fallback: boolean('fallback').notNull().default(false),
    assignmentVersion: integer('assignment_version').notNull(),
    runId: text('run_id').notNull(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }), // each candidate holds exactly one seat
    unique('assignments_seat_uq').on(t.examId, t.centreId, t.shift, t.seatNo), // no seat twice
    check('assignments_seat_ck', sql`${t.seatNo} >= 1 and ${t.assignmentVersion} >= 1`),
    check('assignments_need_ground_ck', sql`not ${t.needsGround} or ${t.ground}`), // a ground-floor need is never given an upstairs seat
    index('assignments_run_idx').on(t.examId, t.runId),
  ],
);

/** Applicants that were considered by a run and could not be seated (with the reason). Disjoint from `assignments` (trigger). */
export const unallocated = pgTable(
  'unallocated',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    reason: text('reason').notNull(),
    runId: text('run_id').notNull(),
    since: timestamp('since', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] }), check('unallocated_reason_ck', sql`${t.reason} in ('CAPACITY', 'NO_ACCESSIBLE_SEAT')`)],
);

/** One row per FULL / TOPUP / CANCEL_MOVE operation (also what GET /operations/:id serves). */
export const runs = pgTable(
  'runs',
  {
    runId: text('run_id').primaryKey(),
    examId: text('exam_id').notNull(),
    kind: text('kind').notNull(),
    seed: text('seed').notNull(),
    replace: boolean('replace').notNull().default(false),
    state: text('state').notNull().default('QUEUED'),
    /** APPLIED: seats were written; UNCHANGED: recomputed result equals the stored one (no-op); REJECTED: would change existing seats without replace */
    outcome: text('outcome'),
    centreId: text('centre_id'),
    reason: text('reason'),
    requestedBy: text('requested_by'),
    inputDigest: text('input_digest'),
    outputDigest: text('output_digest'),
    stats: jsonb('stats'),
    error: jsonb('error'),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    durationMs: integer('duration_ms'),
    /** wall-clock bookkeeping for the stuck-run sweeper (real time, not business time) */
    touchedAt: timestamp('touched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('runs_kind_ck', sql`${t.kind} in ('FULL', 'TOPUP', 'CANCEL_MOVE')`),
    check('runs_state_ck', sql`${t.state} in ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')`),
    check('runs_outcome_ck', sql`${t.outcome} is null or ${t.outcome} in ('APPLIED', 'UNCHANGED', 'REJECTED')`),
    index('runs_exam_idx').on(t.examId, t.createdAt),
    // a centre is cancelled once: asking again returns the same operation
    uniqueIndex('runs_cancel_once_uq').on(t.examId, t.centreId).where(sql`${t.kind} = 'CANCEL_MOVE'`),
    index('runs_open_idx').on(t.touchedAt).where(sql`${t.state} in ('QUEUED', 'RUNNING')`),
  ],
);

/** Compressed input snapshot of an applied FULL run so POST /runs/:id/verify can replay it byte for byte. */
export const runInputs = pgTable('run_inputs', {
  runId: text('run_id').primaryKey(),
  examId: text('exam_id').notNull(),
  snapshot: bytea('snapshot').notNull(),
  bytes: integer('bytes').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
