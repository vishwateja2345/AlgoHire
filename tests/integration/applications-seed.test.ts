import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CandidateRecord } from '@ph/contracts';
import { buildAvatars } from '../../services/applications/avatars';
import { candidateIdOf } from '../../services/applications/generator';
import { seedApplicants } from '../../services/applications/seed';
import type { SeedRequest } from '../../services/applications/seed';
import { applyAndSubmit, completedItems, createOpenExam, outboxEvents, q, startHarness } from './applications-testkit';
import type { Harness } from './applications-testkit';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const admin = () => h.token('admin');
const seedUrl = (examId: string) => `/api/v1/exams/${examId}/applications/seed`;
const invariants = async (examId: string) => (await h.http('GET', `/internal/exams/${examId}/invariants`, { headers: { 'x-service-token': h.cfg.serviceToken } })).body;
const req = (over: Partial<SeedRequest> = {}): SeedRequest => ({ count: 100, seed: 'fixed-seed', startIndex: 0, needsRate: 0.03, waiverRate: 0.08, districts: [], ...over });

describe('seeding', () => {
  it('seeding 5,000 twice yields 5,000 rows and no duplicate events', async () => {
    const examId = await createOpenExam(h);
    const first = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 5000 } });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ created: 5000, skipped: 0, firstRollNo: 'SG26000001', lastRollNo: 'SG26005000' });
    expect(first.body.durationMs).toBeGreaterThan(0);
    expect(first.body.firstCandidateId).toBe(candidateIdOf(examId, 0));

    const again = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 5000 } });
    expect(again.body).toMatchObject({ created: 0, skipped: 5000, firstRollNo: 'SG26000001', lastRollNo: 'SG26005000' }); // same range, same numbers

    expect((await q(h, `select count(*)::int as n from applications where exam_id = $1`, [examId]))[0].n).toBe(5000);
    const events = await outboxEvents(h, examId, 'application.completed');
    expect(events).toHaveLength(10);
    expect(events.every((e) => e.payload.items.length === 500)).toBe(true);
    const items = events.flatMap((e) => e.payload.items);
    expect(new Set(items.map((i) => i.candidateId)).size).toBe(5000);
    expect(new Set(items.map((i) => i.rollNo)).size).toBe(5000);
    for (const item of items) CandidateRecord.parse(item);
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [examId]))[0].next).toBe(5001); // counters advanced for new rows only
    const inv = await invariants(examId);
    expect(inv.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(inv.checks.find((c: { id: string }) => c.id === 'APPS-3').detail).toMatchObject({ completedApplications: 5000, unannounced: 0, ledgerEvents: 10, eventsStillInOutbox: 10 });
  });

  it('creates COMPLETE / SEEDED rows whose roll number is the index + 1 and whose records match the contract', async () => {
    const examId = await createOpenExam(h);
    await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 300, startIndex: 0, seed: 'abc', waiverRate: 0.25 } });
    const rows = await q(h, `select * from applications where exam_id = $1 order by roll_seq`, [examId]);
    expect(rows).toHaveLength(300);
    rows.forEach((r, i) => {
      expect(r).toMatchObject({ status: 'COMPLETE', fee_status: 'SEEDED', seeded: true, roll_seq: i + 1, photo_version: 1, candidate_id: candidateIdOf(examId, i) });
      expect(r.roll_no).toBe(`SG26${String(i + 1).padStart(6, '0')}`);
      expect(r.photo_key).toMatch(/^seed\/avatar-([0-9]|[12][0-9]|3[01])\.png$/);
      expect(h.store.objects.has(`photos/${r.photo_key}`)).toBe(true); // the avatar objects exist in the bucket
    });
    const items = await completedItems(h, examId);
    const waived = items.filter((i) => i.waived).length;
    expect(waived).toBeGreaterThan(40);
    expect(waived).toBeLessThan(110); // ~25% of 300
    // submittedAt is spread over the application window (opens .. closes), never outside it
    const exam = (await h.http('GET', `/api/v1/exams/${examId}`)).body;
    for (const i of items) {
      expect(Date.parse(i.submittedAt)).toBeGreaterThanOrEqual(Date.parse(exam.applicationOpensAt));
      expect(Date.parse(i.submittedAt)).toBeLessThanOrEqual(Date.parse(exam.applicationClosesAt));
    }
    expect(new Set(items.map((i) => i.submittedAt.slice(0, 10))).size).toBeGreaterThan(5);
    const photoSha = new Map(buildAvatars().map((a) => [a.key, a.sha256]));
    for (const i of items) expect(i.photo.sha256).toBe(photoSha.get(i.photo.key)); // the sha in the record is the sha of the stored object
  });

  it('honours the rates and the district restriction', async () => {
    const examId = await createOpenExam(h);
    const res = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 2000, seed: 'rates', needsRate: 0.5, waiverRate: 0, districts: ['D03', 'D04', 'D05', 'D06'] } });
    expect(res.status).toBe(200);
    const items = await completedItems(h, examId);
    const needy = items.filter((i) => i.needs.groundFloor || i.needs.scribe).length;
    expect(needy / items.length).toBeGreaterThan(0.45);
    expect(needy / items.length).toBeLessThan(0.55);
    expect(items.some((i) => i.waived)).toBe(false);
    for (const i of items) {
      expect(i.districtPrefs.length).toBe(3);
      expect(new Set(i.districtPrefs).size).toBe(3);
      for (const d of i.districtPrefs) expect(['D03', 'D04', 'D05', 'D06']).toContain(d);
    }
  });

  it('re-seeding with a different seed over the same range changes nothing (first writer wins) and announces nothing', async () => {
    const examId = await createOpenExam(h);
    await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 400, seed: 'one' } });
    const before = await q(h, `select candidate_id, profile from applications where exam_id = $1 order by roll_seq`, [examId]);
    const res = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 400, seed: 'two' } });
    expect(res.body).toMatchObject({ created: 0, skipped: 400 });
    expect(await q(h, `select candidate_id, profile from applications where exam_id = $1 order by roll_seq`, [examId])).toEqual(before);
    expect(await outboxEvents(h, examId, 'application.completed')).toHaveLength(1);
  });

  it('can be extended: a second call continues at startIndex and the roll numbers stay consecutive', async () => {
    const examId = await createOpenExam(h);
    await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 700 } });
    const more = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 500, startIndex: 700 } });
    expect(more.body).toMatchObject({ created: 500, firstRollNo: 'SG26000701', lastRollNo: 'SG26001200' });
    // an overlapping request only creates the missing tail
    const overlap = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 600, startIndex: 900 } });
    expect(overlap.body).toMatchObject({ created: 300, skipped: 300 });
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [examId]))[0].next).toBe(1501);
    expect((await invariants(examId)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(new Set((await completedItems(h, examId)).map((i) => i.candidateId)).size).toBe(1500);
  });

  it('two identical seed requests racing each other still create each applicant once', async () => {
    const examId = await createOpenExam(h);
    const [a, b] = await Promise.all([h.http('POST', seedUrl(examId), { token: admin(), body: { count: 3000 } }), h.http('POST', seedUrl(examId), { token: admin(), body: { count: 3000 } })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.created + b.body.created).toBe(3000);
    const items = await completedItems(h, examId);
    expect(items).toHaveLength(3000);
    expect(new Set(items.map((i) => i.candidateId)).size).toBe(3000);
    expect((await invariants(examId)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });
});

describe('seeding survives a crash', () => {
  it('a failure in the middle leaves a clean, gap-free prefix; repeating the request completes exactly what an uninterrupted run produces', async () => {
    const crashed = await createOpenExam(h);
    const clean = await createOpenExam(h);
    const doomed = candidateIdOf(crashed, 2500); // lives in the third chunk of 1000
    await h.db.pool.query(`
      create or replace function test_fail_seed() returns trigger language plpgsql as $$
      begin
        if new.candidate_id = '${doomed}' then raise exception 'injected crash in the middle of the seed'; end if;
        return new;
      end $$`);
    await h.db.pool.query(`create trigger test_fail_seed before insert on completed_emitted for each row execute function test_fail_seed()`);
    await expect(seedApplicants(h.deps, crashed, req({ count: 5000 }), { chunkSize: 1000 })).rejects.toThrow(/injected crash/);
    await h.db.pool.query(`drop trigger test_fail_seed on completed_emitted`);

    // only whole chunks are visible: rows, events, ledger and counter agree
    expect((await q(h, `select count(*)::int as n, max(roll_seq)::int as top from applications where exam_id = $1`, [crashed]))[0]).toEqual({ n: 2000, top: 2000 });
    expect((await completedItems(h, crashed)).length).toBe(2000);
    expect((await q(h, `select next from roll_counters where exam_id = $1`, [crashed]))[0].next).toBe(2001);
    expect((await invariants(crashed)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);

    const resumed = await seedApplicants(h.deps, crashed, req({ count: 5000 }), { chunkSize: 1000 });
    expect(resumed).toMatchObject({ created: 3000, skipped: 2000 });
    await seedApplicants(h.deps, clean, req({ count: 5000 }), { chunkSize: 1000 });

    const snapshot = async (examId: string) =>
      (await q(h, `select roll_no, profile, submitted_at, photo_key, photo_sha256, waived from applications where exam_id = $1 order by roll_seq`, [examId])).map((r) => JSON.stringify(r));
    expect(await snapshot(crashed)).toEqual(await snapshot(clean));
    const items = await completedItems(h, crashed);
    expect(items).toHaveLength(5000);
    expect(new Set(items.map((i) => i.candidateId)).size).toBe(5000);
    expect((await outboxEvents(h, crashed, 'application.completed')).length).toBe((await outboxEvents(h, clean, 'application.completed')).length);
    expect((await invariants(crashed)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });
});

describe('seeding next to real applications', () => {
  it('organic submissions continue after the seeded block, gap-free', async () => {
    const examId = await createOpenExam(h);
    await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 250 } });
    expect(await applyAndSubmit(h, examId, randomUUID(), 1)).toBe('SG26000251');
    expect(await applyAndSubmit(h, examId, randomUUID(), 2)).toBe('SG26000252');
    expect((await invariants(examId)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect((await h.http('GET', `/api/v1/exams/${examId}/applications/summary`, { token: h.token('controller') })).body).toMatchObject({ total: 252, seeded: 250, organic: 2, byStatus: { COMPLETE: 250, SUBMITTED: 2 }, byFeeStatus: { SEEDED: 250, PENDING: 2 } });
  });

  it('refuses a range that collides with real roll numbers, and one that would leave a hole', async () => {
    const examId = await createOpenExam(h);
    await applyAndSubmit(h, examId, randomUUID(), 1); // SG26000001
    await applyAndSubmit(h, examId, randomUUID(), 2); // SG26000002
    const clash = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 10 } });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('ROLL_RANGE_IN_USE');
    expect(clash.body.error.details).toEqual({ nextFreeIndex: 2 });
    expect((await q(h, `select count(*)::int as n from applications where exam_id = $1 and seeded`, [examId]))[0].n).toBe(0); // the refused request left nothing behind
    const gap = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 10, startIndex: 50 } });
    expect(gap.status).toBe(409);
    expect(gap.body.error.code).toBe('ROLL_GAP');
    const ok = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 10, startIndex: 2 } });
    expect(ok.body).toMatchObject({ created: 10, firstRollNo: 'SG26000003', lastRollNo: 'SG26000012' });
    expect((await invariants(examId)).checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });

  it('refuses to silently skip a seeded id that already exists as a real draft', async () => {
    const examId = await createOpenExam(h);
    const squatter = candidateIdOf(examId, 3);
    await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: h.token('candidate', squatter), body: { name: 'Early Bird' } });
    const res = await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 10 } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SEED_ID_COLLISION');
    expect((await q(h, `select count(*)::int as n from applications where exam_id = $1 and seeded`, [examId]))[0].n).toBe(0); // nothing half-done
  });
});

