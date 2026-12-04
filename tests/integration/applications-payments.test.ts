import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CandidateRecord, registry } from '@ph/contracts';
import { PermanentError, TransientError } from '@ph/kernel';
import { applyAndSubmit, completedItems, createOpenExam, deliver, outboxEvents, paymentCaptured, paymentWaived, png, q, startHarness, validProfile } from './applications-testkit';
import type { Harness } from './applications-testkit';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const meUrl = (examId: string) => `/api/v1/exams/${examId}/applications/me`;
const row = async (examId: string, who: string) => (await q(h, `select * from applications where exam_id = $1 and candidate_id = $2`, [examId, who]))[0];

describe('payment events complete applications', () => {
  it('payment.captured: SUBMITTED -> COMPLETE with exactly one application.completed (a CandidateRecord) and a ledger row', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const roll = await applyAndSubmit(h, examId, who, 3);
    const env = paymentCaptured(examId, who);
    expect(await deliver(h, env)).toBe('ok');

    const r = await row(examId, who);
    expect(r).toMatchObject({ status: 'COMPLETE', fee_status: 'PAID', waived: false, fee_ref: env.payload.intentId });
    expect(r.completed_at).not.toBeNull();
    const events = await outboxEvents(h, examId, 'application.completed');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload.items).toHaveLength(1);
    const record = CandidateRecord.parse(events[0]!.payload.items[0]);
    expect(record).toMatchObject({
      candidateId: who,
      rollNo: roll,
      name: 'Test Candidate 3',
      dob: '1999-05-17',
      phone: '+919876543210',
      email: 'cand3@example.test',
      category: 'OBC',
      needs: { groundFloor: false, scribe: false },
      districtPrefs: ['D01', 'D02', 'D03'],
      postPrefs: ['dept-01-P1', 'dept-02-P2'],
      photo: { key: `${examId}/${who}/v1.png`, version: 1 },
      waived: false,
    });
    expect(record.submittedAt).toBe(r.submitted_at.toISOString());
    expect(() => registry.toCurrent('application.completed', 1, events[0]!.payload)).not.toThrow();
    expect(await q(h, `select candidate_id from completed_emitted where exam_id = $1`, [examId])).toEqual([{ candidate_id: who }]);
    const view = await h.http('GET', meUrl(examId), { token: h.token('candidate', who) });
    expect(view.body).toMatchObject({ status: 'COMPLETE', feeStatus: 'PAID', feeDue: { amountPaise: 0 } });
  });

  it('delivering the SAME message twice completes once (the inbox makes the second delivery a no-op)', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    const env = paymentCaptured(examId, who);
    expect(await deliver(h, env)).toBe('ok');
    expect(await deliver(h, env)).toBe('duplicate');
    expect(await deliver(h, env)).toBe('duplicate');
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(1);
  });

  it('a different message about the same payment (re-emitted event, new id) is absorbed by the conditional update', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    const intentId = 'pi-same-payment';
    expect(await deliver(h, paymentCaptured(examId, who, { intentId }))).toBe('ok');
    expect(await deliver(h, paymentCaptured(examId, who, { intentId }))).toBe('ok'); // new envelope id: the handler runs, changes nothing
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(1);
    expect((await row(examId, who)).fee_ref).toBe(intentId);
  });

  it('50 racing deliveries for one candidate (distinct messages, parallel transactions) announce exactly once', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    await Promise.all(Array.from({ length: 50 }, (_, i) => deliver(h, i % 5 === 0 ? paymentWaived(examId, who) : paymentCaptured(examId, who))));
    const items = await completedItems(h, examId);
    expect(items).toHaveLength(1);
    expect(items[0].candidateId).toBe(who);
    expect(await q(h, `select 1 from completed_emitted where exam_id = $1`, [examId])).toHaveLength(1);
  });

  it('payment.waived completes with fee_status WAIVED and waived: true in the record', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    await deliver(h, paymentWaived(examId, who));
    expect(await row(examId, who)).toMatchObject({ status: 'COMPLETE', fee_status: 'WAIVED', waived: true, fee_ref: 'waiver:BPL' });
    expect((await completedItems(h, examId))[0]).toMatchObject({ candidateId: who, waived: true });
  });

  it('the first settlement wins: waiver then capture (or capture then waiver) keeps the first and announces once', async () => {
    const examId = await createOpenExam(h);
    const a = randomUUID();
    const b = randomUUID();
    await applyAndSubmit(h, examId, a, 1);
    await applyAndSubmit(h, examId, b, 2);
    await deliver(h, paymentWaived(examId, a));
    await deliver(h, paymentCaptured(examId, a));
    await deliver(h, paymentCaptured(examId, b));
    await deliver(h, paymentWaived(examId, b));
    expect((await row(examId, a)).fee_status).toBe('WAIVED');
    expect((await row(examId, b)).fee_status).toBe('PAID');
    expect(await completedItems(h, examId)).toHaveLength(2);
  });

  it('ignores objection-fee captures (they belong to the keys service)', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    await deliver(h, paymentCaptured(examId, who, { purpose: 'OBJECTION_FEE', refId: 'batch-1' }));
    expect((await row(examId, who)).status).toBe('SUBMITTED');
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(0);
  });

  it('announces each of 30 candidates paid in parallel exactly once, one item per event', async () => {
    const examId = await createOpenExam(h);
    const people = Array.from({ length: 30 }, () => randomUUID());
    for (const [i, id] of people.entries()) await applyAndSubmit(h, examId, id, i + 1);
    await Promise.all(people.map((id) => deliver(h, paymentCaptured(examId, id))));
    const items = await completedItems(h, examId);
    expect(items.map((i) => i.candidateId).sort()).toEqual([...people].sort());
    const inv = await h.http('GET', `/internal/exams/${examId}/invariants`, { headers: { 'x-service-token': h.cfg.serviceToken } });
    expect(inv.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(inv.body.checks.find((c: { id: string }) => c.id === 'APPS-3').detail).toMatchObject({ completedApplications: 30, unannounced: 0, ledgerEvents: 30, eventsStillInOutbox: 30, itemCountMismatch: 0 });
  });
});

