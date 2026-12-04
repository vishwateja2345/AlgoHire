import { QUEUES } from '@ph/contracts';
import { emit, enqueue, uuid, uuidv5 } from '@ph/kernel';
import type { Clock, Pool, Queryable, Tx } from '@ph/kernel';
import type { PaymentsConfig } from './config';
import type { IntentStatus, Purpose, SlotFacts } from './domain';
import type { GatewayClient } from './gateway';

export interface Deps {
  pool: Pool;
  clock: Clock;
  gateway: GatewayClient;
  cfg: PaymentsConfig;
  /** test hook: called at named points inside transactions; throwing there simulates the process dying at that instant */
  failpoint?: (name: string) => void;
}

export interface IntentRow {
  id: string;
  examId: string;
  candidateId: string;
  purpose: Purpose;
  refId: string;
  obligationId: string;
  attempt: number;
  amountPaise: number;
  status: IntentStatus;
  orderId: string | null;
  checkoutUrl: string | null;
  gatewayStatus: string | null;
  capturedAmountPaise: number | null;
  gatewayRef: string | null;
  failReason: string | null;
  disputeDetail: string | null;
  verifyAttempts: number;
  nextVerifyAt: Date | null;
  lastVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  capturedAt: Date | null;
}

export const INTENT_COLS = `id, exam_id as "examId", candidate_id as "candidateId", purpose, ref_id as "refId", obligation_id as "obligationId", attempt,
  amount_paise as "amountPaise", status, order_id as "orderId", checkout_url as "checkoutUrl", gateway_status as "gatewayStatus",
  captured_amount_paise as "capturedAmountPaise", gateway_ref as "gatewayRef", fail_reason as "failReason", dispute_detail as "disputeDetail",
  verify_attempts as "verifyAttempts", next_verify_at as "nextVerifyAt", last_verified_at as "lastVerifiedAt", created_at as "createdAt",
  updated_at as "updatedAt", captured_at as "capturedAt"`;

export interface ObligationRow {
  id: string;
  examId: string;
  candidateId: string;
  purpose: Purpose;
  refId: string;
  amountPaise: number;
  policyVersion: number | null;
  rollNo: string | null;
  createdAt: Date;
}
export const OBLIGATION_COLS = `id, exam_id as "examId", candidate_id as "candidateId", purpose, ref_id as "refId", amount_paise as "amountPaise",
  policy_version as "policyVersion", roll_no as "rollNo", created_at as "createdAt"`;

export interface LedgerRow {
  seq: number;
  id: string;
  examId: string;
  candidateId: string;
  intentId: string;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  amountPaise: number;
  ref: string;
  purpose: Purpose;
  refId: string;
  reason: string | null;
  gatewayRef: string | null;
  eventId: string | null;
  meta: Record<string, unknown>;
  createdAt: Date;
}
export const LEDGER_COLS = `seq, id, exam_id as "examId", candidate_id as "candidateId", intent_id as "intentId", kind, amount_paise as "amountPaise", ref, purpose,
  ref_id as "refId", reason, gateway_ref as "gatewayRef", event_id as "eventId", meta, created_at as "createdAt"`;

export interface RefundRow {
  refundRef: string;
  examId: string;
  candidateId: string;
  reason: 'OBJECTION_UPHELD' | 'DUPLICATE_CHARGE';
  purpose: Purpose;
  refId: string;
  objectionId: string | null;
  keyVersion: number | null;
  intentId: string | null;
  amountPaise: number;
  status: 'PENDING' | 'PROCESSED' | 'REJECTED';
  gatewayRefundId: string | null;
  gatewayStatus: string | null;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  requestedAt: Date;
  processedAt: Date | null;
}
export const REFUND_COLS = `refund_ref as "refundRef", exam_id as "examId", candidate_id as "candidateId", reason, purpose, ref_id as "refId", objection_id as "objectionId",
  key_version as "keyVersion", intent_id as "intentId", amount_paise as "amountPaise", status, gateway_refund_id as "gatewayRefundId", gateway_status as "gatewayStatus",
  attempts, next_attempt_at as "nextAttemptAt", last_error as "lastError", requested_at as "requestedAt", processed_at as "processedAt"`;

/* ------------------------------------------------------------------ views (what the API returns) */

export const MESSAGE_PENDING_UNKNOWN = 'payment pending verification – do not pay again';
export const MESSAGE_DISPUTED = 'payment is under review by finance – do not pay again';

export interface IntentView {
  id: string;
  purpose: Purpose;
  refId: string | null;
  status: IntentStatus;
  amountPaise: number;
  attempt: number;
  orderId: string | null;
  checkoutUrl: string | null;
  capturedAmountPaise: number | null;
  failReason: string | null;
  createdAt: string;
  capturedAt: string | null;
  message?: string;
}

export function intentView(r: IntentRow): IntentView {
  const v: IntentView = {
    id: r.id,
    purpose: r.purpose,
    refId: r.refId || null,
    status: r.status,
    amountPaise: r.amountPaise,
    attempt: r.attempt,
    orderId: r.orderId,
    checkoutUrl: r.checkoutUrl,
    capturedAmountPaise: r.capturedAmountPaise,
    failReason: r.failReason,
    createdAt: r.createdAt.toISOString(),
    capturedAt: r.capturedAt?.toISOString() ?? null,
  };
  if ((r.status === 'CREATED' || r.status === 'PENDING') && !r.orderId) v.message = MESSAGE_PENDING_UNKNOWN;
  else if (r.status === 'DISPUTED') v.message = MESSAGE_DISPUTED;
  return v;
}

