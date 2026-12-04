import { PermanentError, TransientError, emit, uuid } from '@ph/kernel';
import type { Envelope, PayloadOf } from '@ph/contracts';
import type { Queryable, Tx } from '@ph/kernel';
import { objectionRefundRef, refundsThatFit, waiverApplies, waiverRef } from './domain';
import { addSeconds, emitAlert, enqueueRefund, firstJobId, insertLedger, lockSlot } from './types';
import type { Deps } from './types';

/* Event consumers of q.payments.inputs. All of them are idempotent (natural keys + ON CONFLICT) and order-tolerant. */

export const DEFAULT_WAIVER_CATEGORIES = ['BPL', 'PWD', 'EX_SERVICEMAN'];

export interface PolicyRow {
  examId: string;
  version: number;
  amountPaise: number;
  objectionFeePaise: number;
  waiverCategories: string[];
  source: string;
  createdAt: Date;
}

export async function latestPolicy(q: Queryable, examId: string): Promise<PolicyRow | null> {
  const { rows } = await q.query<PolicyRow>(
    `select exam_id as "examId", version, amount_paise as "amountPaise", objection_fee_paise as "objectionFeePaise", waiver_categories as "waiverCategories", source, created_at as "createdAt"
       from fee_policy where exam_id = $1 order by version desc limit 1`,
    [examId],
  );
  return rows[0] ?? null;
}

/** exam.created -> fee policy v1 (the policy is data: later versions are published explicitly, never by re-delivery). */
export async function onExamCreated(tx: Tx, d: Deps, env: Envelope<PayloadOf<'exam.created'>>): Promise<void> {
  await tx.query(
    `insert into fee_policy (exam_id, version, amount_paise, objection_fee_paise, waiver_categories, source, created_at)
     values ($1, 1, $2, $3, $4, 'exam.created', $5) on conflict (exam_id, version) do nothing`,
    [env.examId, env.payload.feePaise, env.payload.objectionFeePaise, DEFAULT_WAIVER_CATEGORIES, d.clock.now(env.examId)],
  );
}

async function obligationFor(tx: Tx, o: { examId: string; candidateId: string; purpose: 'EXAM_FEE' | 'OBJECTION_FEE'; refId: string; amountPaise: number; policyVersion: number | null; rollNo: string | null; now: Date }): Promise<string> {
  const ins = await tx.query<{ id: string }>(
    `insert into obligations (id, exam_id, candidate_id, purpose, ref_id, amount_paise, policy_version, roll_no, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (exam_id, candidate_id, purpose, ref_id) do nothing returning id`,
    [uuid(), o.examId, o.candidateId, o.purpose, o.refId, o.amountPaise, o.policyVersion, o.rollNo, o.now],
  );
  if (ins.rows[0]) return ins.rows[0].id;
  return (await tx.query<{ id: string }>(`select id from obligations where exam_id = $1 and candidate_id = $2 and purpose = $3 and ref_id = $4`, [o.examId, o.candidateId, o.purpose, o.refId])).rows[0]!.id;
}

/**
 * application.submitted -> the exam-fee obligation, or a waiver when the claimed category is in the policy.
 * A waived applicant still gets an obligation row (it is the lock anchor of the slot) but no payable intent.
 */