describe('out-of-order and unknown payments', () => {
  it('a payment for an unknown application is retried (TransientError) a few times, then dead-lettered (PermanentError); nothing is written', async () => {
    const examId = await createOpenExam(h);
    const stranger = randomUUID();
    for (const attempt of [0, 1, 2, 3]) {
      await expect(deliver(h, paymentCaptured(examId, stranger), attempt)).rejects.toBeInstanceOf(TransientError);
    }
    await expect(deliver(h, paymentCaptured(examId, stranger), 4)).rejects.toBeInstanceOf(PermanentError);
    expect(await q(h, `select 1 from applications where candidate_id = $1`, [stranger])).toHaveLength(0);
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(0);
  });

  it('a failed delivery leaves no inbox row behind, so the retry is processed (not mistaken for a duplicate)', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const env = paymentCaptured(examId, who);
    await expect(deliver(h, env, 0)).rejects.toBeInstanceOf(TransientError);
    expect(await q(h, `select 1 from inbox where message_id = $1`, [env.id])).toHaveLength(0);
  });

  it('payment before submit: retried while the application is still a draft, completes once the candidate has submitted', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = h.token('candidate', who);
    await h.http('PUT', meUrl(examId), { token: t, body: validProfile(1) });
    const env = paymentCaptured(examId, who);
    await expect(deliver(h, env, 0)).rejects.toBeInstanceOf(TransientError); // still a draft
    await h.http('PUT', `${meUrl(examId)}/photo`, { token: t, raw: png(1) });
    await h.http('POST', `${meUrl(examId)}/submit`, { token: t });
    expect(await deliver(h, env, 1)).toBe('ok'); // the redelivery
    expect((await row(examId, who)).status).toBe('COMPLETE');
    expect(await completedItems(h, examId)).toHaveLength(1);
  });

  it('a payment for an exam this service does not know is transient, then permanent', async () => {
    const who = randomUUID();
    await expect(deliver(h, paymentCaptured('no-such-exam', who), 0)).rejects.toBeInstanceOf(TransientError);
    await expect(deliver(h, paymentCaptured('no-such-exam', who), 4)).rejects.toBeInstanceOf(PermanentError);
  });

  it('a payment after withdrawal never resurrects the application; the fee fact is recorded and nothing is announced', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    expect((await h.http('POST', `${meUrl(examId)}/withdraw`, { token: h.token('candidate', who), body: { reason: 'moved' } })).status).toBe(200);
    expect(await deliver(h, paymentCaptured(examId, who))).toBe('ok');
    expect(await row(examId, who)).toMatchObject({ status: 'WITHDRAWN', fee_status: 'PAID' });
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(0);
    expect(await outboxEvents(h, examId, 'application.withdrawn')).toHaveLength(1);
  });

  it('withdrawal after completion: WITHDRAWN, one application.withdrawn, and late duplicates change nothing', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const roll = await applyAndSubmit(h, examId, who);
    const pay = paymentCaptured(examId, who);
    await deliver(h, pay);
    const res = await h.http('POST', `${meUrl(examId)}/withdraw`, { token: h.token('candidate', who), body: { reason: 'got another job' } });
    expect(res.body).toMatchObject({ status: 'WITHDRAWN', rollNo: roll, alreadyWithdrawn: false });
    await deliver(h, pay); // redelivered
    await deliver(h, paymentCaptured(examId, who)); // re-emitted
    expect((await row(examId, who)).status).toBe('WITHDRAWN');
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(1);
    const withdrawn = await outboxEvents(h, examId, 'application.withdrawn');
    expect(withdrawn).toHaveLength(1);
    expect(registry.toCurrent('application.withdrawn', 1, withdrawn[0]!.payload)).toEqual({ candidateId: who, rollNo: roll, reason: 'got another job' });
  });
});

