import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { registry } from '@ph/contracts';
import { applyAndSubmit, createOpenExam, deliver, jpeg, outboxEvents, paymentCaptured, png, q, startHarness, validProfile } from './applications-testkit';
import type { Harness } from './applications-testkit';

const DAY = 86_400_000;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const photoUrl = (examId: string) => `/api/v1/exams/${examId}/applications/me/photo`;

describe('photo upload', () => {
  it('stores a versioned object, bumps photo_version, and a draft change emits no event', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = h.token('candidate', who);
    const a = await h.http('PUT', photoUrl(examId), { token: t, raw: png(1) });
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ photo: { key: `${examId}/${who}/v1.png`, version: 1, sha256: sha(png(1)) }, unchanged: false });
    expect(h.store.objects.get(`photos/${examId}/${who}/v1.png`)?.equals(png(1))).toBe(true);
    const b = await h.http('PUT', photoUrl(examId), { token: t, raw: jpeg(2) });
    expect(b.body.photo).toEqual({ key: `${examId}/${who}/v2.jpg`, version: 2, sha256: sha(jpeg(2)) });
    expect(await outboxEvents(h, examId, 'application.photo_updated')).toHaveLength(0);
    // old versions stay in the bucket: an admit card built from v1 can still be rendered or audited
    expect(h.store.objects.has(`photos/${examId}/${who}/v1.png`)).toBe(true);
  });

  it('a change after SUBMITTED emits application.photo_updated with version + 1, in the same transaction', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const roll = await applyAndSubmit(h, examId, who, 1);
    const t = h.token('candidate', who);
    const res = await h.http('PUT', photoUrl(examId), { token: t, raw: png(77) });
    expect(res.status).toBe(200);
    expect(res.body.photo.version).toBe(2);
    const events = await outboxEvents(h, examId, 'application.photo_updated');
    expect(events).toHaveLength(1);
    expect(registry.toCurrent('application.photo_updated', 1, events[0]!.payload)).toEqual({
      candidateId: who,
      rollNo: roll,
      photo: { key: `${examId}/${who}/v2.png`, version: 2, sha256: sha(png(77)) },
      updatedAt: h.clock.iso(examId),
    });
    // ...and again for the next one
    const again = await h.http('PUT', photoUrl(examId), { token: t, raw: jpeg(78) });
    expect(again.body.photo.version).toBe(3);
    expect((await outboxEvents(h, examId, 'application.photo_updated')).map((e) => e.payload.photo.version)).toEqual([2, 3]);
  });

  it('also announces the change for a COMPLETE application, and application.completed carries the CURRENT photo', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who, 1);
    const t = h.token('candidate', who);
    await h.http('PUT', photoUrl(examId), { token: t, raw: png(5) }); // v2 while SUBMITTED
    await deliver(h, paymentCaptured(examId, who));
    const completed = await outboxEvents(h, examId, 'application.completed');
    expect(completed[0]!.payload.items[0].photo).toEqual({ key: `${examId}/${who}/v2.png`, version: 2, sha256: sha(png(5)) });
    const res = await h.http('PUT', photoUrl(examId), { token: t, raw: png(6) }); // v3 while COMPLETE
    expect(res.body.photo.version).toBe(3);
    expect((await outboxEvents(h, examId, 'application.photo_updated')).map((e) => e.payload.photo.version)).toEqual([2, 3]);
  });

  it('uploading the bytes the application already has is a no-op (a retried request mints no version and no event)', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who, 1);
    const t = h.token('candidate', who);
    const putsBefore = h.store.puts;
    const retry = await h.http('PUT', photoUrl(examId), { token: t, raw: png(1) }); // the photo submitted with
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ unchanged: true, photo: { version: 1 } });
    expect(h.store.puts).toBe(putsBefore);
    expect(await outboxEvents(h, examId, 'application.photo_updated')).toHaveLength(0);
  });

  it('concurrent uploads serialise on the row: distinct bytes get distinct consecutive versions, identical bytes only one', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = h.token('candidate', who);
    const distinct = await Promise.all(Array.from({ length: 8 }, (_, i) => h.http('PUT', photoUrl(examId), { token: t, raw: png(100 + i) })));
    expect(distinct.every((r) => r.status === 200)).toBe(true);
    expect(distinct.map((r) => r.body.photo.version).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const [row] = await q(h, `select photo_version, photo_key, photo_sha256 from applications where candidate_id = $1`, [who]);
    expect(row.photo_version).toBe(8);
    expect(h.store.objects.get(`photos/${row.photo_key}`)).toBeDefined();
    expect(sha(h.store.objects.get(`photos/${row.photo_key}`)!)).toBe(row.photo_sha256); // the row points at the bytes it describes

    const other = randomUUID();
    const same = await Promise.all(Array.from({ length: 6 }, () => h.http('PUT', photoUrl(examId), { token: h.token('candidate', other), raw: png(9) })));
    expect(same.filter((r) => !r.body.unchanged)).toHaveLength(1);
    expect((await q(h, `select photo_version from applications where candidate_id = $1`, [other]))[0].photo_version).toBe(1);
  });

  it('rejects what is not a PNG/JPEG (by magic bytes, whatever the Content-Type says), too-large and empty bodies', async () => {
    const examId = await createOpenExam(h);
    const t = h.token('candidate', randomUUID());
    const text = await h.http('PUT', photoUrl(examId), { token: t, raw: Buffer.from('definitely not an image'), headers: { 'content-type': 'image/png' } });
    expect(text.status).toBe(415);
    expect(text.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    const gif = await h.http('PUT', photoUrl(examId), { token: t, raw: Buffer.from('GIF89a......') });
    expect(gif.status).toBe(415);
    // the declared type is ignored in both directions
    expect((await h.http('PUT', photoUrl(examId), { token: t, raw: png(1), headers: { 'content-type': 'text/plain' } })).status).toBe(200);
    const asJpg = await h.http('PUT', photoUrl(examId), { token: t, raw: jpeg(1), headers: { 'content-type': 'image/png' } });
    expect(asJpg.body.photo.key).toMatch(/\.jpg$/);
    const big = Buffer.concat([png(1), Buffer.alloc(1_048_576 - png(1).length + 1, 7)]);
    expect(big.length).toBe(1_048_577);
    expect((await h.http('PUT', photoUrl(examId), { token: t, raw: big })).status).toBe(413);
    const exactly = Buffer.concat([png(2), Buffer.alloc(1_048_576 - png(2).length, 7)]);
    expect(exactly.length).toBe(1_048_576);
    expect((await h.http('PUT', photoUrl(examId), { token: t, raw: exactly })).status).toBe(200);
    expect((await h.http('PUT', photoUrl(examId), { token: t })).status).toBe(400);
  });

  it('an object-store failure changes nothing: no new version, no event; the retry takes the same version number', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who, 1);
    const t = h.token('candidate', who);
    h.store.failPutsRemaining = 1;
    const failed = await h.http('PUT', photoUrl(examId), { token: t, raw: png(50) });
    expect(failed.status).toBe(500);
    expect((await q(h, `select photo_version from applications where candidate_id = $1`, [who]))[0].photo_version).toBe(1);
    expect(await outboxEvents(h, examId, 'application.photo_updated')).toHaveLength(0);
    const retry = await h.http('PUT', photoUrl(examId), { token: t, raw: png(50) });
    expect(retry.body.photo.version).toBe(2);
    expect(await outboxEvents(h, examId, 'application.photo_updated')).toHaveLength(1);
  });

  it('a crash between the object write and the commit leaves an orphan that the retry overwrites; the row never points at a missing object', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who, 1);
    const t = h.token('candidate', who);
    await h.db.pool.query(`
      create or replace function test_fail_photo_v2() returns trigger language plpgsql as $$
      begin
        if new.photo_version = 2 then raise exception 'injected failure after the object write'; end if;
        return new;
      end $$`);
    await h.db.pool.query(`create trigger test_fail_photo_v2 before update on applications for each row execute function test_fail_photo_v2()`);
    const lost = await h.http('PUT', photoUrl(examId), { token: t, raw: png(61) });
    await h.db.pool.query(`drop trigger test_fail_photo_v2 on applications`);
    expect(lost.status).toBe(500);
    const orphanKey = `photos/${examId}/${who}/v2.png`;
    expect(h.store.objects.get(orphanKey)?.equals(png(61))).toBe(true); // written, never referenced
    expect((await q(h, `select photo_version from applications where candidate_id = $1`, [who]))[0].photo_version).toBe(1);
    const retry = await h.http('PUT', photoUrl(examId), { token: t, raw: png(62) });
    expect(retry.body.photo).toMatchObject({ version: 2, sha256: sha(png(62)) });
    expect(h.store.objects.get(orphanKey)?.equals(png(62))).toBe(true); // overwritten with the bytes the row describes
    const [row] = await q(h, `select photo_key, photo_sha256 from applications where candidate_id = $1`, [who]);
    expect(sha(h.store.objects.get(`photos/${row.photo_key}`)!)).toBe(row.photo_sha256);
  });
});