export async function onApplicationSubmitted(tx: Tx, d: Deps, env: Envelope<PayloadOf<'application.submitted'>>): Promise<void> {
  const p = env.payload;
  const policy = await latestPolicy(tx, env.examId);
  // exam.created may still be on its way (or being retried): this message is retried too, we never guess a price
  if (!policy) throw new TransientError(`no fee policy for exam ${env.examId} yet (exam.created not processed)`);
  const now = d.clock.now(env.examId);
  const obligationId = await obligationFor(tx, { examId: env.examId, candidateId: p.candidateId, purpose: 'EXAM_FEE', refId: '', amountPaise: policy.amountPaise, policyVersion: policy.version, rollNo: p.rollNo, now });
  await lockSlot(tx, obligationId);

  const category = p.waiverClaim?.category ?? null;
  const waived = policy.amountPaise === 0 || waiverApplies(category, policy.waiverCategories);
  if (!waived) return;

  // the first decision stands: a slot that already has a live intent (in flight, captured or waived) is never re-decided
  const live = await tx.query(`select 1 from intents where obligation_id = $1 and status in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED') limit 1`, [obligationId]);
  if (live.rows.length) return;
  const id = uuid();
  const attempt = (await tx.query<{ n: number }>(`select coalesce(max(attempt), 0) + 1 as n from intents where obligation_id = $1`, [obligationId])).rows[0]!.n;
  await tx.query(
    `insert into intents (id, exam_id, candidate_id, purpose, ref_id, obligation_id, attempt, amount_paise, status, created_at, updated_at)
     values ($1,$2,$3,'EXAM_FEE','',$4,$5,0,'WAIVED',$6,$6)`,
    [id, env.examId, p.candidateId, obligationId, attempt, now],
  );
  const reason = policy.amountPaise === 0 ? 'NO_FEE' : (category ?? '').trim().toUpperCase();
  const eventId = await emit(tx, { type: 'payment.waived', examId: env.examId, key: p.candidateId, payload: { candidateId: p.candidateId, reason, policyVersion: policy.version, waivedAt: now.toISOString() } });
  await insertLedger(tx, {
    examId: env.examId,
    candidateId: p.candidateId,
    intentId: id,
    kind: 'WAIVER',
    amountPaise: 0,
    ref: waiverRef(env.examId, p.candidateId),
    purpose: 'EXAM_FEE',
    refId: '',
    reason,
    eventId,
    meta: { waivedPaise: policy.amountPaise, category, certificateNo: p.waiverClaim?.certificateNo ?? null, policyVersion: policy.version },
    createdAt: now,
  });
}

/** objection.batch_submitted -> an OBJECTION_FEE obligation for the batch (amount as announced by the keys service). */
export async function onObjectionBatchSubmitted(tx: Tx, d: Deps, env: Envelope<PayloadOf<'objection.batch_submitted'>>): Promise<void> {
  const p = env.payload;
  if (p.amountPaise <= 0 || p.questions.length === 0 || !p.batchId) throw new PermanentError(`objection batch ${p.batchId} has no payable amount`);
  const policy = await latestPolicy(tx, env.examId);
  const now = d.clock.now(env.examId);
  await obligationFor(tx, { examId: env.examId, candidateId: p.candidateId, purpose: 'OBJECTION_FEE', refId: p.batchId, amountPaise: p.amountPaise, policyVersion: policy?.version ?? null, rollNo: p.rollNo, now });
  if (policy && p.amountPaise !== p.questions.length * policy.objectionFeePaise) {
    await emitAlert(tx, env.examId, {
      kind: 'payment.objection_amount_unexpected',
      severity: 'warning',
      subject: p.batchId,
      message: `Objection batch ${p.batchId} asks ${p.amountPaise} paise for ${p.questions.length} question(s); the policy says ${policy.objectionFeePaise} paise each. The announced amount is used.`,
      ref: { batchId: p.batchId, candidateId: p.candidateId },
    });
  }
}

/**
 * objection.decided -> one refund request per UPHELD objection. refund_ref = objection:<objectionId> is the primary key, so
 * the same decision delivered 5 times (or re-decided by a newer key version) creates ONE request. Everything refunded against
 * a batch is capped by what the batch paid. Set-based: one event carries up to 500 objections.
 */