describe('withdrawal', () => {
  it('racing with the payment, in either order, never resurrects the application and never announces a completion after the withdrawal', async () => {
    const examId = await createOpenExam(h);
    const people = Array.from({ length: 30 }, () => randomUUID());
    for (const [i, id] of people.entries()) await applyAndSubmit(h, examId, id, i + 1);
    await Promise.all(
      people.flatMap((id) => [
        deliver(h, paymentCaptured(examId, id)),
        h.http('POST', `${meUrl(examId)}/withdraw`, { token: h.token('candidate', id), body: { reason: 'race' } }),
      ]),
    );
    const completed = new Set((await completedItems(h, examId)).map((i) => i.candidateId));
    const events = await outboxEvents(h, examId);
    let paymentWon = 0;
    for (const id of people) {
      const r = await row(examId, id);
      expect(r.status).toBe('WITHDRAWN'); // the withdrawal always sticks
      expect(r.fee_status).toBe('PAID'); // and the money is accounted for whichever came first
      expect(events.filter((e) => e.type === 'application.withdrawn' && e.payload.candidateId === id)).toHaveLength(1);
      if (completed.has(id)) {
        paymentWon++;
        const done = events.find((e) => e.type === 'application.completed' && e.payload.items.some((i: { candidateId: string }) => i.candidateId === id))!;
        const gone = events.find((e) => e.type === 'application.withdrawn' && e.payload.candidateId === id)!;
        expect(done.seq).toBeLessThan(gone.seq);
      }
    }
    expect(completed.size).toBe(paymentWon);
    const inv = await h.http('GET', `/internal/exams/${examId}/invariants`, { headers: { 'x-service-token': h.cfg.serviceToken } });
    expect(inv.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });

  it('is idempotent: repeated and concurrent withdrawals emit application.withdrawn once', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    const t = h.token('candidate', who);
    const results = await Promise.all(Array.from({ length: 10 }, () => h.http('POST', `${meUrl(examId)}/withdraw`, { token: t, body: {} })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => !r.body.alreadyWithdrawn)).toHaveLength(1);
    const withdrawn = await outboxEvents(h, examId, 'application.withdrawn');
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]!.payload.reason).toBe('withdrawn by the candidate');
  });

  it('a draft has nothing to withdraw', async () => {
    const examId = await createOpenExam(h);
    const t = h.token('candidate', randomUUID());
    await h.http('PUT', meUrl(examId), { token: t, body: validProfile(1) });
    const res = await h.http('POST', `${meUrl(examId)}/withdraw`, { token: t, body: {} });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('NOT_SUBMITTED');
  });

  it('the controller can withdraw any candidate (reason required); other staff and candidates cannot', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const roll = await applyAndSubmit(h, examId, who);
    const url = `/api/v1/exams/${examId}/applications/${who}/withdraw`;
    expect((await h.http('POST', url, { token: h.token('helpdesk'), body: { reason: 'nope nope' } })).status).toBe(403);
    expect((await h.http('POST', url, { token: h.token('candidate', randomUUID()), body: { reason: 'nope nope' } })).status).toBe(403);
    expect((await h.http('POST', url, { token: h.token('controller'), body: {} })).status).toBe(400);
    const ok = await h.http('POST', url, { token: h.token('controller'), body: { reason: 'disqualified: impersonation' } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ candidateId: who, rollNo: roll, status: 'WITHDRAWN', reason: 'disqualified: impersonation' });
    expect((await outboxEvents(h, examId, 'application.withdrawn'))[0]!.payload.reason).toBe('disqualified: impersonation');
    expect((await h.http('POST', `/api/v1/exams/${examId}/applications/${randomUUID()}/withdraw`, { token: h.token('controller'), body: { reason: 'who is this' } })).status).toBe(404);
  });
});

