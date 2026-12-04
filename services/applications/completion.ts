import { PermanentError, TransientError, emit } from '@ph/kernel';
import type { Clock, Logger, Tx } from '@ph/kernel';
import type { CandidateRecord, Envelope, PayloadOf } from '@ph/contracts';
import { APP_COLUMNS, candidateRecordOf } from './rows';
import type { AppRow } from './rows';

/** Items per `application.completed` event (bulk events are batch-shaped, never one event per candidate at 9 lakh scale). */
export const COMPLETED_BATCH = 500;

/**
 * A payment event for an application that does not exist yet / is still a draft is retried with the kernel's back-off
 * (1 s, 5 s, 20 s, 60 s: about a minute and a half) before it is declared permanently undeliverable (dead-letter queue).
 */
export const MAX_TRANSIENT_ATTEMPTS = 4;

/**
 * Announces completed applications: `application.completed` batches (<= 500 items) plus one append-only ledger row per
 * candidate, all in the CALLER's transaction. The ledger's primary key is the exactly-once guard: announcing a candidate a
 * second time fails the transaction, and the event it just wrote rolls back with it.
 */
export async function announceCompleted(tx: Tx, examId: string, records: CandidateRecord[]): Promise<number> {
  if (records.length === 0) return 0;
  const candidateIds: string[] = [];
  const eventIds: string[] = [];
  for (let i = 0; i < records.length; i += COMPLETED_BATCH) {
    const items = records.slice(i, i + COMPLETED_BATCH);
    const eventId = await emit(tx, { type: 'application.completed', examId, payload: { items } });
    for (const r of items) {
      candidateIds.push(r.candidateId);
      eventIds.push(eventId);
    }
  }
  await tx.query(`insert into completed_emitted (exam_id, candidate_id, event_id) select $1, u.cid, u.eid from unnest($2::text[], $3::uuid[]) as u(cid, eid)`, [
    examId,
    candidateIds,
    eventIds,
  ]);
  return records.length;
}

export interface PaymentHandlerDeps {
  clock: Clock;
  log: Logger;
}

type PaymentEvent = Envelope<PayloadOf<'payment.captured'> | PayloadOf<'payment.waived'>>;

/**
 * `payment.captured` (EXAM_FEE) / `payment.waived` -> application COMPLETE. Safe under duplicate, late and reordered delivery:
 *  - the transition is ONE conditional UPDATE (`... WHERE status = 'SUBMITTED'`), so however many events arrive for a
 *    candidate (the same message twice, a re-emitted capture, a capture after a waiver) exactly one of them wins,
 *    and only the winner emits `application.completed`;
 *  - a payment for a WITHDRAWN application never resurrects it (that would hand a released seat back); the fee fact is recorded;
 *  - a payment for an application we do not know yet is retried (TransientError) and finally dead-lettered (PermanentError).
 */
export async function handlePaymentEvent(deps: PaymentHandlerDeps, env: PaymentEvent, hc: { db: Tx; attempt: number }): Promise<void> {
  let candidateId: string;
  let feeStatus: 'PAID' | 'WAIVED';
  let feeRef: string;
  if (env.type === 'payment.captured') {
    const p = env.payload as PayloadOf<'payment.captured'>;
    if (p.purpose !== 'EXAM_FEE') return; // objection fees are the keys service's business
    candidateId = p.candidateId;
    feeStatus = 'PAID';
    feeRef = p.intentId;
  } else if (env.type === 'payment.waived') {
    const p = env.payload as PayloadOf<'payment.waived'>;
    candidateId = p.candidateId;
    feeStatus = 'WAIVED';
    feeRef = `waiver:${p.reason}`;
  } else {
    throw new PermanentError(`applications does not handle ${env.type}`);
  }

  const examId = env.examId;
  const completed = await hc.db.query<AppRow>(
    `update applications
        set status = 'COMPLETE', fee_status = $3, waived = $4, fee_ref = $5, completed_at = $6, updated_at = now()
      where exam_id = $1 and candidate_id = $2 and status = 'SUBMITTED'
      returning ${APP_COLUMNS}`,
    [examId, candidateId, feeStatus, feeStatus === 'WAIVED', feeRef, deps.clock.iso(examId)],
  );
  if (completed.rows[0]) {
    await announceCompleted(hc.db, examId, [candidateRecordOf(completed.rows[0])]);
    return;
  }

  const { rows } = await hc.db.query<Pick<AppRow, 'status' | 'fee_status'>>(`select status, fee_status from applications where exam_id = $1 and candidate_id = $2`, [examId, candidateId]);
  const cur = rows[0];
  if (!cur || cur.status === 'DRAFT') {
    const what = cur ? 'is still a draft' : 'is unknown';
    if (hc.attempt < MAX_TRANSIENT_ATTEMPTS) throw new TransientError(`application of ${candidateId} in ${examId} ${what}; payment event will be retried`);
    throw new PermanentError(`application of ${candidateId} in ${examId} ${what} after ${hc.attempt + 1} deliveries`);
  }
  if (cur.status === 'WITHDRAWN' && cur.fee_status === 'PENDING') {
    deps.log.warn({ examId, candidateId, feeStatus }, 'payment event for a withdrawn application: fee recorded, application stays withdrawn');
    await hc.db.query(
      `update applications set fee_status = $3, waived = $4, fee_ref = $5, updated_at = now()
        where exam_id = $1 and candidate_id = $2 and status = 'WITHDRAWN' and fee_status = 'PENDING'`,
      [examId, candidateId, feeStatus, feeStatus === 'WAIVED', feeRef],
    );
  }
  // COMPLETE: a duplicate or a second payment event for the same candidate. Nothing to do, nothing to announce.
}