export const ledgerView = (l: LedgerRow, o: { internal?: boolean } = {}) => ({
  id: l.id,
  seq: l.seq,
  intentId: l.intentId,
  kind: l.kind,
  amountPaise: l.amountPaise,
  ref: l.ref,
  purpose: l.purpose,
  refId: l.refId || null,
  reason: l.reason,
  createdAt: l.createdAt.toISOString(),
  // gateway references and the audit meta (who resolved a dispute, waiver certificate numbers...) are for staff only
  ...(o.internal ? { gatewayRef: l.gatewayRef, meta: l.meta } : {}),
});

/* ------------------------------------------------------------------ low-level helpers */

export async function loadIntent(q: Queryable, id: string, forUpdate = false): Promise<IntentRow | null> {
  const { rows } = await q.query<IntentRow>(`select ${INTENT_COLS} from intents where id = $1${forUpdate ? ' for update' : ''}`, [id]);
  return rows[0] ?? null;
}

/**
 * Every state change of one (candidate, purpose, ref) slot happens while holding this row lock, so the decisions that
 * are taken from "the other intents of the slot" are taken on a stable picture. The partial unique index remains the backstop.
 */
export async function lockSlot(tx: Tx, obligationId: string): Promise<void> {
  await tx.query('select 1 from obligations where id = $1 for update', [obligationId]);
}

export async function slotFacts(q: Queryable, obligationId: string, exceptIntentId: string): Promise<SlotFacts> {
  const { rows } = await q.query<{ status: IntentStatus }>(`select status from intents where obligation_id = $1 and id <> $2`, [obligationId, exceptIntentId]);
  return {
    otherSettled: rows.some((r) => r.status === 'CAPTURED' || r.status === 'WAIVED'),
    otherLive: rows.some((r) => r.status === 'CREATED' || r.status === 'PENDING' || r.status === 'DISPUTED'),
  };
}

export interface LedgerInsert {
  examId: string;
  candidateId: string;
  intentId: string;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  amountPaise: number;
  ref: string;
  purpose: Purpose;
  refId: string;
  reason?: string | null;
  gatewayRef?: string | null;
  eventId?: string | null;
  meta?: Record<string, unknown>;
  createdAt: Date;
}

export async function insertLedger(tx: Tx, e: LedgerInsert): Promise<void> {
  await tx.query(
    `insert into ledger_entries (id, exam_id, candidate_id, intent_id, kind, amount_paise, ref, purpose, ref_id, reason, gateway_ref, event_id, meta, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [uuid(), e.examId, e.candidateId, e.intentId, e.kind, e.amountPaise, e.ref, e.purpose, e.refId, e.reason ?? null, e.gatewayRef ?? null, e.eventId ?? null, JSON.stringify(e.meta ?? {}), e.createdAt],
  );
}

/** A verification of one intent. `id` makes the job deterministic when the same logical trigger can be raised twice (a callback). */
export async function enqueueVerify(tx: Queryable, a: { intentId: string; examId: string; trigger: string; orderHint?: string | null; eventId?: string | null; id?: string }): Promise<void> {
  await enqueue(tx, {
    queue: QUEUES.jobsPaymentsVerify,
    examId: a.examId,
    payload: { intentId: a.intentId, trigger: a.trigger, orderHint: a.orderHint ?? null, eventId: a.eventId ?? null },
    key: a.intentId,
    id: a.id,
  });
}

export async function enqueueRefund(tx: Queryable, a: { refundRef: string; examId: string; trigger: string; id?: string }): Promise<void> {
  await enqueue(tx, { queue: QUEUES.jobsPaymentsRefund, examId: a.examId, payload: { refundRef: a.refundRef, trigger: a.trigger }, key: a.refundRef, id: a.id });
}

/*
 * Deterministic job ids: the same logical trigger raised twice (a callback delivered twice, a decision re-delivered) queues ONE
 * job, because the outbox ignores a second row with the same id. The id is scoped by exam so unrelated exams never collide.
 */
export const callbackJobId = (kind: 'verify' | 'refund', examId: string, eventId: string): string => uuidv5(`payments:${kind}:callback:${examId}:${eventId}`);
export const firstJobId = (kind: 'verify' | 'refund', examId: string, key: string): string => uuidv5(`payments:${kind}:first:${examId}:${key}`);

export async function emitAlert(tx: Queryable, examId: string, a: { kind: string; severity: 'info' | 'warning' | 'critical'; subject: string; message: string; ref?: Record<string, unknown> }): Promise<void> {
  await emit(tx, { type: 'ops.alert', examId, payload: { kind: a.kind, severity: a.severity, service: 'payments', subject: a.subject, message: a.message, ref: a.ref ?? {} } });
}

export const addSeconds = (d: Date, s: number): Date => new Date(d.getTime() + s * 1000);
