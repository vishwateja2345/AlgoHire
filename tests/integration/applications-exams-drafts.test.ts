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

describe('exams', () => {
  it('creates an exam with the documented defaults and announces it with exactly one exam.created', async () => {
    const id = `defaults-${randomUUID().slice(0, 6)}`;
    h.clock.advance(-60 * DAY, id); // the exam's own clock is before the default close, as a scenario runner would set it
    const res = await h.http('POST', '/api/v1/exams', { token: h.token('admin'), body: { id, name: 'Saptagiri State Recruitment Exam 2026', shortName: 'SSRB 2026' } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id,
      year: 2026,
      examDate: '2026-12-12',
      feePaise: 50_000,
      objectionFeePaise: 10_000,
      questionsPerShift: 150,
      options: ['A', 'B', 'C', 'D'],
      marking: { correct: 100, wrong: -25, blank: 0 },
      applicationClosesAt: '2026-11-12T18:29:59.000Z', // end of 2026-11-12 IST = examDate - 30 days
      applicationStatus: 'OPEN',
    });
    expect(res.body.shifts).toEqual([
      { id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:30', endTime: '12:30' },
      { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
      { id: 3, label: 'Shift 3', date: '2026-12-13', startTime: '09:30', endTime: '12:30' },
    ]);
    expect(Date.parse(res.body.applicationOpensAt)).toBeLessThanOrEqual(h.clock.nowMs(id)); // "open now-ish"

    const events = await outboxEvents(h, id, 'exam.created');
    expect(events).toHaveLength(1);
    expect(() => registry.toCurrent('exam.created', 1, events[0]!.payload)).not.toThrow();
    expect(events[0]!.payload).toMatchObject({ shortName: 'SSRB 2026', feePaise: 50_000, shifts: res.body.shifts });
    const counter = await q(h, `select next from roll_counters where exam_id = $1`, [id]);
    expect(counter).toEqual([{ next: 1 }]);
  });

  it('generates an id from the short name when none is given', async () => {
    const res = await h.http('POST', '/api/v1/exams', { token: h.token('admin'), body: { name: 'Another exam', shortName: 'Group IV 2027' } });
    expect(res.status).toBe(201);
    expect(res.body.id).toMatch(/^group-iv-2027-[0-9a-f]{6}$/);
  });

  it('refuses a duplicate id with 409 and announces nothing more', async () => {
    const id = await createOpenExam(h);
    const again = await h.http('POST', '/api/v1/exams', { token: h.token('admin'), body: { id, name: 'dup', shortName: 'DUP' } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('EXAM_EXISTS');
    expect(await outboxEvents(h, id, 'exam.created')).toHaveLength(1);
  });

  it('creates the exam exactly once when 10 requests race for the same id', async () => {
    const id = `race-${randomUUID().slice(0, 6)}`;
    const results = await Promise.all(Array.from({ length: 10 }, () => h.http('POST', '/api/v1/exams', { token: h.token('admin'), body: { id, name: 'race', shortName: 'RACE' } })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
    expect(await outboxEvents(h, id, 'exam.created')).toHaveLength(1);
  });

  it('validates the definition: inverted explicit window, bad shifts, bad id', async () => {
    const admin = h.token('admin');
    const inverted = await h.http('POST', '/api/v1/exams', {
      token: admin,
      body: { name: 'Exam X', shortName: 'XX', applicationOpensAt: '2026-10-02T00:00:00Z', applicationClosesAt: '2026-10-01T00:00:00Z' },
    });
    expect(inverted.status).toBe(400);
    expect(inverted.body.error.details[0].path).toBe('applicationClosesAt');
    const badShift = await h.http('POST', '/api/v1/exams', {
      token: admin,
      body: { name: 'Exam X', shortName: 'XX', shifts: [{ id: 1, date: '2026-12-12', startTime: '12:30', endTime: '09:30' }] },
    });
    expect(badShift.status).toBe(400);
    const badId = await h.http('POST', '/api/v1/exams', { token: admin, body: { id: 'has space/slash', name: 'Exam X', shortName: 'XX' } });
    expect(badId.status).toBe(400);
  });

  it('is public to read; unknown exams are 404; only admins create', async () => {
    const id = await createOpenExam(h);
    const one = await h.http('GET', `/api/v1/exams/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.applicationStatus).toBe('OPEN');
    const list = await h.http('GET', '/api/v1/exams?limit=500');
    expect(list.status).toBe(200);
    expect(list.body.some((e: { id: string }) => e.id === id)).toBe(true);
    expect((await h.http('GET', '/api/v1/exams/nope-nope')).status).toBe(404);
    for (const role of ['candidate', 'controller', 'helpdesk'] as const) {
      expect((await h.http('POST', '/api/v1/exams', { token: h.token(role), body: { name: 'x', shortName: 'XX' } })).status).toBe(403);
    }
    expect((await h.http('POST', '/api/v1/exams', { body: { name: 'x', shortName: 'XX' } })).status).toBe(401);
  });
});

describe('draft application', () => {
  it('GET returns an empty DRAFT shell and does not create a row', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const res = await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: h.token('candidate', who) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'DRAFT', rollNo: null, profile: {}, photo: null, feeDue: null, profileEditable: true });
    expect(await q(h, `select 1 from applications where exam_id = $1`, [examId])).toHaveLength(0);
  });

  it('PUT merges what is sent, keeps what is omitted, clears with null, and normalises', async () => {
    const examId = await createOpenExam(h);
    const t = h.token('candidate', randomUUID());
    const first = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: validProfile(1) });
    expect(first.status).toBe(200);
    expect(first.body.profile).toMatchObject({ name: 'Test Candidate 1', phone: '+919876543210', email: 'cand1@example.test', category: 'OBC' });
    const second = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, {
      token: t,
      body: { category: 'SC', waiverClaim: { category: 'BPL', certificateNo: ' BPL-123 ' } },
    });
    expect(second.body.profile).toMatchObject({ name: 'Test Candidate 1', category: 'SC', waiverClaim: { category: 'BPL', certificateNo: 'BPL-123' } });
    const cleared = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: { waiverClaim: null, phone: null } });
    expect(cleared.body.profile.waiverClaim).toBeUndefined();
    expect(cleared.body.profile.phone).toBeUndefined();
    expect(cleared.body.profile.name).toBe('Test Candidate 1');
  });

  it.each([
    ['duplicate district preferences', { districtPrefs: ['D01', 'D01'] }, 'districtPrefs'],
    ['unknown district code', { districtPrefs: ['D99'] }, 'districtPrefs.0'],
    ['more than three districts', { districtPrefs: ['D01', 'D02', 'D03', 'D04'] }, 'districtPrefs'],
    ['unknown post id', { postPrefs: ['dept-41-P1'] }, 'postPrefs.0'],
    ['impossible date of birth', { dob: '2001-02-30' }, 'dob'],
    ['date of birth in the future', { dob: '2031-01-01' }, 'dob'],
    ['date of birth that is not ISO', { dob: '17/05/1999' }, 'dob'],
    ['needs that are not booleans', { needs: { groundFloor: 'yes', scribe: false } }, 'needs.groundFloor'],
    ['unknown category', { category: 'XX' }, 'category'],
    ['malformed e-mail', { email: 'nope' }, 'email'],
    ['phone that is not a number', { phone: 'call me maybe' }, 'phone'],
    ['unknown waiver category', { waiverClaim: { category: 'LOTTERY', certificateNo: 'abc' } }, 'waiverClaim.category'],
  ])('rejects %s with 400 and says which field', async (_label, body, path) => {
    const examId = await createOpenExam(h);
    const res = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: h.token('candidate', randomUUID()), body });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toContain(path);
  });

  it('closes on the EXAM clock: 409 WINDOW_CLOSED, reads still work', async () => {
    const examId = await createOpenExam(h);
    const t = h.token('candidate', randomUUID());
    expect((await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: validProfile(1) })).status).toBe(200);
    h.clock.advance(11 * DAY, examId); // past applicationClosesAt (+10 d); other exams are unaffected
    const late = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: { name: 'Too Late' } });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('WINDOW_CLOSED');
    const view = await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: t });
    expect(view.body.window.state).toBe('CLOSED');
    expect(view.body.profileEditable).toBe(false);
    const other = await createOpenExam(h);
    expect((await h.http('PUT', `/api/v1/exams/${other}/applications/me`, { token: t, body: validProfile(1) })).status).toBe(200);
  });

  it('is frozen once submitted: only the photo can still change', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who);
    const res = await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: h.token('candidate', who), body: { name: 'Changed After Submit' } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_SUBMITTED');
    const row = await q(h, `select profile->>'name' as name from applications where exam_id = $1 and candidate_id = $2`, [examId, who]);
    expect(row[0].name).toBe('Test Candidate 1');
  });

  it('concurrent saves never lose a field (each is one atomic merge)', async () => {
    const examId = await createOpenExam(h);
    const t = h.token('candidate', randomUUID());
    const parts = [{ name: 'Racer One' }, { dob: '1998-01-02' }, { phone: '9123456789' }, { email: 'racer@example.test' }, { category: 'GEN' }, { districtPrefs: ['D05'] }, { postPrefs: ['dept-03-P1'] }, { needs: { groundFloor: true, scribe: true } }];
    const results = await Promise.all(parts.map((body) => h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const view = await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: t });
    expect(Object.keys(view.body.profile).sort()).toEqual(['category', 'districtPrefs', 'dob', 'email', 'name', 'needs', 'phone', 'postPrefs']);
  });
});

describe('roles and ownership', () => {
  it('candidate routes need a candidate token; staff cannot use "me"; unauthenticated is 401', async () => {
    const examId = await createOpenExam(h);
    expect((await h.http('GET', `/api/v1/exams/${examId}/applications/me`)).status).toBe(401);
    for (const role of ['controller', 'helpdesk', 'finance'] as const) {
      expect((await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: h.token(role) })).status).toBe(403);
    }
    // admin passes the generic role check but has no candidate identity
    expect((await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: h.token('admin') })).status).toBe(403);
  });

  it('a candidate only ever sees their own application and photo (there is no way to name another)', async () => {
    const examId = await createOpenExam(h);
    const alice = randomUUID();
    const bob = randomUUID();
    await applyAndSubmit(h, examId, alice, 1);
    const bobView = await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: h.token('candidate', bob) });
    expect(bobView.body).toMatchObject({ candidateId: bob, status: 'DRAFT', rollNo: null });
    const bobPhoto = await h.http('GET', `/api/v1/exams/${examId}/applications/me/photo`, { token: h.token('candidate', bob) });
    expect(bobPhoto.status).toBe(404);
    const alicePhoto = await h.http('GET', `/api/v1/exams/${examId}/applications/me/photo`, { token: h.token('candidate', alice) });
    expect(alicePhoto.status).toBe(200);
    expect(alicePhoto.raw.equals(png(1))).toBe(true);
    // the staff withdraw route is not reachable by a candidate, whoever they try to name
    const attack = await h.http('POST', `/api/v1/exams/${examId}/applications/${alice}/withdraw`, { token: h.token('candidate', bob), body: { reason: 'sabotage' } });
    expect(attack.status).toBe(403);
    expect((await q(h, `select status from applications where candidate_id = $1`, [alice]))[0].status).toBe('SUBMITTED');
  });
});