describe('a seeded candidate is an ordinary candidate afterwards', () => {
  it('can read their application and photo, change the photo (event with their roll number), and withdraw', async () => {
    const examId = await createOpenExam(h);
    await h.http('POST', seedUrl(examId), { token: admin(), body: { count: 20 } });
    const who = candidateIdOf(examId, 7);
    const t = h.token('candidate', who);
    const view = await h.http('GET', `/api/v1/exams/${examId}/applications/me`, { token: t });
    expect(view.body).toMatchObject({ status: 'COMPLETE', feeStatus: 'SEEDED', rollNo: 'SG26000008', feeDue: { amountPaise: 0 }, photo: { version: 1 } });
    expect(view.body.profile.districtPrefs.length).toBe(3);

    const photo = await h.http('GET', `/api/v1/exams/${examId}/applications/me/photo`, { token: t });
    expect(photo.status).toBe(200);
    expect(photo.raw.subarray(1, 4).toString()).toBe('PNG');

    const newPhoto = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('a brand new photo')]);
    const up = await h.http('PUT', `/api/v1/exams/${examId}/applications/me/photo`, { token: t, raw: newPhoto });
    expect(up.body.photo).toMatchObject({ version: 2, key: `${examId}/${who}/v2.png` });
    const updated = await outboxEvents(h, examId, 'application.photo_updated');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.payload).toMatchObject({ candidateId: who, rollNo: 'SG26000008', photo: { version: 2 } });

    expect((await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: t, body: { name: 'Nope' } })).status).toBe(409);
    const submitAgain = await h.http('POST', `/api/v1/exams/${examId}/applications/me/submit`, { token: t });
    expect(submitAgain.body).toEqual({ rollNo: 'SG26000008', status: 'COMPLETE', feeDue: { amountPaise: 0 } });
    expect((await h.http('POST', `/api/v1/exams/${examId}/applications/me/withdraw`, { token: t, body: { reason: 'test' } })).status).toBe(200);
    expect(await outboxEvents(h, examId, 'application.withdrawn')).toHaveLength(1);
  });
});

