import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { registry } from '@ph/contracts';
import { applyAndSubmit, createOpenExam, outboxEvents, png, q, startHarness, validProfile } from './applications-testkit';
import type { Harness } from './applications-testkit';

const DAY = 86_400_000;
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const submitUrl = (examId: string) => `/api/v1/exams/${examId}/applications/me/submit`;
const meUrl = (examId: string) => `/api/v1/exams/${examId}/applications/me`;

async function prepare(examId: string, candidateId: string, n = 1): Promise<string> {
  const t = h.token('candidate', candidateId);
  expect((await h.http('PUT', meUrl(examId), { token: t, body: validProfile(n) })).status).toBe(200);
  expect((await h.http('PUT', `${meUrl(examId)}/photo`, { token: t, raw: png(n) })).status).toBe(200);
  return t;
}

describe('submit', () => {
  it('422 PROFILE_INCOMPLETE says exactly what is missing', async () => {
    const examId = await createOpenExam(h);
    const nothing = await h.http('POST', submitUrl(examId), { token: h.token('candidate', randomUUID()) });
    expect(nothing.status).toBe(422);
    expect(nothing.body.error.code).toBe('PROFILE_INCOMPLETE');

    const who = randomUUID();
    const t = h.token('candidate', who);
    await h.http('PUT', meUrl(examId), { token: t, body: { name: 'Half Done', dob: '1999-01-01' } });
    const partial = await h.http('POST', submitUrl(examId), { token: t });
    expect(partial.status).toBe(422);
    const missing = partial.body.error.details.map((d: { path: string }) => d.path).sort();
    expect(missing).toEqual(['category', 'districtPrefs', 'email', 'phone', 'photo', 'postPrefs']);
    expect(await q(h, `select roll_no from applications where candidate_id = $1`, [who])).toEqual([{ roll_no: null }]);
    expect(await outboxEvents(h, examId, 'application.submitted')).toHaveLength(0);
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [examId]))[0].next).toBe(1); // nothing consumed
  });

  it('assigns a roll number, announces application.submitted (with the waiver claim) and returns the fee due', async () => {
    const examId = await createOpenExam(h, { feePaise: 75_000 });
    const who = randomUUID();
    const t = await prepare(examId, who);
    await h.http('PUT', meUrl(examId), { token: t, body: { waiverClaim: { category: 'PWD', certificateNo: 'PWD-9' } } });
    const res = await h.http('POST', submitUrl(examId), { token: t });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rollNo: 'SG26000001', status: 'SUBMITTED', feeDue: { amountPaise: 75_000 } });
    const events = await outboxEvents(h, examId, 'application.submitted');
    expect(events).toHaveLength(1);
    expect(registry.toCurrent('application.submitted', 1, events[0]!.payload)).toEqual({
      candidateId: who,
      rollNo: 'SG26000001',
      name: 'Test Candidate 1',
      submittedAt: h.clock.iso(examId),
      waiverClaim: { category: 'PWD', certificateNo: 'PWD-9' },
    });
    const view = await h.http('GET', meUrl(examId), { token: t });
    expect(view.body).toMatchObject({ status: 'SUBMITTED', rollNo: 'SG26000001', feeStatus: 'PENDING', feeDue: { amountPaise: 75_000 }, profileEditable: false });
  });

  it('is idempotent: 20 concurrent submits of one application give one roll number and one application.submitted', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = await prepare(examId, who);
    const results = await Promise.all(Array.from({ length: 20 }, () => h.http('POST', submitUrl(examId), { token: t })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => r.body.rollNo)).size).toBe(1);
    expect(results[0]!.body.rollNo).toBe('SG26000001');
    expect(await outboxEvents(h, examId, 'application.submitted')).toHaveLength(1);
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [examId]))[0].next).toBe(2);
    // and again later
    const later = await h.http('POST', submitUrl(examId), { token: t });
    expect(later.body).toEqual(results[0]!.body);
    expect(await outboxEvents(h, examId, 'application.submitted')).toHaveLength(1);
  });

  it('hands out a gap-free sequence under 20 concurrent submits by different candidates', async () => {
    const examId = await createOpenExam(h);
    const people = Array.from({ length: 20 }, () => randomUUID());
    const tokens = await Promise.all(people.map((id, i) => prepare(examId, id, i + 1)));
    const results = await Promise.all(tokens.map((t) => h.http('POST', submitUrl(examId), { token: t })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const rolls = results.map((r) => r.body.rollNo as string).sort();
    expect(rolls).toEqual(Array.from({ length: 20 }, (_, i) => `SG26${String(i + 1).padStart(6, '0')}`));
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [examId]))[0].next).toBe(21);
    // every event carries the roll number its candidate really got
    const events = await outboxEvents(h, examId, 'application.submitted');
    expect(events).toHaveLength(20);
    const rows = await q(h, `select candidate_id, roll_no from applications where exam_id = $1`, [examId]);
    const byCandidate = new Map(rows.map((r) => [r.candidate_id, r.roll_no]));
    for (const e of events) expect(e.payload.rollNo).toBe(byCandidate.get(e.payload.candidateId));
    const inv = await h.http('GET', `/internal/exams/${examId}/invariants`, { headers: { 'x-service-token': h.cfg.serviceToken } });
    expect(inv.body.checks.find((c: { id: string }) => c.id === 'APPS-1')).toMatchObject({ ok: true, detail: { assigned: 20, highest: 20, holes: 0 } });
  });

  it('gives a roll number back when the submit fails: the sequence stays gap-free', async () => {
    const examId = await createOpenExam(h);
    const a = randomUUID();
    const doomed = randomUUID();
    const c = randomUUID();
    const [ta, td, tc] = await Promise.all([prepare(examId, a, 1), prepare(examId, doomed, 2), prepare(examId, c, 3)]);
    expect((await h.http('POST', submitUrl(examId), { token: ta })).body.rollNo).toBe('SG26000001');

    // a database-level fault: the outbox insert of this one candidate's event fails AFTER the counter was incremented
    await h.db.pool.query(`
      create or replace function test_fail_for_doomed() returns trigger language plpgsql as $$
      begin
        if new.body->>'type' = 'application.submitted' and new.body->'payload'->>'candidateId' = '${doomed}' then
          raise exception 'injected failure';
        end if;
        return new;
      end $$`);
    await h.db.pool.query(`create trigger test_fail_for_doomed before insert on outbox for each row execute function test_fail_for_doomed()`);
    const failed = await h.http('POST', submitUrl(examId), { token: td });
    expect(failed.status).toBe(500);
    await h.db.pool.query(`drop trigger test_fail_for_doomed on outbox`);

    expect((await q(h, `select status, roll_no from applications where candidate_id = $1`, [doomed]))[0]).toEqual({ status: 'DRAFT', roll_no: null });
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [examId]))[0].next).toBe(2);
    // the next submitter gets the number the failed one did not keep, and the failed one succeeds on retry right after
    expect((await h.http('POST', submitUrl(examId), { token: tc })).body.rollNo).toBe('SG26000002');
    expect((await h.http('POST', submitUrl(examId), { token: td })).body.rollNo).toBe('SG26000003');
    const inv = await h.http('GET', `/internal/exams/${examId}/invariants`, { headers: { 'x-service-token': h.cfg.serviceToken } });
    expect(inv.body.checks.find((x: { id: string }) => x.id === 'APPS-1').ok).toBe(true);
  });

  it('does not let a concurrent profile edit slip in around the submit: the event and the frozen profile agree', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = await prepare(examId, who);
    const edits = Array.from({ length: 12 }, (_, i) => h.http('PUT', meUrl(examId), { token: t, body: { name: `Edited Name ${i}` } }));
    const [submitted, ...saved] = await Promise.all([h.http('POST', submitUrl(examId), { token: t }), ...edits]);
    expect(submitted!.status).toBe(200);
    for (const s of saved) expect([200, 409]).toContain(s.status); // 200 = saved before the freeze, 409 = after
    const [row] = await q(h, `select profile->>'name' as name from applications where candidate_id = $1`, [who]);
    const [event] = await outboxEvents(h, examId, 'application.submitted');
    expect(event!.payload.name).toBe(row.name);
  });

  it('after the window closes: a first submit is refused, but a repeated submit still returns the same result', async () => {
    const examId = await createOpenExam(h);
    const early = randomUUID();
    const late = randomUUID();
    const te = await prepare(examId, early, 1);
    const tl = await prepare(examId, late, 2);
    const first = await h.http('POST', submitUrl(examId), { token: te });
    expect(first.status).toBe(200);
    h.clock.advance(11 * DAY, examId);
    const refused = await h.http('POST', submitUrl(examId), { token: tl });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('WINDOW_CLOSED');
    const replay = await h.http('POST', submitUrl(examId), { token: te });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await outboxEvents(h, examId, 'application.submitted')).toHaveLength(1);
  });

  it('keeps an independent roll counter per exam', async () => {
    const e1 = await createOpenExam(h);
    const e2 = await createOpenExam(h);
    const who = randomUUID();
    expect(await applyAndSubmit(h, e1, who)).toBe('SG26000001');
    expect(await applyAndSubmit(h, e2, who)).toBe('SG26000001');
    expect(await applyAndSubmit(h, e2, randomUUID(), 2)).toBe('SG26000002');
  });

  it('a withdrawn application cannot be submitted again; an unknown exam is 404', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const roll = await applyAndSubmit(h, examId, who);
    const t = h.token('candidate', who);
    expect((await h.http('POST', `${meUrl(examId)}/withdraw`, { token: t, body: {} })).status).toBe(200);
    const res = await h.http('POST', submitUrl(examId), { token: t });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('APPLICATION_WITHDRAWN');
    expect(roll).toBe('SG26000001');
    expect((await h.http('POST', submitUrl('no-such-exam'), { token: t })).status).toBe(404);
  });
});
