import { sql } from 'drizzle-orm';
import { bigserial, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/*
 * Payments database. Money rules live HERE, not only in code:
 *  - intents_one_live_per_slot      at most one live intent per (exam, candidate, purpose, ref)      -> "paid ONCE"
 *  - intents_order_uq               a gateway order belongs to at most one intent
 *  - ledger_entries.ref (unique)    charge:<intentId> / refund:<refundRef> / waiver:<exam>:<candidate> -> structural idempotency
 *  - refund_requests PK refund_ref  an upheld objection can be refunded only once
 *  - gateway_callbacks PK event_id  a callback delivered twice is stored once
 * Migration 0001_guards.sql adds triggers: append-only ledger, refund <= charge, legal status transitions,
 * and "a CAPTURED/DUPLICATE intent has exactly one CHARGE entry (and nothing else has one)" checked at COMMIT.
 */

const ts = (name: string) => timestamp(name, { withTimezone: true });

/** Versioned fee policy (data, not code). Created from exam.created; waiver categories decide who pays nothing. */
export const feePolicy = pgTable(
  'fee_policy',
  {
    examId: text('exam_id').notNull(),
    version: integer('version').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    objectionFeePaise: integer('objection_fee_paise').notNull(),
    waiverCategories: text('waiver_categories').array().notNull(),
    source: text('source').notNull(),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.version] }),
    check('fee_policy_values_ck', sql`${t.version} >= 1 and ${t.amountPaise} >= 0 and ${t.objectionFeePaise} >= 0`),
  ],
);

/** What a candidate owes. One row per (exam, candidate, purpose, ref); `ref_id` is '' for the exam fee and the batch id for objections. */
export const obligations = pgTable(
  'obligations',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    purpose: text('purpose').notNull(),
    refId: text('ref_id').notNull().default(''),
    amountPaise: integer('amount_paise').notNull(),
    policyVersion: integer('policy_version'),
    rollNo: text('roll_no'),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [
    unique('obligations_slot_uq').on(t.examId, t.candidateId, t.purpose, t.refId),
    check('obligations_purpose_ck', sql`${t.purpose} in ('EXAM_FEE','OBJECTION_FEE')`),
    check('obligations_ref_ck', sql`(${t.purpose} = 'EXAM_FEE' and ${t.refId} = '') or (${t.purpose} = 'OBJECTION_FEE' and ${t.refId} <> '')`),
    check('obligations_amount_ck', sql`${t.amountPaise} >= 0`),
  ],
);

/**
 * One attempt to settle an obligation. Statuses: CREATED -> PENDING -> CAPTURED | FAILED | EXPIRED | DISPUTED;
 * WAIVED; DUPLICATE (a capture that was not "the" payment: charged and refunded). `intents_one_live_per_slot`
 * covers CREATED, PENDING, CAPTURED, WAIVED, DISPUTED: a new attempt exists only after FAILED/EXPIRED.
 */
export const intents = pgTable(
  'intents',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    purpose: text('purpose').notNull(),
    refId: text('ref_id').notNull().default(''),
    obligationId: uuid('obligation_id')
      .notNull()
      .references(() => obligations.id),
    attempt: integer('attempt').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').notNull(),
    orderId: text('order_id'),
    checkoutUrl: text('checkout_url'),
    gatewayStatus: text('gateway_status'),
    capturedAmountPaise: integer('captured_amount_paise'),
    gatewayRef: text('gateway_ref'),
    failReason: text('fail_reason'),
    disputeDetail: text('dispute_detail'),
    verifyAttempts: integer('verify_attempts').notNull().default(0),
    nextVerifyAt: ts('next_verify_at'),
    lastVerifiedAt: ts('last_verified_at'),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    capturedAt: ts('captured_at'),
  },
  (t) => [
    uniqueIndex('intents_one_live_per_slot')
      .on(t.examId, t.candidateId, t.purpose, t.refId)
      .where(sql`${t.status} in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED')`),
    uniqueIndex('intents_order_uq').on(t.orderId).where(sql`${t.orderId} is not null`),
    unique('intents_attempt_uq').on(t.obligationId, t.attempt),
    index('intents_candidate_idx').on(t.examId, t.candidateId),
    index('intents_due_idx').on(t.examId, t.nextVerifyAt).where(sql`${t.status} in ('CREATED','PENDING')`),
    check('intents_status_ck', sql`${t.status} in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED','FAILED','EXPIRED','DUPLICATE')`),
    check('intents_purpose_ck', sql`${t.purpose} in ('EXAM_FEE','OBJECTION_FEE')`),
    check('intents_amount_ck', sql`${t.amountPaise} >= 0 and (${t.capturedAmountPaise} is null or ${t.capturedAmountPaise} >= 0)`),
    // amount sanity is a database rule: only a capture of exactly the intent's amount can be "the payment"
    check('intents_captured_amount_ck', sql`${t.status} <> 'CAPTURED' or ${t.capturedAmountPaise} = ${t.amountPaise}`),
    check('intents_waived_ck', sql`${t.status} <> 'WAIVED' or ${t.orderId} is null`),
  ],
);