describe('the seed endpoint is a guarded backdoor', () => {
  it('admin only; validates its input; unknown exam is 404', async () => {
    const examId = await createOpenExam(h);
    for (const role of ['candidate', 'controller', 'helpdesk'] as const) {
      expect((await h.http('POST', seedUrl(examId), { token: h.token(role), body: { count: 5 } })).status).toBe(403);
    }
    expect((await h.http('POST', seedUrl(examId), { body: { count: 5 } })).status).toBe(401);
    for (const body of [{ count: 0 }, { count: -1 }, { count: 2.5 }, { count: 10, needsRate: 1.5 }, { count: 10, waiverRate: -0.1 }, { count: 10, districts: ['D99'] }, { count: 10, districts: ['D01', 'D01'] }, { count: 10, startIndex: 2_000_000_000 }, {}]) {
      expect((await h.http('POST', seedUrl(examId), { token: admin(), body })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await h.http('POST', seedUrl('no-such-exam'), { token: admin(), body: { count: 5 } })).status).toBe(404);
    expect((await q(h, `select count(*)::int as n from applications where exam_id = $1`, [examId]))[0].n).toBe(0);
  });

  it('is disabled (404) when DEMO_MODE is off, even for admins', async () => {
    const off = await startHarness({ demoMode: false });
    try {
      const examId = await createOpenExam(off);
      const res = await off.http('POST', seedUrl(examId), { token: off.token('admin'), body: { count: 5 } });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('DEMO_DISABLED');
      expect((await off.db.pool.query(`select 1 from applications`)).rowCount).toBe(0);
    } finally {
      await off.close();
    }
  });
});
