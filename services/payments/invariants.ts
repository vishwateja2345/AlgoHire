import type { Deps } from './types';

/*
 * GET /internal/exams/:examId/invariants - computed from THIS database only. The tables already refuse most violations
 * (unique indexes, CHECKs, triggers); these checks are the independent audit: they would catch a violation even if a
 * constraint were dropped, a migration skipped, or rows written by hand.
 */

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

const sample = <T>(rows: T[], n = 5): T[] => rows.slice(0, n);

export async function invariants(d: Deps, examId: string): Promise<{ service: 'payments'; checks: InvariantCheck[] }> {
  const q = <T extends object>(sql: string, params: unknown[] = [examId]) => d.pool.query<T>(sql, params).then((r) => r.rows);

  // PAY-1: per candidate the exam fee is charged once, net of duplicate refunds. A duplicate refund that has been requested
  // (PENDING at the gateway) is a compensation in flight, not a violation; an excess with no refund behind it is.
  const fees = await q<{ candidateId: string; feePaise: number; settledCharges: number; netPaise: number; pendingDupRefund: number }>(
    `select o.candidate_id as "candidateId", o.amount_paise as "feePaise",
            count(l.*) filter (where l.kind = 'CHARGE' and i.status = 'CAPTURED')::int as "settledCharges",
            coalesce(sum(l.amount_paise) filter (where l.kind = 'CHARGE' or (l.kind = 'REFUND' and l.reason = 'DUPLICATE_CHARGE')), 0)::int as "netPaise",
            coalesce((select sum(r.amount_paise) from refund_requests r where r.exam_id = o.exam_id and r.candidate_id = o.candidate_id and r.purpose = 'EXAM_FEE' and r.reason = 'DUPLICATE_CHARGE' and r.status = 'PENDING'), 0)::int as "pendingDupRefund"
       from obligations o
       left join intents i on i.obligation_id = o.id
       left join ledger_entries l on l.intent_id = i.id
      where o.exam_id = $1 and o.purpose = 'EXAM_FEE'
      group by o.id, o.exam_id, o.candidate_id, o.amount_paise`,
  );
  const pay1 = fees.filter((f) => f.settledCharges > 1 || f.netPaise - f.pendingDupRefund > f.feePaise);
  const inFlight = fees.filter((f) => f.netPaise > f.feePaise && f.netPaise - f.pendingDupRefund <= f.feePaise).length;

  // PAY-2: refunds happen exactly once per reference and never exceed their charge
  const refundNoLine = await q<{ ref: string }>(
    `select r.refund_ref as ref from refund_requests r where r.exam_id = $1 and r.status = 'PROCESSED' and not exists (select 1 from ledger_entries l where l.ref = 'refund:' || r.refund_ref and l.kind = 'REFUND')`,
  );
  const lineNoRefund = await q<{ ref: string }>(
    `select l.ref from ledger_entries l where l.exam_id = $1 and l.kind = 'REFUND' and not exists (select 1 from refund_requests r where 'refund:' || r.refund_ref = l.ref and r.status = 'PROCESSED')`,
  );
  const overRefund = await q<{ intentId: string; charged: number; refunded: number }>(
    `select intent_id as "intentId", coalesce(sum(amount_paise) filter (where kind = 'CHARGE'), 0)::int as charged, coalesce(-sum(amount_paise) filter (where kind = 'REFUND'), 0)::int as refunded
       from ledger_entries where exam_id = $1 group by intent_id having coalesce(-sum(amount_paise) filter (where kind = 'REFUND'), 0) > coalesce(sum(amount_paise) filter (where kind = 'CHARGE'), 0)`,
  );
  const dupRefundedEvents = await q<{ refundRef: string; n: number }>(
    `select body->'payload'->>'refundRef' as "refundRef", count(*)::int as n from outbox where body->>'type' = 'payment.refunded' and body->>'examId' = $1 group by 1 having count(*) > 1`,
  );
  const refundEventless = await q<{ ref: string }>(`select ref from ledger_entries where exam_id = $1 and kind = 'REFUND' and event_id is null`);
  const refundStats = await q<{ processed: number; pending: number; rejected: number }>(
    `select count(*) filter (where status = 'PROCESSED')::int as processed, count(*) filter (where status = 'PENDING')::int as pending, count(*) filter (where status = 'REJECTED')::int as rejected from refund_requests where exam_id = $1`,
  );
  const pay2Bad = [...refundNoLine, ...lineNoRefund, ...overRefund, ...dupRefundedEvents, ...refundEventless];

  // PAY-3: a CHARGE line exists iff the intent was captured (CAPTURED, or DUPLICATE which is refunded)
  const chargeMismatch = await q<{ id: string; status: string; charges: number }>(
    `select i.id, i.status, count(l.*) filter (where l.kind = 'CHARGE')::int as charges
       from intents i left join ledger_entries l on l.intent_id = i.id where i.exam_id = $1 group by i.id, i.status
     having (i.status in ('CAPTURED','DUPLICATE') and count(l.*) filter (where l.kind = 'CHARGE') <> 1) or (i.status not in ('CAPTURED','DUPLICATE') and count(l.*) filter (where l.kind = 'CHARGE') <> 0)`,
  );
  const captureEventless = await q<{ id: string }>(`select i.id from intents i join ledger_entries l on l.intent_id = i.id and l.kind = 'CHARGE' where i.exam_id = $1 and i.status = 'CAPTURED' and l.event_id is null`);

  // PAY-4: payment.captured is announced at most once per intent (and per candidate/purpose/ref), and only for CAPTURED intents
  const capturedEvents = await q<{ intentId: string; n: number }>(
    `select body->'payload'->>'intentId' as "intentId", count(*)::int as n from outbox where body->>'type' = 'payment.captured' and body->>'examId' = $1 group by 1 having count(*) > 1`,
  );
  const capturedPerSlot = await q<{ candidateId: string; n: number }>(
    `select body->'payload'->>'candidateId' as "candidateId", count(*)::int as n from outbox where body->>'type' = 'payment.captured' and body->>'examId' = $1
      group by body->'payload'->>'candidateId', body->'payload'->>'purpose', coalesce(body->'payload'->>'refId', '') having count(*) > 1`,
  );
  const eventForUncaptured = await q<{ intentId: string }>(
    `select distinct e.body->'payload'->>'intentId' as "intentId" from outbox e join intents i on i.id::text = e.body->'payload'->>'intentId' where e.body->>'type' = 'payment.captured' and e.body->>'examId' = $1 and i.status <> 'CAPTURED'`,
  );
  const capturedEventCount = await q<{ n: number }>(`select count(*)::int as n from outbox where body->>'type' = 'payment.captured' and body->>'examId' = $1`);
  const pay4Bad = [...capturedEvents, ...capturedPerSlot, ...eventForUncaptured];

  // PAY-5: slot integrity: one settled payment per slot, waivers match the ledger, a waived candidate keeps no payment
  const doubleSettled = await q<{ obligationId: string; n: number }>(
    `select obligation_id as "obligationId", count(*)::int as n from intents where exam_id = $1 and status in ('CAPTURED','WAIVED') group by 1 having count(*) > 1`,
  );
  const liveTwice = await q<{ obligationId: string; n: number }>(
    `select obligation_id as "obligationId", count(*)::int as n from intents where exam_id = $1 and status in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED') group by 1 having count(*) > 1`,
  );
  const waiverMismatch = await q<{ id: string }>(
    `select i.id from intents i where i.exam_id = $1 and ((i.status = 'WAIVED' and (select count(*) from ledger_entries l where l.intent_id = i.id and l.kind = 'WAIVER') <> 1)
        or (i.status <> 'WAIVED' and exists (select 1 from ledger_entries l where l.intent_id = i.id and l.kind = 'WAIVER')))`,
  );
  const waivedAndPaid = await q<{ candidateId: string }>(
    `select w.candidate_id as "candidateId" from intents w join intents p on p.obligation_id = w.obligation_id and p.status = 'CAPTURED' where w.exam_id = $1 and w.status = 'WAIVED'`,
  );
  const pay5Bad = [...doubleSettled, ...liveTwice, ...waiverMismatch, ...waivedAndPaid];

  const intentCounts = await q<{ status: string; n: number }>(`select status, count(*)::int as n from intents where exam_id = $1 group by 1`);

  return {
    service: 'payments',
    checks: [
      {
        id: 'PAY-1',
        name: 'no applicant is charged the exam fee more than once (net of duplicate refunds)',
        ok: pay1.length === 0,
        detail: { candidates: fees.length, violations: pay1.length, examples: sample(pay1), duplicateRefundsInFlight: inFlight, intents: Object.fromEntries(intentCounts.map((r) => [r.status, r.n])) },
      },
      {
        id: 'PAY-2',
        name: 'every refund reference has exactly one REFUND ledger line and one payment.refunded; refunds never exceed their charge',
        ok: pay2Bad.length === 0,
        detail: { ...(refundStats[0] ?? {}), violations: pay2Bad.length, examples: sample(pay2Bad) },
      },
      {
        id: 'PAY-3',
        name: 'every CAPTURED intent has exactly one CHARGE ledger entry (and no other intent has one)',
        ok: chargeMismatch.length === 0 && captureEventless.length === 0,
        detail: { violations: chargeMismatch.length + captureEventless.length, examples: sample([...chargeMismatch, ...captureEventless]) },
      },
      {
        id: 'PAY-4',
        name: 'payment.captured was announced at most once per intent (and once per candidate and fee)',
        ok: pay4Bad.length === 0,
        detail: { capturedEventsInOutbox: capturedEventCount[0]?.n ?? 0, violations: pay4Bad.length, examples: sample(pay4Bad) },
      },
      {
        id: 'PAY-5',
        name: 'at most one live intent and one settled payment per candidate and fee; waivers match the ledger and are never also paid',
        ok: pay5Bad.length === 0,
        detail: { violations: pay5Bad.length, examples: sample(pay5Bad) },
      },
    ],
  };
}
