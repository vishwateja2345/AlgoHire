import { withTx } from '@ph/kernel';
import { addSeconds, enqueueRefund, enqueueVerify } from './types';
import type { Deps } from './types';

/*
 * The reconcile sweep (every 3 s by the loop, or on demand through POST .../payments/reconcile). It is the safety net that
 * makes every "retry later" real: it finds work whose verification is not in flight and puts it on the queue. "In flight" is a
 * lease (next_verify_at / next_attempt_at = exam-clock deadline set when the work is claimed), so the sweep is safe on any
 * number of replicas (FOR UPDATE SKIP LOCKED) and a lost job simply reappears when its lease runs out.
 */

export interface SweepReport {
  examId: string;
  verify: number;
  callbacks: number;
  refunds: number;
}

export async function sweepExam(d: Deps, examId: string, opts: { force?: boolean } = {}): Promise<SweepReport> {
  const total: SweepReport = { examId, verify: 0, callbacks: 0, refunds: 0 };
  // After an outage the backlog can be huge: keep going while batches come back full (a claimed row is leased, so the next
  // round sees different rows). A forced sweep ignores leases, so it takes exactly one batch.
  const rounds = opts.force ? 1 : d.cfg.sweepRounds;
  for (let round = 0; round < rounds; round++) {
    const r = await sweepOnce(d, examId, !!opts.force);
    total.verify += r.verify;
    total.callbacks += r.callbacks;
    total.refunds += r.refunds;
    if (Math.max(r.verify, r.callbacks, r.refunds) < d.cfg.sweepBatch) break;
  }
  return total;
}

async function sweepOnce(d: Deps, examId: string, force: boolean): Promise<SweepReport> {
  const now = d.clock.now(examId);
  const stale = addSeconds(now, -d.cfg.staleAfterSec);
  const lease = addSeconds(now, d.cfg.verifyLeaseSec);

  // 1. CREATED/PENDING intents older than 20 s with no verification in flight
  const verify = await withTx(d.pool, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `with due as (
         select id from intents
          where exam_id = $1 and status in ('CREATED','PENDING')
            and ($2::boolean or (created_at <= $3 and (next_verify_at is null or next_verify_at <= $4)))
          order by created_at limit $5 for update skip locked)
       update intents i set next_verify_at = $6 from due where i.id = due.id returning i.id`,
      [examId, force, stale, now, d.cfg.sweepBatch, lease],
    );
    for (const r of rows) await enqueueVerify(tx, { intentId: r.id, examId, trigger: force ? 'reconcile-forced' : 'reconcile' });
    return rows.length;
  });

  // 2. success callbacks whose money is not accounted for yet (an extra order the status query could not confirm)
  const callbacks = await withTx(d.pool, async (tx) => {
    const { rows } = await tx.query<{ eventId: string; intentId: string; orderId: string | null }>(
      `with due as (
         select event_id from gateway_callbacks
          where exam_id = $1 and type = 'payment.captured' and resolved_at is null and intent_id is not null
            and ($2::boolean or next_verify_at is null or next_verify_at <= $3)
          order by received_at limit $4 for update skip locked)
       update gateway_callbacks c set next_verify_at = $5 from due where c.event_id = due.event_id
       returning c.event_id as "eventId", c.intent_id as "intentId", c.order_id as "orderId"`,
      [examId, force, now, d.cfg.sweepBatch, lease],
    );
    for (const r of rows) await enqueueVerify(tx, { intentId: r.intentId, examId, trigger: 'reconcile-callback', orderHint: r.orderId, eventId: r.eventId });
    return rows.length;
  });

  // 3. refunds that are waiting for the gateway (timeouts, pending refunds, charge not captured yet)
  const refunds = await withTx(d.pool, async (tx) => {
    const { rows } = await tx.query<{ refundRef: string }>(
      `with due as (
         select refund_ref from refund_requests
          where exam_id = $1 and status = 'PENDING' and ($2::boolean or next_attempt_at is null or next_attempt_at <= $3)
          order by requested_at limit $4 for update skip locked)
       update refund_requests r set next_attempt_at = $5 from due where r.refund_ref = due.refund_ref returning r.refund_ref as "refundRef"`,
      [examId, force, now, d.cfg.sweepBatch, lease],
    );
    for (const r of rows) await enqueueRefund(tx, { refundRef: r.refundRef, examId, trigger: force ? 'reconcile-forced' : 'reconcile' });
    return rows.length;
  });

  return { examId, verify, callbacks, refunds };
}

/** Exams that have anything waiting for the gateway. */
export async function examsWithOpenWork(d: Deps): Promise<string[]> {
  const { rows } = await d.pool.query<{ examId: string }>(
    `select exam_id as "examId" from intents where status in ('CREATED','PENDING')
     union select exam_id from refund_requests where status = 'PENDING'
     union select exam_id from gateway_callbacks where resolved_at is null and type = 'payment.captured' and intent_id is not null`,
  );
  return rows.map((r) => r.examId);
}

export async function sweepAll(d: Deps): Promise<SweepReport[]> {
  const out: SweepReport[] = [];
  for (const examId of await examsWithOpenWork(d)) out.push(await sweepExam(d, examId));
  return out;
}
