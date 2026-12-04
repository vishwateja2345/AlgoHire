import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/**
 * Notifications: what every candidate must be told, and the proof that they were told exactly once per channel.
 *
 * Invariants carried by the database (not by application code):
 *  - notifications.dedupe_key is UNIQUE: the same business notification exists once, however often its trigger arrives.
 *  - (campaign_id, candidate_id) is UNIQUE per campaign: a candidate cannot be planned twice in one campaign even if a key format drifted.
 *  - deliveries PRIMARY KEY (notification_id, channel): at most one delivery attempt row per channel, so "no duplicate on the same channel" is structural.
 *  - CHECKs tie states to their evidence (SENT needs a vendor id, DELIVERED needs a receipt time, INAPP is always DELIVERED).
 * All business timestamps come from the EXAM clock (passed in by the application), never from now().
 */

export const exams = pgTable('exams', {
  examId: text('exam_id').primaryKey(),
  name: text('name').notNull(),
  shortName: text('short_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const examSettings = pgTable('exam_settings', {
  examId: text('exam_id').primaryKey(),
  /** version-1 admit cards are only announced by message when this is on (9 lakh extra messages are not asked for) */
  notifyCardReady: boolean('notify_card_ready').notNull().default(false),
  /** receipt time-outs for notifications that do not belong to a campaign (cards, refunds, alerts); null = built-in default */
  smsReceiptTimeoutSec: integer('sms_receipt_timeout_sec'),
  waReceiptTimeoutSec: integer('wa_receipt_timeout_sec'),
  onCallPhone: text('on_call_phone'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const contacts = pgTable(
  'contacts',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    rollNo: text('roll_no').notNull(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    email: text('email').notNull(),
    /** monotonic version of the record: an older application.completed never overwrites a newer one */
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

/** Highest admit card version announced per candidate: a late card.issued v2 must not be announced after v3. */
export const cardVersions = pgTable(
  'card_versions',
  {
    examId: text('exam_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    latestVersion: integer('latest_version').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

export const campaigns = pgTable(
  'campaigns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    /** RESULT (everybody) | RESULT_REVISED (only candidates whose outcome changed); decided at publication unless forced by POST /campaigns */
    kind: text('kind'),
    /** COLLECTING (rows arrive, invisible) -> ACTIVE (published; planning + sending) -> COMPLETE (every target reached) | WITHDRAWN */
    state: text('state').notNull().default('COLLECTING'),
    windowSeconds: integer('window_seconds').notNull().default(1800),
    smsRatePerSec: integer('sms_rate_per_sec').notNull().default(100),
    waRatePerSec: integer('wa_rate_per_sec').notNull().default(500),
    smsReceiptTimeoutSec: integer('sms_receipt_timeout_sec'),
    waReceiptTimeoutSec: integer('wa_receipt_timeout_sec'),
    expectedRows: integer('expected_rows'),
    rowsSeen: integer('rows_seen').notNull().default(0),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    /** capacity maths computed once at planning time (see capacity.ts) */
    plan: jsonb('plan'),
    /** targets with sort_key < smsCutoff are planned on SMS, the rest on WhatsApp; null after planning = everybody on SMS */
    smsCutoff: text('sms_cutoff'),
    plannedAt: timestamp('planned_at', { withTimezone: true }),
    planningDoneAt: timestamp('planning_done_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    /** campaign.completed is emitted once: this column is set by the same conditional UPDATE that emits it */
    completionEmittedAt: timestamp('completion_emitted_at', { withTimezone: true }),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('campaigns_exam_revision_uq').on(t.examId, t.revision),
    index('campaigns_open_idx').on(t.examId).where(sql`${t.state} = 'ACTIVE'`),
    check('campaigns_state_ck', sql`${t.state} in ('COLLECTING','ACTIVE','COMPLETE','WITHDRAWN')`),
    check('campaigns_kind_ck', sql`${t.kind} is null or ${t.kind} in ('RESULT','RESULT_REVISED')`),
    check('campaigns_window_ck', sql`${t.windowSeconds} > 0 and ${t.smsRatePerSec} > 0 and ${t.waRatePerSec} > 0`),
    // a campaign only becomes ACTIVE/COMPLETE after the results service announced publication
    check('campaigns_published_ck', sql`${t.state} not in ('ACTIVE','COMPLETE') or ${t.publishedAt} is not null`),
    check('campaigns_completed_ck', sql`${t.state} <> 'COMPLETE' or ${t.completedAt} is not null`),
  ],
);

/** Page accounting: a redelivered or republished result.rows page is applied once. */
export const resultPages = pgTable(
  'result_pages',
  {
    examId: text('exam_id').notNull(),
    revision: integer('revision').notNull(),
    page: integer('page').notNull(),
    rows: integer('rows').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.revision, t.page] })],
);

export const campaignTargets = pgTable(
  'campaign_targets',
  {
    campaignId: uuid('campaign_id').notNull(),
    candidateId: text('candidate_id').notNull(),
    examId: text('exam_id').notNull(),
    rollNo: text('roll_no').notNull(),
    /** md5(candidate_id): the stable order the capacity planner splits by, identical on every rerun */
    sortKey: text('sort_key').notNull(),
    rank: integer('rank').notNull(),
    scoreX100: integer('score_x100').notNull(),
    selected: boolean('selected').notNull(),
    prevRank: integer('prev_rank'),
    prevScoreX100: integer('prev_score_x100'),
    prevSelected: boolean('prev_selected'),
    changed: boolean('changed').notNull().default(false),
    planned: boolean('planned').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.campaignId, t.candidateId] }),
    foreignKey({ columns: [t.campaignId], foreignColumns: [campaigns.id], name: 'campaign_targets_campaign_fk' }),
    index('campaign_targets_unplanned_idx').on(t.campaignId, t.sortKey).where(sql`not ${t.planned}`),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    /** null only for operator alerts (addressed to the on-call contact) */
    candidateId: text('candidate_id'),
    kind: text('kind').notNull(),
    /** the business identity: result:<revision>:<candidateId>, card:<candidateId>:v<version>, refund:<refundRef>, alert:<id> */
    dedupeKey: text('dedupe_key').notNull(),
    campaignId: uuid('campaign_id'),
    /** the channel the capacity planner (or the trigger) chose first; escalation moves down SMS -> WHATSAPP -> INAPP */
    plannedChannel: text('planned_channel').notNull(),
    /** queue priority 0-9: cards 9, fallbacks of bulk 5, bulk 1 */
    priority: smallint('priority').notNull().default(1),
    payload: jsonb('payload').notNull(),
    state: text('state').notNull().default('PENDING'),
    reachedAt: timestamp('reached_at', { withTimezone: true }),
    reachedChannel: text('reached_channel'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('notifications_dedupe_key_uq').on(t.dedupeKey),
    uniqueIndex('notifications_campaign_candidate_uq').on(t.campaignId, t.candidateId).where(sql`${t.campaignId} is not null`),
    foreignKey({ columns: [t.campaignId], foreignColumns: [campaigns.id], name: 'notifications_campaign_fk' }),
    index('notifications_unreached_idx').on(t.campaignId).where(sql`${t.state} = 'PENDING' and ${t.campaignId} is not null`),
    index('notifications_candidate_idx').on(t.examId, t.candidateId, t.createdAt),
    index('notifications_kind_idx').on(t.examId, t.kind, t.state),
    index('notifications_campaign_channel_idx').on(t.campaignId, t.plannedChannel),
    check('notifications_kind_ck', sql`${t.kind} in ('RESULT','RESULT_REVISED','CARD_REISSUED','CARD_READY','REFUND_ISSUED','OPS_ALERT')`),
    check('notifications_state_ck', sql`${t.state} in ('PENDING','REACHED','SUPPRESSED')`),
    check('notifications_channel_ck', sql`${t.plannedChannel} in ('SMS','WHATSAPP')`),
    check('notifications_priority_ck', sql`${t.priority} between 0 and 9`),
    check('notifications_reached_ck', sql`${t.state} <> 'REACHED' or (${t.reachedAt} is not null and ${t.reachedChannel} is not null)`),
    check('notifications_candidate_ck', sql`${t.candidateId} is not null or ${t.kind} = 'OPS_ALERT'`),
  ],
);

export const deliveries = pgTable(
  'deliveries',
  {
    notificationId: uuid('notification_id').notNull(),
    channel: text('channel').notNull(),
    examId: text('exam_id').notNull(),
    campaignId: uuid('campaign_id'),
    /**
     * RESERVED  reserved before the vendor call (the row is the "already attempted" marker; a crash leaves it here)
     * SENT      vendor answered 202 with an id
     * UNKNOWN   ambiguous outcome (timeout / reset): NEVER retried on this channel, the receipt reconciler decides
     * REJECTED  vendor answered 429/503 or was unreachable: definitively not accepted, the only state that may be retried
     * DELIVERED vendor receipt (or INAPP record); FAILED explicit failure receipt; NO_RECEIPT receipt time-out
     */
    state: text('state').notNull(),
    vendorMsgId: text('vendor_msg_id'),
    attempts: integer('attempts').notNull().default(0),
    rejections: integer('rejections').notNull().default(0),
    /** true when this channel is not the one planned first (escalation) */
    fallback: boolean('fallback').notNull().default(false),
    reservedAt: timestamp('reserved_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    receiptAt: timestamp('receipt_at', { withTimezone: true }),
    /** when this channel gave up (FAILED or NO_RECEIPT): the escalation to the next channel is due from here, the sweeper's clock */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    detail: text('detail'),
  },
  (t) => [
    primaryKey({ columns: [t.notificationId, t.channel], name: 'deliveries_notification_channel_pk' }),
    foreignKey({ columns: [t.notificationId], foreignColumns: [notifications.id], name: 'deliveries_notification_fk' }),
    uniqueIndex('deliveries_vendor_msg_uq').on(t.channel, t.vendorMsgId).where(sql`${t.vendorMsgId} is not null`),
    index('deliveries_open_idx').on(t.examId, t.state).where(sql`${t.state} in ('RESERVED','SENT','UNKNOWN')`),
    index('deliveries_sms_sent_idx').on(t.sentAt).where(sql`${t.channel} = 'SMS' and ${t.sentAt} is not null`),
    index('deliveries_campaign_idx').on(t.campaignId, t.channel, t.state),
    index('deliveries_fallback_idx').on(t.campaignId).where(sql`${t.fallback}`),
    index('deliveries_failed_idx').on(t.examId).where(sql`${t.state} in ('NO_RECEIPT','FAILED') and ${t.channel} <> 'INAPP'`),
    check('deliveries_channel_ck', sql`${t.channel} in ('SMS','WHATSAPP','INAPP')`),
    check('deliveries_state_ck', sql`${t.state} in ('RESERVED','SENT','UNKNOWN','REJECTED','DELIVERED','FAILED','NO_RECEIPT')`),
    check('deliveries_inapp_ck', sql`${t.channel} <> 'INAPP' or (${t.state} = 'DELIVERED' and ${t.vendorMsgId} is null)`),
    check('deliveries_rejected_ck', sql`${t.state} <> 'REJECTED' or ${t.vendorMsgId} is null`),
    check('deliveries_sent_ck', sql`${t.state} <> 'SENT' or (${t.vendorMsgId} is not null and ${t.sentAt} is not null)`),
    check('deliveries_delivered_ck', sql`${t.state} <> 'DELIVERED' or ${t.receiptAt} is not null`),
    check('deliveries_receipt_ck', sql`${t.receiptAt} is null or ${t.state} in ('DELIVERED','FAILED')`),
    check('deliveries_closed_ck', sql`${t.closedAt} is null or ${t.state} in ('NO_RECEIPT','FAILED','DELIVERED')`),
  ],
);

export const alerts = pgTable(
  'alerts',
  {
    /** the ops.alert event id: a redelivered alert is stored once */
    id: text('id').primaryKey(),
    examId: text('exam_id').notNull(),
    kind: text('kind').notNull(),
    severity: text('severity').notNull(),
    service: text('service').notNull(),
    subject: text('subject').notNull(),
    message: text('message').notNull(),
    ref: jsonb('ref').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    ackedBy: text('acked_by'),
    ackedAt: timestamp('acked_at', { withTimezone: true }),
    /** notification id of the on-call SMS (critical alerts only) */
    smsNotificationId: uuid('sms_notification_id'),
  },
  (t) => [
    index('alerts_exam_created_idx').on(t.examId, t.createdAt),
    index('alerts_open_idx').on(t.examId, t.createdAt).where(sql`${t.ackedBy} is null`),
    check('alerts_severity_ck', sql`${t.severity} in ('info','warning','critical')`),
    check('alerts_ack_ck', sql`(${t.ackedBy} is null) = (${t.ackedAt} is null)`),
  ],
);