describe('summary and helpdesk lookup', () => {
  it('counts by status and fee status; only the right staff may read it', async () => {
    const examId = await createOpenExam(h);
    const ids = Array.from({ length: 4 }, () => randomUUID());
    for (const [i, id] of ids.entries()) await applyAndSubmit(h, examId, id, i + 1);
    await deliver(h, paymentCaptured(examId, ids[0]!));
    await deliver(h, paymentWaived(examId, ids[1]!));
    await h.http('POST', `${meUrl(examId)}/withdraw`, { token: h.token('candidate', ids[2]!), body: {} });
    await h.http('PUT', meUrl(examId), { token: h.token('candidate', randomUUID()), body: validProfile(9) }); // a draft
    const url = `/api/v1/exams/${examId}/applications/summary`;
    const res = await h.http('GET', url, { token: h.token('controller') });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total: 5,
      byStatus: { DRAFT: 1, SUBMITTED: 1, COMPLETE: 2, WITHDRAWN: 1 },
      byFeeStatus: { PENDING: 3, PAID: 1, WAIVED: 1, SEEDED: 0 },
      seeded: 0,
      organic: 5,
      rollNumbers: { assigned: 4, next: 'SG26000005' },
    });
    for (const role of ['helpdesk', 'results_officer', 'admin'] as const) expect((await h.http('GET', url, { token: h.token(role) })).status).toBe(200);
    for (const role of ['candidate', 'finance', 'key_expert'] as const) expect((await h.http('GET', url, { token: h.token(role) })).status).toBe(403);
  });

  it('lookup by roll number is masked: no DOB, e-mail or photo; unknown roll numbers are 404', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = h.token('candidate', who);
    await h.http('PUT', meUrl(examId), { token: t, body: { ...validProfile(1), name: 'Venkata Teja', phone: '+919876543210' } });
    await h.http('PUT', `${meUrl(examId)}/photo`, { token: t, raw: png(1) });
    const roll = (await h.http('POST', `${meUrl(examId)}/submit`, { token: t })).body.rollNo;
    const res = await h.http('GET', `/api/v1/exams/${examId}/applications/lookup?rollNo=${roll}`, { token: h.token('helpdesk') });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rollNo: roll, status: 'SUBMITTED', feeStatus: 'PENDING', name: 'V*** T***', phone: '+91******3210', submittedAt: h.clock.iso(examId) });
    expect(JSON.stringify(res.body)).not.toMatch(/1999|example|photo|dob|email/i);
    expect((await h.http('GET', `/api/v1/exams/${examId}/applications/lookup?rollNo=SG26999999`, { token: h.token('admin') })).status).toBe(404);
    expect((await h.http('GET', `/api/v1/exams/${examId}/applications/lookup?rollNo=${roll}`, { token: t })).status).toBe(403);
    expect((await h.http('GET', `/api/v1/exams/${examId}/applications/lookup`, { token: h.token('helpdesk') })).status).toBe(400);
  });
});
