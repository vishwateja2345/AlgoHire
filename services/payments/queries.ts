import { notFound } from '@ph/kernel';
import { INTENT_COLS, LEDGER_COLS, REFUND_COLS, intentView, ledgerView } from './types';
import type { Deps, IntentRow, LedgerRow, RefundRow } from './types';
import { latestPolicy } from './inputs';

/* Read models for the API (candidate, finance). Nothing here changes state. */

/** Candidates see the state of their refunds; gateway references, retry counters and error texts are for staff. */
const refundView = (r: RefundRow, o: { internal?: boolean } = {}) => ({
  refundRef: r.refundRef,
  reason: r.reason,
  purpose: r.purpose,
  refId: r.refId || null,
  objectionId: r.objectionId,
  amountPaise: r.amountPaise,
  status: r.status,
  requestedAt: r.requestedAt.toISOString(),
  processedAt: r.processedAt?.toISOString() ?? null,
  ...(o.internal ? { candidateId: r.candidateId, intentId: r.intentId, gatewayRefundId: r.gatewayRefundId, attempts: r.attempts, lastError: r.lastError } : {}),
});

export async function candidateView(d: Deps, examId: string, candidateId: string) {
  const [obligations, intents, ledger, refunds] = await Promise.all([
    d.pool.query(
      `select o.id, o.purpose, o.ref_id as "refId", o.amount_paise as "amountPaise", o.created_at as "createdAt",
              case when exists (select 1 from intents i where i.obligation_id = o.id and i.status = 'CAPTURED') then 'PAID'
                   when exists (select 1 from intents i where i.obligation_id = o.id and i.status = 'WAIVED') then 'WAIVED'
                   when exists (select 1 from intents i where i.obligation_id = o.id and i.status in ('CREATED','PENDING')) then 'IN_PROGRESS'
                   when exists (select 1 from intents i where i.obligation_id = o.id and i.status = 'DISPUTED') then 'UNDER_REVIEW'
                   else 'OPEN' end as status
         from obligations o where o.exam_id = $1 and o.candidate_id = $2 order by o.created_at, o.id`,
      [examId, candidateId],
    ),
    d.pool.query<IntentRow>(`select ${INTENT_COLS} from intents where exam_id = $1 and candidate_id = $2 order by created_at, attempt`, [examId, candidateId]),
    d.pool.query<LedgerRow>(`select ${LEDGER_COLS} from ledger_entries where exam_id = $1 and candidate_id = $2 order by seq`, [examId, candidateId]),
    d.pool.query<RefundRow>(`select ${REFUND_COLS} from refund_requests where exam_id = $1 and candidate_id = $2 order by requested_at`, [examId, candidateId]),
  ]);
  const charged = ledger.rows.filter((l) => l.kind === 'CHARGE').reduce((s, l) => s + l.amountPaise, 0);
  const refunded = ledger.rows.filter((l) => l.kind === 'REFUND').reduce((s, l) => s - l.amountPaise, 0);
  return {
    examId,
    candidateId,
    obligations: obligations.rows.map((o) => ({ ...o, refId: o.refId || null, createdAt: o.createdAt.toISOString() })),
    intents: intents.rows.map(intentView),
    ledger: ledger.rows.map((l) => ledgerView(l)),
    refunds: refunds.rows.map((r) => refundView(r)),
    totals: { chargedPaise: charged, refundedPaise: refunded, netPaidPaise: charged - refunded },
  };
}

/** One payment with its money trail. `viewer`: the signed-in candidate (sees only their own, without staff-only fields) or staff. */
export async function intentDetail(d: Deps, examId: string, intentId: string, viewer: { candidateId: string } | { staff: true }) {
  const { rows } = await d.pool.query<IntentRow>(`select ${INTENT_COLS} from intents where id = $1 and exam_id = $2`, [intentId, examId]);
  const intent = rows[0];
  // someone else's payment does not exist for you
  if (!intent || ('candidateId' in viewer && intent.candidateId !== viewer.candidateId)) throw notFound('no such payment', 'INTENT_NOT_FOUND');
  const staff = 'staff' in viewer;
  const [ledger, refunds, callbacks] = await Promise.all([
    d.pool.query<LedgerRow>(`select ${LEDGER_COLS} from ledger_entries where intent_id = $1 order by seq`, [intentId]),
    d.pool.query<RefundRow>(`select ${REFUND_COLS} from refund_requests where intent_id = $1 order by requested_at`, [intentId]),
    staff
      ? d.pool.query(`select event_id as "eventId", type, order_id as "orderId", received_at as "receivedAt", deliveries, resolved_at as "resolvedAt" from gateway_callbacks where intent_id = $1 order by received_at`, [intentId])
      : Promise.resolve({ rows: [] }),
  ]);
  const base = { intent: intentView(intent), ledger: ledger.rows.map((l) => ledgerView(l, { internal: staff })), refunds: refunds.rows.map((r) => refundView(r, { internal: staff })) };
  return staff ? { ...base, callbacks: callbacks.rows, gatewayStatus: intent.gatewayStatus, verifyAttempts: intent.verifyAttempts, disputeDetail: intent.disputeDetail } : base;
}

