import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withTx } from '@ph/kernel';
import { announceCompleted } from '../../services/applications/completion';
import { applyAndSubmit, createOpenExam, deliver, outboxEvents, paymentCaptured, q, startHarness } from './applications-testkit';
import type { Harness } from './applications-testkit';

/**
 * "Try to break it": raw SQL straight at the database, bypassing every line of application code.
 * The point of these tests is that the invariants hold even if the service code were wrong.
 */
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const sql = (text: string, params: unknown[] = []) => h.db.pool.query(text, params);
const invariants = async (examId: string) => (await h.http('GET', `/internal/exams/${examId}/invariants`, { headers: { 'x-service-token': h.cfg.serviceToken } })).body;

async function submittedPair(): Promise<{ examId: string; a: string; b: string }> {
  const examId = await createOpenExam(h);
  const a = randomUUID();
  const b = randomUUID();
  await applyAndSubmit(h, examId, a, 1);
  await applyAndSubmit(h, examId, b, 2);
  return { examId, a, b };
}

describe('the status machine cannot be bypassed', () => {
  it('refuses every illegal transition, whoever issues the UPDATE', async () => {
    const { examId, a } = await submittedPair();
    const draft = randomUUID();
    await sql(`insert into applications (exam_id, candidate_id) values ($1, $2)`, [examId, draft]);
    const set = (id: string, assignments: string) => sql(`update applications set ${assignments} where exam_id = $1 and candidate_id = $2`, [examId, id]);

    await expect(set(draft, `status = 'COMPLETE', fee_status = 'PAID', completed_at = now()`)).rejects.toThrow(/illegal status transition DRAFT -> COMPLETE/);
    await expect(set(draft, `status = 'WITHDRAWN', withdrawn_at = now()`)).rejects.toThrow(/illegal status transition DRAFT -> WITHDRAWN/);
    await expect(set(a, `status = 'DRAFT'`)).rejects.toThrow(/illegal status transition SUBMITTED -> DRAFT/);

    await deliver(h, paymentCaptured(examId, a));
    await expect(set(a, `status = 'SUBMITTED', fee_status = 'PENDING'`)).rejects.toThrow(/illegal status transition COMPLETE -> SUBMITTED/);
    await sql(`update applications set status = 'WITHDRAWN', withdrawn_at = now() where candidate_id = $1`, [a]); // legal
    for (const target of ['COMPLETE', 'SUBMITTED', 'DRAFT']) {
      await expect(set(a, `status = '${target}'`)).rejects.toThrow(/illegal status transition WITHDRAWN/);
    }
    expect((await invariants(examId)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });

  it('a COMPLETE application must carry a settled fee and a completion time; drafts and submitted ones are PENDING', async () => {
    const { examId, a } = await submittedPair();
    const set = (assignments: string) => sql(`update applications set ${assignments} where exam_id = $1 and candidate_id = $2`, [examId, a]);
    await expect(set(`status = 'COMPLETE', completed_at = now()`)).rejects.toThrow(/applications_complete_is_paid/); // fee still PENDING
    await expect(set(`status = 'COMPLETE', fee_status = 'PAID'`)).rejects.toThrow(/applications_complete_is_paid/); // no completed_at
    await expect(set(`fee_status = 'PAID'`)).rejects.toThrow(/applications_unpaid_until_complete/); // paid but still SUBMITTED
    await expect(set(`fee_status = 'FREE'`)).rejects.toThrow(/applications_fee_status_valid/);
    await expect(set(`status = 'DONE'`)).rejects.toThrow(/applications_status_valid|illegal status transition/); // the trigger sees it first
  });

  it('a submitted application keeps its inputs: no roll number, photo or submission time can be removed', async () => {
    const { examId, a } = await submittedPair();
    const set = (assignments: string) => sql(`update applications set ${assignments} where exam_id = $1 and candidate_id = $2`, [examId, a]);
    await expect(set(`photo_key = null, photo_version = 0, photo_sha256 = null`)).rejects.toThrow(/photo_version can only increase|applications_submitted_has_inputs/);
    await expect(set(`roll_no = null, roll_seq = null`)).rejects.toThrow(/immutable once assigned/);
    await expect(set(`submitted_at = null`)).rejects.toThrow(/write-once/);
    await expect(set(`profile = '{"name":"Somebody Else"}'::jsonb`)).rejects.toThrow(/profile is frozen/);
  });

  it('photo versions only grow; the photo columns stay a consistent pair', async () => {
    const { examId, a } = await submittedPair();
    const set = (assignments: string) => sql(`update applications set ${assignments} where exam_id = $1 and candidate_id = $2`, [examId, a]);
    await expect(set(`photo_version = 0`)).rejects.toThrow(/photo_version can only increase/);
    await expect(set(`photo_version = 5, photo_sha256 = null`)).rejects.toThrow(/applications_photo_consistent/);
    await set(`photo_version = 5, photo_key = 'x/y/v5.png', photo_sha256 = 'abc'`); // forward is fine
  });

  it('fee status and completion time are write-once', async () => {
    const { examId, a } = await submittedPair();
    await deliver(h, paymentCaptured(examId, a));
    const set = (assignments: string) => sql(`update applications set ${assignments} where exam_id = $1 and candidate_id = $2`, [examId, a]);
    await expect(set(`fee_status = 'WAIVED', waived = true`)).rejects.toThrow(/fee_status PAID is final/);
    await expect(set(`completed_at = now() + interval '1 day'`)).rejects.toThrow(/write-once/);
  });
});

describe('roll numbers', () => {
  it('cannot be reassigned, reused, mis-formatted, or given out any way but by the submit transition', async () => {
    const { examId, a, b } = await submittedPair();
    const [rb] = await q(h, `select roll_no, roll_seq from applications where candidate_id = $1`, [b]);
    await expect(sql(`update applications set roll_no = $3, roll_seq = $4 where exam_id = $1 and candidate_id = $2`, [examId, a, rb.roll_no, rb.roll_seq])).rejects.toThrow(/immutable once assigned/);
    await expect(sql(`insert into applications (exam_id, candidate_id, roll_no, roll_seq, status, submitted_at, photo_key, photo_version, photo_sha256) values ($1, $2, $3, $4, 'SUBMITTED', now(), 'k', 1, 's')`, [examId, randomUUID(), rb.roll_no, rb.roll_seq])).rejects.toThrow(/applications_exam_roll_no_uq|applications_exam_roll_seq_uq/);
    await expect(sql(`insert into applications (exam_id, candidate_id, roll_no, roll_seq) values ($1, $2, 'SG26000099', 5)`, [examId, randomUUID()])).rejects.toThrow(/applications_roll_consistent/);
    await expect(sql(`insert into applications (exam_id, candidate_id, roll_no, roll_seq) values ($1, $2, 'XX26000005', 5)`, [examId, randomUUID()])).rejects.toThrow(/applications_roll_consistent/);
    const draft = randomUUID();
    await sql(`insert into applications (exam_id, candidate_id) values ($1, $2)`, [examId, draft]);
    await expect(sql(`update applications set roll_no = 'SG26000050', roll_seq = 50 where candidate_id = $1`, [draft])).rejects.toThrow(/assigned only by the DRAFT -> SUBMITTED transition/);
    await expect(sql(`insert into applications (exam_id, candidate_id, status) values ($1, $2, 'SUBMITTED')`, [examId, randomUUID()])).rejects.toThrow(/applications_roll_after_draft/);
  });

  it('applications can never be deleted (a deleted row would be a hole in the sequence); exams and the ledger are immutable', async () => {
    const { examId, a } = await submittedPair();
    await expect(sql(`delete from applications where exam_id = $1 and candidate_id = $2`, [examId, a])).rejects.toThrow(/DELETE is not allowed/);
    await expect(sql(`update exams set name = 'renamed' where id = $1`, [examId])).rejects.toThrow(/UPDATE is not allowed/);
    await expect(sql(`delete from exams where id = $1`, [examId])).rejects.toThrow(/DELETE is not allowed/);
    await deliver(h, paymentCaptured(examId, a));
    await expect(sql(`delete from completed_emitted where exam_id = $1`, [examId])).rejects.toThrow(/DELETE is not allowed/);
    await expect(sql(`update completed_emitted set event_id = gen_random_uuid() where exam_id = $1`, [examId])).rejects.toThrow(/UPDATE is not allowed/);
  });

  it('the counter only moves forward', async () => {
    const { examId } = await submittedPair();
    await expect(sql(`update roll_counters set next = next - 1 where exam_id = $1`, [examId])).rejects.toThrow(/next can only increase/);
    await expect(sql(`update roll_counters set next = 0 where exam_id = $1`, [examId])).rejects.toThrow(/roll_counters_next_positive|next can only increase/);
    await expect(sql(`delete from roll_counters where exam_id = $1`, [examId])).rejects.toThrow(/never deleted/);
  });

  it('two sessions taking a roll number at the same time never get the same one', async () => {
    const examId = await createOpenExam(h);
    const got = await Promise.all(Array.from({ length: 30 }, () => withTx(h.db.pool, async (tx) => (await tx.query(`update roll_counters set next = next + 1 where exam_id = $1 returning next - 1 as seq`, [examId])).rows[0].seq as number)));
    expect(new Set(got).size).toBe(30);
    expect(Math.max(...got)).toBe(30);
    expect(Math.min(...got)).toBe(1);
  });
});

describe('every completion is announced exactly once', () => {
  it('announcing a candidate twice fails the transaction, and the event it just wrote rolls back with it', async () => {
    const { examId, a } = await submittedPair();
    await deliver(h, paymentCaptured(examId, a));
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(1);
    const [rec] = (await outboxEvents(h, examId, 'application.completed'))[0]!.payload.items;
    await expect(withTx(h.db.pool, (tx) => announceCompleted(tx, examId, [rec]))).rejects.toThrow(/completed_emitted_exam_id_candidate_id_pk|duplicate key/);
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(1); // the second event is gone
  });

  it('a completion without a ledger row is detected by the invariants (and the invariants really can fail)', async () => {
    const { examId, a } = await submittedPair();
    // corrupt the exam the way a buggy code path would: complete the application without announcing it (guards switched off for this session only)
    await withTx(h.db.pool, async (tx) => {
      await tx.query(`set local session_replication_role = replica`);
      await tx.query(`update applications set status = 'COMPLETE', fee_status = 'PAID', completed_at = now() where exam_id = $1 and candidate_id = $2`, [examId, a]);
    });
    const checks = (await invariants(examId)).checks as Array<{ id: string; ok: boolean; detail: any }>;
    const apps3 = checks.find((c) => c.id === 'APPS-3')!;
    expect(apps3.ok).toBe(false);
    expect(apps3.detail).toMatchObject({ completedApplications: 1, unannounced: 1 });
    expect(checks.find((c) => c.id === 'APPS-2')!.ok).toBe(true);
  });

  it('a hole in the roll numbers is detected by APPS-1; a rogue event in the outbox is detected by APPS-3', async () => {
    const { examId, a } = await submittedPair();
    await withTx(h.db.pool, async (tx) => {
      await tx.query(`set local session_replication_role = replica`);
      await tx.query(`delete from applications where exam_id = $1 and candidate_id = $2`, [examId, a]); // roll number 1 disappears
    });
    const apps1 = ((await invariants(examId)).checks as Array<{ id: string; ok: boolean; detail: any }>).find((c) => c.id === 'APPS-1')!;
    expect(apps1.ok).toBe(false);
    expect(apps1.detail).toMatchObject({ assigned: 1, highest: 2, holes: 1 });

    const other = await createOpenExam(h);
    await sql(`insert into outbox (id, exchange, routing_key, body) values (gen_random_uuid(), 'ph.events', 'application.completed.v1', $1::jsonb)`, [
      JSON.stringify({ type: 'application.completed', examId: other, payload: { items: [{ candidateId: randomUUID() }] } }),
    ]);
    const apps3 = ((await invariants(other)).checks as Array<{ id: string; ok: boolean; detail: any }>).find((c) => c.id === 'APPS-3')!;
    expect(apps3.ok).toBe(false);
    expect(apps3.detail.outboxEventsWithoutLedger).toBe(1);
  });
});