/** Append-only money ledger. Signs: CHARGE > 0 (money in), REFUND < 0 (money back), WAIVER = 0 (no cash moved; the waived amount is in meta). */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: uuid('id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    intentId: uuid('intent_id')
      .notNull()
      .references(() => intents.id),
    kind: text('kind').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    ref: text('ref').notNull().unique(),
    purpose: text('purpose').notNull(),
    refId: text('ref_id').notNull().default(''),
    reason: text('reason'),
    gatewayRef: text('gateway_ref'),
    /** id of the outbox event emitted in the same transaction (payment.captured / payment.refunded / payment.waived) */
    eventId: uuid('event_id'),
    meta: jsonb('meta').notNull().default({}),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('ledger_seq_uq').on(t.seq),
    uniqueIndex('ledger_event_uq').on(t.eventId).where(sql`${t.eventId} is not null`),
    index('ledger_candidate_idx').on(t.examId, t.candidateId),
    index('ledger_intent_idx').on(t.intentId),
    check('ledger_kind_ck', sql`${t.kind} in ('CHARGE','REFUND','WAIVER')`),
    check(
      'ledger_sign_ck',
      sql`(${t.kind} = 'CHARGE' and ${t.amountPaise} > 0) or (${t.kind} = 'REFUND' and ${t.amountPaise} < 0) or (${t.kind} = 'WAIVER' and ${t.amountPaise} = 0)`,
    ),
  ],
);

/** A refund we owe. refund_ref is the primary key: `objection:<objectionId>` (an upheld objection) or `dup:<intentId>` (a duplicate capture). */
export const refundRequests = pgTable(
  'refund_requests',
  {
    refundRef: text('refund_ref').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    reason: text('reason').notNull(),
    purpose: text('purpose').notNull(),
    refId: text('ref_id').notNull().default(''),
    objectionId: text('objection_id'),
    keyVersion: integer('key_version'),
    intentId: uuid('intent_id').references(() => intents.id),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status').notNull(),
    gatewayRefundId: text('gateway_refund_id'),
    gatewayStatus: text('gateway_status'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at'),
    lastError: text('last_error'),
    requestedAt: ts('requested_at').notNull(),
    processedAt: ts('processed_at'),
  },
  (t) => [
    index('refund_requests_due_idx').on(t.examId, t.nextAttemptAt).where(sql`${t.status} = 'PENDING'`),
    index('refund_requests_candidate_idx').on(t.examId, t.candidateId),
    index('refund_requests_intent_idx').on(t.intentId),
    check('refund_amount_ck', sql`${t.amountPaise} > 0`),
    check('refund_status_ck', sql`${t.status} in ('PENDING','PROCESSED','REJECTED')`),
    check('refund_reason_ck', sql`${t.reason} in ('OBJECTION_UPHELD','DUPLICATE_CHARGE')`),
  ],
);

/** Every signed gateway callback we accepted, deduplicated by the gateway's eventId. A callback is only a trigger to verify. */
export const gatewayCallbacks = pgTable(
  'gateway_callbacks',
  {
    eventId: text('event_id').primaryKey(),
    examId: text('exam_id').notNull(),
    type: text('type').notNull(),
    orderId: text('order_id'),
    receipt: text('receipt'),
    amountPaise: integer('amount_paise'),
    intentId: uuid('intent_id'),
    refundRef: text('refund_ref'),
    occurredAt: text('occurred_at'),
    receivedAt: ts('received_at').notNull(),
    deliveries: integer('deliveries').notNull().default(1),
    lastDeliveredAt: ts('last_delivered_at').notNull(),
    /** a success claim stays unresolved until the money it announces is accounted for (own order verified, or extra order settled) */
    resolvedAt: ts('resolved_at'),
    nextVerifyAt: ts('next_verify_at'),
    verifyAttempts: integer('verify_attempts').notNull().default(0),
    payload: jsonb('payload').notNull(),
  },
  (t) => [
    index('gateway_callbacks_intent_idx').on(t.intentId),
    index('gateway_callbacks_order_idx').on(t.orderId),
    index('gateway_callbacks_exam_idx').on(t.examId, t.type),
    index('gateway_callbacks_open_idx')
      .on(t.examId, t.nextVerifyAt)
      .where(sql`${t.resolvedAt} is null and ${t.type} = 'payment.captured'`),
  ],
);