export async function onObjectionDecided(tx: Tx, d: Deps, env: Envelope<PayloadOf<'objection.decided'>>): Promise<void> {
  const p = env.payload;
  const byRef = new Map<string, (typeof p.items)[number]>();
  for (const it of p.items) {
    if (!it.upheld || it.refundPaise <= 0) continue;
    const ref = objectionRefundRef(it.objectionId);
    if (!byRef.has(ref)) byRef.set(ref, it);
  }
  if (byRef.size === 0) return;
  const existing = new Set((await tx.query<{ refund_ref: string }>(`select refund_ref from refund_requests where refund_ref = any($1::text[])`, [[...byRef.keys()]])).rows.map((r) => r.refund_ref));
  const fresh = [...byRef.entries()].filter(([ref]) => !existing.has(ref)).map(([ref, item]) => ({ ref, item }));
  if (fresh.length === 0) return;

  const examId = env.examId;
  const now = d.clock.now(examId);
  const pairs = [...new Map(fresh.map((f) => [`${f.item.candidateId}|${f.item.batchId}`, { c: f.item.candidateId, b: f.item.batchId }])).values()];
  const cs = pairs.map((x) => x.c);
  const bs = pairs.map((x) => x.b);
  const pairFilter = `(candidate_id, ref_id) in (select c, r from unnest($2::text[], $3::text[]) as t(c, r))`;

  // serialise with every other writer of these batches (ordered by id: no deadlocks), then read what is already committed
  const obligations = await tx.query<{ candidateId: string; refId: string; amountPaise: number }>(
    `select candidate_id as "candidateId", ref_id as "refId", amount_paise as "amountPaise" from obligations where exam_id = $1 and purpose = 'OBJECTION_FEE' and ${pairFilter} order by id for update`,
    [examId, cs, bs],
  );
  // only objection refunds count against the batch's charge: a DUPLICATE_CHARGE refund returns a different capture of its own
  const used = await tx.query<{ candidateId: string; refId: string; used: number }>(
    `select candidate_id as "candidateId", ref_id as "refId", sum(amount_paise)::int as used from refund_requests
      where exam_id = $1 and purpose = 'OBJECTION_FEE' and reason = 'OBJECTION_UPHELD' and status <> 'REJECTED' and ${pairFilter} group by 1, 2`,
    [examId, cs, bs],
  );
  const charges = await tx.query<{ candidateId: string; refId: string; id: string }>(
    `select candidate_id as "candidateId", ref_id as "refId", id from intents where exam_id = $1 and purpose = 'OBJECTION_FEE' and status = 'CAPTURED' and ${pairFilter}`,
    [examId, cs, bs],
  );
  const key = (c: string, b: string) => `${c}|${b}`;
  const capOf = new Map(obligations.rows.map((r) => [key(r.candidateId, r.refId), r.amountPaise]));
  const usedOf = new Map(used.rows.map((r) => [key(r.candidateId, r.refId), r.used]));
  const chargeOf = new Map(charges.rows.map((r) => [key(r.candidateId, r.refId), r.id]));

  const rows: Array<{ ref: string; candidateId: string; batchId: string; objectionId: string; intentId: string | null; amount: number; status: 'PENDING' | 'REJECTED'; error: string | null }> = [];
  const groups = new Map<string, typeof fresh>();
  for (const f of fresh) {
    const k = key(f.item.candidateId, f.item.batchId);
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  for (const [k, group] of groups) {
    const fits = refundsThatFit(usedOf.get(k) ?? 0, capOf.get(k) ?? null, group.map((g) => g.item.refundPaise));
    group.forEach((g, i) =>
      rows.push({
        ref: g.ref,
        candidateId: g.item.candidateId,
        batchId: g.item.batchId,
        objectionId: g.item.objectionId,
        intentId: chargeOf.get(k) ?? null,
        amount: g.item.refundPaise,
        status: fits[i] ? 'PENDING' : 'REJECTED',
        error: fits[i] ? null : `refund would exceed the ${capOf.get(k)} paise paid for batch ${g.item.batchId}`,
      }),
    );
  }

  const ins = await tx.query<{ refund_ref: string; status: string }>(
    `insert into refund_requests (refund_ref, exam_id, candidate_id, reason, purpose, ref_id, objection_id, key_version, intent_id, amount_paise, status, requested_at, next_attempt_at, last_error)
     select r.ref, $1::text, r.candidate_id, 'OBJECTION_UPHELD', 'OBJECTION_FEE', r.batch_id, r.objection_id, $2::int, r.intent_id, r.amount, r.status, $3::timestamptz, case when r.status = 'PENDING' then $4::timestamptz end, r.error
       from unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::uuid[], $10::int[], $11::text[], $12::text[]) as r(ref, candidate_id, batch_id, objection_id, intent_id, amount, status, error)
     on conflict (refund_ref) do nothing returning refund_ref, status`,
    [
      examId,
      p.keyVersion,
      now,
      addSeconds(now, d.cfg.verifyLeaseSec),
      rows.map((r) => r.ref),
      rows.map((r) => r.candidateId),
      rows.map((r) => r.batchId),
      rows.map((r) => r.objectionId),
      rows.map((r) => r.intentId),
      rows.map((r) => r.amount),
      rows.map((r) => r.status),
      rows.map((r) => r.error),
    ],
  );
  for (const r of ins.rows) {
    if (r.status === 'PENDING') await enqueueRefund(tx, { refundRef: r.refund_ref, examId, trigger: 'objection.decided', id: firstJobId('refund', examId, r.refund_ref) });
  }
  for (const r of rows.filter((x) => x.status === 'REJECTED')) {
    await emitAlert(tx, examId, { kind: 'payment.refund_over_charge', severity: 'warning', subject: r.ref, message: `Refund ${r.ref} was refused: ${r.error}`, ref: { refundRef: r.ref, candidateId: r.candidateId, batchId: r.batchId } });
  }
}
