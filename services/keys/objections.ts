import { randomUUID } from 'node:crypto';
import { badRequest, chunk, conflict, emit, unprocessable } from '@ph/kernel';
import type { Clock, Queryable, Tx } from '@ph/kernel';
import { decisionNote } from './keysets';
import { latestVersion, loadExam, lockCandidate, lockExamShared } from './db';

export interface Deps {
  clock: Clock;
}

/** Events carry at most this many items (batch-shaped events; 12,000 objections => 24 events). */
export const EVENT_ITEMS = 500;

export interface DecideResult {
  keyVersion: number;
  decided: number;
  upheld: number;
  rejected: number;
}

/**
 * DECISION RULE (documented, deliberately mechanical): an objection is UPHELD iff the contested question's
 * key entry in the deciding version differs from its entry in the version the objection was filed against
 * (a different answer, an alternate answer added or removed, or the question dropped); otherwise REJECTED.
 *
 * EXACTLY ONCE: the FILED rows are locked (FOR UPDATE, re-checked after any wait) and moved by a conditional
 * UPDATE ... WHERE status = 'FILED'; the `objection.decided` events are emitted for the rows THIS call moved,
 * in the same transaction. A second call (replica, retry, manual re-run) finds nothing FILED and emits nothing;
 * a trigger additionally refuses any change to a decided objection. The caller must hold the exam lock.
 */
export async function decideFiled(db: Queryable, deps: Deps, examId: string, keyVersion: number, opts: { batchId?: string } = {}): Promise<DecideResult> {
  const { rows } = await db.query(
    `select o.objection_id, o.batch_id, o.candidate_id, o.shift, o.q, o.fee_paise, kf.answers as before, kt.answers as after
       from objections o
       join key_entries kf on kf.exam_id = o.exam_id and kf.version = o.filed_against_version and kf.shift = o.shift and kf.q = o.q
       join key_entries kt on kt.exam_id = o.exam_id and kt.version = $2 and kt.shift = o.shift and kt.q = o.q
      where o.exam_id = $1 and o.status = 'FILED' and o.filed_against_version <= $2 and ($3::text is null or o.batch_id = $3)
      order by o.seq
        for update of o`,
    [examId, keyVersion, opts.batchId ?? null],
  );
  if (rows.length === 0) return { keyVersion, decided: 0, upheld: 0, rejected: 0 };

  const ids: string[] = [];
  const statuses: string[] = [];
  const notes: string[] = [];
  for (const r of rows) {
    ids.push(r.objection_id);
    statuses.push(r.before !== r.after ? 'UPHELD' : 'REJECTED');
    notes.push(decisionNote(r.q, r.before, r.after, keyVersion));
  }
  const moved = await db.query(
    `update objections o set status = v.status, decided_in_version = $2, decided_at = $3, note = v.note
       from unnest($4::text[], $5::text[], $6::text[]) as v(id, status, note)
      where o.exam_id = $1 and o.objection_id = v.id and o.status = 'FILED'
      returning o.objection_id`,
    [examId, keyVersion, deps.clock.iso(examId), ids, statuses, notes],
  );
  const movedIds = new Set<string>(moved.rows.map((r) => r.objection_id));
  const items = rows
    .map((r, i) => ({ r, status: statuses[i]!, note: notes[i]! }))
    .filter((x) => movedIds.has(x.r.objection_id))
    .map(({ r, status, note }) => ({
      objectionId: r.objection_id as string,
      batchId: r.batch_id as string,
      candidateId: r.candidate_id as string,
      shift: r.shift as number,
      q: r.q as number,
      upheld: status === 'UPHELD',
      refundPaise: status === 'UPHELD' ? (r.fee_paise as number) : 0,
      note,
    }));
  for (const part of chunk(items, EVENT_ITEMS)) await emit(db, { type: 'objection.decided', examId, payload: { keyVersion, items: part } });
  const upheld = items.filter((i) => i.upheld).length;
  return { keyVersion, decided: items.length, upheld, rejected: items.length - upheld };
}

export interface NewQuestion {
  q: number;
  claimed: string;
  reason: string;
}

export interface BatchCreated {
  /** false when an identical earlier request is being replayed (retry after a lost response) */
  created: boolean;
  batchId: string;
  amountPaise: number;
  shift: number;
  rollNo: string;
  questions: number[];
  filedAgainstVersion: number;
  status: 'AWAITING_PAYMENT' | 'PAID';
}

/**
 * A candidate objects to N questions of THEIR paper. The paper (shift) is read from their seat, never from
 * the request. One objection per (candidate, question) is a unique constraint; a retried identical request
 * returns the batch it created instead of an error.
 */