describe('photo rules around the window and the exam', () => {
  it('a draft cannot get a photo after the window closed; a submitted application can, until the exam starts', async () => {
    const examId = await createOpenExam(h);
    const submitted = randomUUID();
    await applyAndSubmit(h, examId, submitted, 1);
    const draft = randomUUID();
    const td = h.token('candidate', draft);
    await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: td, body: validProfile(2) });

    h.clock.advance(11 * DAY, examId); // window closed (+10 d), exam is at +40 d
    const lateDraft = await h.http('PUT', photoUrl(examId), { token: td, raw: png(2) });
    expect(lateDraft.status).toBe(409);
    expect(lateDraft.body.error.code).toBe('WINDOW_CLOSED');
    const newcomer = await h.http('PUT', photoUrl(examId), { token: h.token('candidate', randomUUID()), raw: png(3) });
    expect(newcomer.status).toBe(409);
    const allowed = await h.http('PUT', photoUrl(examId), { token: h.token('candidate', submitted), raw: png(9) });
    expect(allowed.status).toBe(200);
    expect(allowed.body.photo.version).toBe(2);

    h.clock.advance(30 * DAY, examId); // now past the first shift
    const tooLate = await h.http('PUT', photoUrl(examId), { token: h.token('candidate', submitted), raw: png(10) });
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.error.code).toBe('EXAM_STARTED');
  });

  it('a withdrawn application cannot change its photo', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    await applyAndSubmit(h, examId, who, 1);
    const t = h.token('candidate', who);
    await h.http('POST', `/api/v1/exams/${examId}/applications/me/withdraw`, { token: t, body: { reason: 'changed my mind' } });
    const res = await h.http('PUT', photoUrl(examId), { token: t, raw: png(8) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('APPLICATION_WITHDRAWN');
  });
});

describe('photo download', () => {
  it('streams the candidate\'s own current photo with its type, a validator and the version', async () => {
    const examId = await createOpenExam(h);
    const who = randomUUID();
    const t = h.token('candidate', who);
    await h.http('PUT', photoUrl(examId), { token: t, raw: png(1) });
    await h.http('PUT', photoUrl(examId), { token: t, raw: jpeg(2) });
    const res = await h.http('GET', photoUrl(examId), { token: t });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('x-photo-version')).toBe('2');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.raw.equals(jpeg(2))).toBe(true);
    const cached = await h.http('GET', photoUrl(examId), { token: t, headers: { 'if-none-match': res.headers.get('etag')! } });
    expect(cached.status).toBe(304);
    expect((await h.http('GET', photoUrl(examId))).status).toBe(401);
  });

  it('is 404 until a photo exists', async () => {
    const examId = await createOpenExam(h);
    const res = await h.http('GET', photoUrl(examId), { token: h.token('candidate', randomUUID()) });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NO_PHOTO');
  });
});
