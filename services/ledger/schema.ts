import { bigserial, index, integer, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';

export * from '../../libs/kernel/src/kernel-schema';

/**
 * Append-only history of every event of every version, exactly as it travelled. This is what
 * read models are rebuilt from, what a trace is assembled from, and what an auditor reads.
 */
export const eventLog = pgTable(
  'event_log',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    eventId: text('event_id').notNull(),
    version: integer('version').notNull(),
    type: text('type').notNull(),
    examId: text('exam_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    producer: text('producer').notNull(),
    traceId: text('trace_id').notNull(),
    causationId: text('causation_id'),
    key: text('key'),
    subjects: text('subjects').array(),
    payload: jsonb('payload').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // a dual-published event is stored once per version, never twice for the same version
    unique('event_log_event_version_uq').on(t.eventId, t.version),
    index('event_log_exam_type_seq_idx').on(t.examId, t.type, t.seq),
    index('event_log_trace_idx').on(t.traceId),
    index('event_log_subjects_idx').using('gin', t.subjects),
  ],
);