export async function ledgerPage(d: Deps, examId: string, q: { candidateId?: string; kind?: string; limit: number; cursor?: number }) {
  const { rows } = await d.pool.query<LedgerRow>(
    `select ${LEDGER_COLS} from ledger_entries
      where exam_id = $1 and ($2::text is null or candidate_id = $2) and ($3::text is null or kind = $3) and ($4::bigint is null or seq > $4)
      order by seq limit $5`,
    [examId, q.candidateId ?? null, q.kind ?? null, q.cursor ?? null, q.limit + 1],
  );
  const page = rows.slice(0, q.limit);
  return { entries: page.map((l) => ({ candidateId: l.candidateId, ...ledgerView(l, { internal: true }) })), nextCursor: rows.length > q.limit ? page[page.length - 1]!.seq : null };
}

export async function disputeList(d: Deps, examId: string) {
  const { rows } = await d.pool.query<IntentRow & { claims: number }>(
    `select ${INTENT_COLS}, (select count(*)::int from gateway_callbacks c where c.intent_id = intents.id and c.type = 'payment.captured') as claims
       from intents where exam_id = $1 and status = 'DISPUTED' order by updated_at`,
    [examId],
  );
  return { disputes: rows.map((r) => ({ intent: intentView(r), candidateId: r.candidateId, detail: r.disputeDetail, successCallbacks: r.claims, since: r.updatedAt.toISOString() })) };
}

export async function refundList(d: Deps, examId: string, status?: string) {
  const { rows } = await d.pool.query<RefundRow>(`select ${REFUND_COLS} from refund_requests where exam_id = $1 and ($2::text is null or status = $2) order by requested_at limit 1000`, [examId, status ?? null]);
  return { refunds: rows.map((r) => refundView(r, { internal: true })) };
}

export async function summary(d: Deps, examId: string) {
  const [byStatus, ledger, refunds, callbacks, policy] = await Promise.all([
    d.pool.query<{ purpose: string; status: string; n: number }>(`select purpose, status, count(*)::int as n from intents where exam_id = $1 group by 1, 2`, [examId]),
    d.pool.query<{ purpose: string; kind: string; reason: string | null; n: number; total: number }>(
      `select purpose, kind, reason, count(*)::int as n, coalesce(sum(amount_paise), 0)::int as total from ledger_entries where exam_id = $1 group by 1, 2, 3`,
      [examId],
    ),
    d.pool.query<{ status: string; reason: string; n: number; total: number }>(`select status, reason, count(*)::int as n, coalesce(sum(amount_paise), 0)::int as total from refund_requests where exam_id = $1 group by 1, 2`, [examId]),
    d.pool.query<{ received: number; deliveries: number; unresolved: number }>(
      `select count(*)::int as received, coalesce(sum(deliveries), 0)::int as deliveries, count(*) filter (where resolved_at is null and type = 'payment.captured')::int as unresolved from gateway_callbacks where exam_id = $1`,
      [examId],
    ),
    latestPolicy(d.pool, examId),
  ]);
  const intents: Record<string, Record<string, number>> = {};
  for (const r of byStatus.rows) (intents[r.purpose] ??= {})[r.status] = r.n;
  const money = (purpose: string) => {
    const rows = ledger.rows.filter((l) => l.purpose === purpose);
    const charged = rows.filter((l) => l.kind === 'CHARGE').reduce((s, l) => s + l.total, 0);
    const refunded = rows.filter((l) => l.kind === 'REFUND').reduce((s, l) => s - l.total, 0);
    return { chargedPaise: charged, refundedPaise: refunded, netPaise: charged - refunded, waivers: rows.filter((l) => l.kind === 'WAIVER').reduce((s, l) => s + l.n, 0) };
  };
  const refundBuckets: Record<string, { count: number; paise: number }> = {};
  for (const r of refunds.rows) {
    const b = (refundBuckets[r.status] ??= { count: 0, paise: 0 });
    b.count += r.n;
    b.paise += r.total;
  }
  const disputed = Object.values(intents).reduce((s, m) => s + (m.DISPUTED ?? 0), 0);
  return {
    examId,
    policy: policy && { version: policy.version, amountPaise: policy.amountPaise, objectionFeePaise: policy.objectionFeePaise, waiverCategories: policy.waiverCategories },
    intents: { byPurposeAndStatus: intents },
    ledger: {
      byKind: ledger.rows.map((l) => ({ purpose: l.purpose, kind: l.kind, reason: l.reason, count: l.n, totalPaise: l.total })),
      examFee: money('EXAM_FEE'),
      objectionFee: money('OBJECTION_FEE'),
      chargedPaise: money('EXAM_FEE').chargedPaise + money('OBJECTION_FEE').chargedPaise,
      refundedPaise: money('EXAM_FEE').refundedPaise + money('OBJECTION_FEE').refundedPaise,
      netPaise: money('EXAM_FEE').netPaise + money('OBJECTION_FEE').netPaise,
    },
    refunds: { byStatus: refundBuckets, byReason: refunds.rows.map((r) => ({ reason: r.reason, status: r.status, count: r.n, paise: r.total })) },
    disputes: { open: disputed },
    callbacks: { received: callbacks.rows[0]!.received, deliveries: callbacks.rows[0]!.deliveries, duplicateDeliveries: callbacks.rows[0]!.deliveries - callbacks.rows[0]!.received, unresolvedSuccessClaims: callbacks.rows[0]!.unresolved },
  };
}