export async function createObjectionBatch(db: Tx, deps: Deps, a: {
  examId: string;
  candidateId: string;
  expectedKeyVersion?: number;
  expectedShift?: number;
  questions: NewQuestion[];
}): Promise<BatchCreated> {
  const { examId, candidateId } = a;
  await lockExamShared(db, examId);
  await lockCandidate(db, examId, candidateId);
  const exam = await loadExam(db, examId);

  const seat = (await db.query(`select roll_no, shift from roll_shift where exam_id = $1 and candidate_id = $2`, [examId, candidateId])).rows[0];
  if (!seat) throw unprocessable('no seat is on record for you, so your question paper (shift) is unknown', 'NO_SEAT_ASSIGNMENT');
  if (a.expectedShift !== undefined && a.expectedShift !== seat.shift) throw conflict('Your assigned shift changed. Review the answer key for your current shift.', 'OBJECTION_SHIFT_CHANGED');
  const latest = await latestVersion(db, examId);
  if (!latest) throw conflict('no answer key has been published yet', 'NO_KEY_PUBLISHED');
  if (a.expectedKeyVersion !== undefined && a.expectedKeyVersion !== latest.version) {
    throw conflict('The answer key has changed. Review the current key before filing your objection.', 'OBJECTION_KEY_CHANGED', { latestVersion: latest.version });
  }
  if (latest.finalisedAt) throw conflict(`answer key version ${latest.version} is final; objections are closed`, 'KEY_FINAL');
  if (latest.objectionDeadline && deps.clock.now(examId) >= latest.objectionDeadline) {
    throw conflict(`the objection window for key version ${latest.version} closed at ${latest.objectionDeadline.toISOString()}`, 'OBJECTION_WINDOW_CLOSED', {
      deadline: latest.objectionDeadline.toISOString(),
    });
  }

  const problems: string[] = [];
  const seen = new Set<number>();
  if (a.questions.length === 0) problems.push('objections need at least one question');
  for (const x of a.questions) {
    if (!Number.isInteger(x.q) || x.q < 1 || x.q > exam.questionsPerShift) problems.push(`Q${x.q}: question must be between 1 and ${exam.questionsPerShift}`);
    if (seen.has(x.q)) problems.push(`Q${x.q}: listed twice (one objection per question)`);
    seen.add(x.q);
    if (!exam.options.includes(x.claimed)) problems.push(`Q${x.q}: claimed answer must be one of ${exam.options.join('')}`);
  }
  if (problems.length) throw badRequest('invalid objection', problems, 'INVALID_OBJECTION');

  const qs = a.questions.map((x) => x.q);
  const existing = await db.query(
    `select o.batch_id, o.q, o.claimed, b.status, b.amount_paise, b.filed_against_version
       from objections o join objection_batches b on b.batch_id = o.batch_id
      where o.exam_id = $1 and o.candidate_id = $2 and o.shift = $3 and o.q = any($4::int[])`,
    [examId, candidateId, seat.shift, qs],
  );
  if (existing.rows.length > 0) {
    const batches = new Set<string>(existing.rows.map((r) => r.batch_id));
    if (batches.size === 1 && existing.rows.length === qs.length) {
      const batchId = [...batches][0]!;
      const total = (await db.query(`select count(*)::int as n from objections where batch_id = $1`, [batchId])).rows[0].n;
      const sameClaims = a.questions.every((x) => existing.rows.some((r) => r.q === x.q && r.claimed === x.claimed));
      if (total === qs.length && sameClaims) {
        const r = existing.rows[0]!;
        return { created: false, batchId, amountPaise: r.amount_paise, shift: seat.shift, rollNo: seat.roll_no, questions: [...qs].sort((x, y) => x - y), filedAgainstVersion: r.filed_against_version, status: r.status };
      }
    }
    throw conflict(`you have already objected to question(s) ${[...new Set<number>(existing.rows.map((r) => r.q))].sort((x, y) => x - y).join(', ')}; one objection per question`, 'DUPLICATE_OBJECTION', {
      questions: [...new Set<number>(existing.rows.map((r) => r.q))].sort((x, y) => x - y),
    });
  }

  const batchId = randomUUID();
  const now = deps.clock.iso(examId);
  const amountPaise = a.questions.length * exam.objectionFeePaise;
  await db.query(
    `insert into objection_batches (batch_id, exam_id, candidate_id, roll_no, shift, status, amount_paise, filed_against_version, created_at)
     values ($1, $2, $3, $4, $5, 'AWAITING_PAYMENT', $6, $7, $8)`,
    [batchId, examId, candidateId, seat.roll_no, seat.shift, amountPaise, latest.version, now],
  );
  const ordered = [...a.questions].sort((x, y) => x.q - y.q);
  await db.query(
    `insert into objections (objection_id, exam_id, batch_id, candidate_id, roll_no, shift, q, claimed, reason, status, fee_paise, filed_against_version, created_at)
     select u.id, $1, $2, $3, $4, $5, u.q, u.claimed, u.reason, 'AWAITING_PAYMENT', $6, $7, $8
       from unnest($9::text[], $10::int[], $11::text[], $12::text[]) as u(id, q, claimed, reason)`,
    [examId, batchId, candidateId, seat.roll_no, seat.shift, exam.objectionFeePaise, latest.version, now, ordered.map(() => randomUUID()), ordered.map((x) => x.q), ordered.map((x) => x.claimed), ordered.map((x) => x.reason)],
  );
  await emit(db, {
    type: 'objection.batch_submitted',
    examId,
    payload: { batchId, candidateId, rollNo: seat.roll_no, shift: seat.shift, questions: ordered.map((x) => x.q), amountPaise },
  });
  return { created: true, batchId, amountPaise, shift: seat.shift, rollNo: seat.roll_no, questions: ordered.map((x) => x.q), filedAgainstVersion: latest.version, status: 'AWAITING_PAYMENT' };
}

export type FileOutcome = 'FILED' | 'DUPLICATE' | 'UNKNOWN_BATCH' | 'MISMATCH';

/**
 * payment.captured (OBJECTION_FEE, refId = batchId): the batch becomes PAID and its objections FILED, once.
 * The conditional UPDATE on the batch status is the once-guard (a second capture event, a redelivery with a
 * new message id, two replicas at once: only one moves the row). If the key has already moved on while the
 * payment was in flight, the objections are decided at once against the newest version instead of waiting
 * for a revision that already happened.
 */
export async function fileBatchOnPayment(db: Tx, deps: Deps, p: { examId: string; intentId: string; candidateId: string; refId: string | null; amountPaise: number }): Promise<FileOutcome> {
  const { examId } = p;
  await lockExamShared(db, examId);
  const alert = (kind: string, message: string, ref: Record<string, unknown>) =>
    emit(db, { type: 'ops.alert', examId, payload: { kind, severity: 'warning', service: 'keys', subject: p.refId ?? p.intentId, message, ref } });

  const b = p.refId ? (await db.query(`select * from objection_batches where batch_id = $1 and exam_id = $2`, [p.refId, examId])).rows[0] : undefined;
  if (!b) {
    await alert('OBJECTION_PAYMENT_UNKNOWN_BATCH', `payment ${p.intentId} references objection batch ${p.refId ?? '(none)'} which this exam does not have`, { intentId: p.intentId, refId: p.refId });
    return 'UNKNOWN_BATCH';
  }
  if (b.status === 'PAID') return 'DUPLICATE';
  if (b.candidate_id !== p.candidateId || p.amountPaise < b.amount_paise) {
    await alert('OBJECTION_PAYMENT_MISMATCH', `payment ${p.intentId} (${p.amountPaise} paise by ${p.candidateId}) does not cover batch ${b.batch_id} (${b.amount_paise} paise by ${b.candidate_id}); objections stay unfiled`, {
      intentId: p.intentId,
      batchId: b.batch_id,
    });
    return 'MISMATCH';
  }
  const paid = await db.query(`update objection_batches set status = 'PAID', paid_at = $3 where batch_id = $1 and exam_id = $2 and status = 'AWAITING_PAYMENT' returning batch_id`, [
    b.batch_id,
    examId,
    deps.clock.iso(examId),
  ]);
  if (paid.rowCount === 0) return 'DUPLICATE';

  const filed = await db.query(
    `update objections set status = 'FILED' where batch_id = $1 and exam_id = $2 and status = 'AWAITING_PAYMENT' returning objection_id, candidate_id, roll_no, shift, q, claimed`,
    [b.batch_id, examId],
  );
  const items = filed.rows
    .map((r) => ({ objectionId: r.objection_id as string, candidateId: r.candidate_id as string, rollNo: r.roll_no as string, shift: r.shift as number, q: r.q as number, claimed: r.claimed as string }))
    .sort((x, y) => x.q - y.q);
  await emit(db, { type: 'objection.filed', examId, payload: { batchId: b.batch_id, items } });

  const latest = await latestVersion(db, examId);
  if (latest && (latest.version > b.filed_against_version || latest.finalisedAt)) await decideFiled(db, deps, examId, latest.version, { batchId: b.batch_id });
  return 'FILED';
}
