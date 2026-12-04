import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { corruptPng } from '@ph/domain';
import { primaryImageKey } from '../../services/scanning/domain';
import { assignSeats, createHarness, makeSheet, otherScan, rolls, runJobs, seatsFor, sha256, startApi, tokenFor, uniqueExam } from './scanning-helpers';
import type { Api, Harness } from './scanning-helpers';

describe('scanning HTTP API: authorisation, resumable protocol over real sockets, image privacy', () => {
  let h: Harness;
  let api: Api;
  beforeAll(async () => {
    h = await createHarness();
    api = await startApi(h);
  });
  afterAll(async () => {
    await api.close();
    await h.close();
  });

  const hub = (hubId: string) => tokenFor({ sub: `hub-${hubId}`, role: 'hub', hubId });
  const ops = tokenFor({ sub: 'ops-1', role: 'scanning_ops' });
  const reviewer = (sub = 'rev-1') => tokenFor({ sub, role: 'reviewer' });
  const candidate = (sub: string) => tokenFor({ sub, role: 'candidate' });

  async function sendSheet(token: string, examId: string, hubId: string, batchId: string, sheet: ReturnType<typeof makeSheet>, chunk = 1500) {
    const s = await api.call('POST', `/api/v1/hubs/${hubId}/batches/${batchId}/sheets`, { token, body: { examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length } });
    expect([200, 201]).toContain(s.status);
    let off: number = s.body.offset;
    let last = s;
    while (s.body.state === 'OPEN' && off < sheet.png.length) {
      last = await api.call('PATCH', `/api/v1/uploads/${s.body.uploadId}`, { token, headers: { 'Upload-Offset': String(off) }, raw: sheet.png.subarray(off, off + chunk) });
      expect(last.status).toBe(200);
      off = last.body.offset;
      if (last.body.state === 'COMPLETE') break;
    }
    return { session: s.body, last: last.body };
  }

  it('hub tokens are scoped to their own hub; operators may act for any hub; others are refused', async () => {
    const examId = uniqueExam('auth');
    const body = { examId, batchId: 'B1', expectedSheets: 1 };
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { body })).status).toBe(401);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: hub('D02'), body })).status).toBe(403);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: candidate('c1'), body })).status).toBe(403);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: reviewer(), body })).status).toBe(403);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: hub('D01'), body })).status).toBe(201);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: ops, body })).status).toBe(200); // operators may act for any hub; same batch -> fetched, not recreated

    // another hub's upload does not exist for you
    const sheet = makeSheet(rolls(1)[0]!, 1, 1);
    const s = await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: hub('D01'), body: { examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length } });
    expect(s.status).toBe(201);
    expect((await api.call('GET', `/api/v1/uploads/${s.body.uploadId}`, { token: hub('D02') })).status).toBe(404);
    expect((await api.call('PATCH', `/api/v1/uploads/${s.body.uploadId}`, { token: hub('D02'), headers: { 'Upload-Offset': '0' }, raw: sheet.png.subarray(0, 10) })).status).toBe(404);
    expect((await api.call('DELETE', `/api/v1/uploads/${s.body.uploadId}`, { token: hub('D02') })).status).toBe(404);
    expect((await api.call('GET', `/api/v1/uploads/${s.body.uploadId}`, { token: hub('D01') })).status).toBe(200);
    expect((await api.call('GET', `/api/v1/hubs/D01/batches/B1?examId=${examId}`, { token: hub('D02') })).status).toBe(403);
  });

  it('the resumable protocol over HTTP: create, send, resume after a wrong offset, finish; repeating anything is harmless', async () => {
    const examId = uniqueExam('proto');
    const t = hub('D01');
    const [a, b] = rolls(2).map((r, i) => makeSheet(r, 1, i + 20));
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: t, body: { examId, batchId: 'B1', expectedSheets: 2 } })).status).toBe(201);
    const again = await api.call('POST', '/api/v1/hubs/D01/batches', { token: t, body: { examId, batchId: 'B1', expectedSheets: 2 } });
    expect(again.status).toBe(200);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: t, body: { examId, batchId: 'B1', expectedSheets: 5 } })).body.error.code).toBe('BATCH_EXPECTED_MISMATCH');
    expect((await api.call('POST', '/api/v1/hubs/D01/batches/NOPE/sheets', { token: t, body: { examId, rollNo: a!.rollNo, sha256: a!.sha, size: a!.png.length } })).body.error.code).toBe('BATCH_NOT_FOUND');

    const s = await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body: { examId, rollNo: a!.rollNo, sha256: a!.sha, size: a!.png.length } });
    expect(s).toMatchObject({ status: 201, body: { status: 'OPEN', offset: 0, state: 'OPEN' } });
    expect(s.headers.get('upload-offset')).toBe('0');
    const id = s.body.uploadId;
    expect((await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body: { examId, rollNo: a!.rollNo, sha256: a!.sha, size: a!.png.length } })).body.uploadId).toBe(id); // same session

    const p1 = await api.call('PATCH', `/api/v1/uploads/${id}`, { token: t, headers: { 'Upload-Offset': '0' }, raw: a!.png.subarray(0, 1000) });
    expect(p1).toMatchObject({ status: 200, body: { offset: 1000, state: 'OPEN' } });
    expect(p1.headers.get('upload-offset')).toBe('1000');
    const wrong = await api.call('PATCH', `/api/v1/uploads/${id}`, { token: t, headers: { 'Upload-Offset': '0' }, raw: a!.png.subarray(0, 1000) });
    expect(wrong.status).toBe(409);
    expect(wrong.body).toMatchObject({ offset: 1000, error: { code: 'OFFSET_MISMATCH', details: { offset: 1000 } } });
    expect(wrong.headers.get('upload-offset')).toBe('1000');
    expect((await api.call('PATCH', `/api/v1/uploads/${id}`, { token: t, raw: a!.png.subarray(1000, 1100) })).body.error.code).toBe('BAD_UPLOAD_OFFSET');
    expect((await api.call('PATCH', `/api/v1/uploads/${id}`, { token: t, headers: { 'Upload-Offset': '-3' }, raw: Buffer.alloc(1) })).status).toBe(400);
    const probe = await api.call('GET', `/api/v1/uploads/${id}`, { token: t });
    expect(probe.body).toMatchObject({ offset: 1000, size: a!.png.length, state: 'OPEN' });
    const done = await api.call('PATCH', `/api/v1/uploads/${id}`, { token: t, headers: { 'Upload-Offset': '1000' }, raw: a!.png.subarray(1000) });
    expect(done).toMatchObject({ status: 200, body: { state: 'COMPLETE', status: 'COMPLETE', outcome: 'STORED', offset: a!.png.length } });
    expect((await api.call('PATCH', `/api/v1/uploads/${id}`, { token: t, headers: { 'Upload-Offset': '0' }, raw: a!.png.subarray(0, 10) })).body).toMatchObject({ state: 'COMPLETE', outcome: 'STORED' }); // no-op
    expect((await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body: { examId, rollNo: a!.rollNo, sha256: a!.sha, size: a!.png.length } })).body.status).toBe('DUPLICATE');

    // completing needs both sheets
    const inc = await api.call('POST', '/api/v1/hubs/D01/batches/B1/complete', { token: t, body: { examId } });
    expect(inc).toMatchObject({ status: 409, body: { missing: 1, expected: 2, stored: 1, error: { code: 'BATCH_INCOMPLETE', details: { missing: 1, expected: 2, stored: 1 } } } });
    await sendSheet(t, examId, 'D01', 'B1', b!);
    const st = await api.call('GET', `/api/v1/hubs/D01/batches/B1?examId=${examId}`, { token: t });
    expect(st.body).toMatchObject({ state: 'OPEN', expected: 2, stored: 2, missing: 0, storedRolls: [a!.rollNo, b!.rollNo].sort() });
    expect((await api.call('POST', '/api/v1/hubs/D01/batches/B1/complete', { token: t, body: { examId } })).body).toMatchObject({ state: 'COMPLETE', alreadyComplete: false });
    expect((await api.call('POST', '/api/v1/hubs/D01/batches/B1/complete', { token: t, body: { examId } })).body).toMatchObject({ state: 'COMPLETE', alreadyComplete: true });
    const list = await api.call('GET', `/api/v1/hubs/D01/batches?examId=${examId}`, { token: t });
    expect(list.body.batches).toHaveLength(1);
  });

  it('validation: malformed bodies are 400, a declared SHA-256 that does not match is 422, an abandoned upload re-opens from 0', async () => {
    const examId = uniqueExam('validation');
    const t = hub('D01');
    const sheet = makeSheet(rolls(1)[0]!, 1, 30);
    await api.call('POST', '/api/v1/hubs/D01/batches', { token: t, body: { examId, batchId: 'B1', expectedSheets: 1 } });
    const bad = async (body: unknown) => (await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body })).status;
    expect(await bad({ examId, rollNo: 'sg 26!', sha256: sheet.sha, size: 10 })).toBe(400);
    expect(await bad({ examId, rollNo: sheet.rollNo, sha256: 'xyz', size: 10 })).toBe(400);
    expect(await bad({ examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: 0 })).toBe(400);
    expect(await bad({ examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: 9 * 1024 * 1024 })).toBe(400);
    expect((await api.call('POST', '/api/v1/hubs/D01/batches', { token: t, body: { examId, batchId: 'bad id!', expectedSheets: 1 } })).status).toBe(400);

    const s = await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body: { examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length } });
    const damaged = Buffer.from(sheet.png);
    damaged[50] = damaged[50]! ^ 1;
    const r = await api.call('PATCH', `/api/v1/uploads/${s.body.uploadId}`, { token: t, headers: { 'Upload-Offset': '0' }, raw: damaged });
    expect(r).toMatchObject({ status: 422, body: { error: { code: 'CHECKSUM_MISMATCH' } } });
    expect((await api.call('GET', `/api/v1/uploads/${s.body.uploadId}`, { token: t })).body.offset).toBe(0);

    await api.call('PATCH', `/api/v1/uploads/${s.body.uploadId}`, { token: t, headers: { 'Upload-Offset': '0' }, raw: sheet.png.subarray(0, 800) });
    expect((await api.call('DELETE', `/api/v1/uploads/${s.body.uploadId}`, { token: t })).body.state).toBe('ABORTED');
    const reopened = await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body: { examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length } });
    expect(reopened.body).toMatchObject({ uploadId: s.body.uploadId, state: 'OPEN', offset: 0 });
  });

  it('a connection that drops in the middle of a chunk leaves the server consistent; the hub asks for the offset and resumes', async () => {
    const examId = uniqueExam('drop');
    const t = hub('D01');
    const sheet = makeSheet(rolls(1)[0]!, 1, 31);
    await api.call('POST', '/api/v1/hubs/D01/batches', { token: t, body: { examId, batchId: 'B1', expectedSheets: 1 } });
    const s = await api.call('POST', '/api/v1/hubs/D01/batches/B1/sheets', { token: t, body: { examId, rollNo: sheet.rollNo, sha256: sheet.sha, size: sheet.png.length } });
    await api.call('PATCH', `/api/v1/uploads/${s.body.uploadId}`, { token: t, headers: { 'Upload-Offset': '0' }, raw: sheet.png.subarray(0, 1000) });

    // send the next chunk but cut the connection after 300 of its 1000 bytes
    await new Promise<void>((resolve) => {
      const url = new URL(`${api.base}/api/v1/uploads/${s.body.uploadId}`);
      const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: 'PATCH', headers: { authorization: `Bearer ${t}`, 'upload-offset': '1000', 'content-length': '1000' } });
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.write(sheet.png.subarray(1000, 1300));
      setTimeout(() => req.destroy(new Error('connection dropped')), 50);
    });
    await new Promise((r) => setTimeout(r, 150));
    const probe = await api.call('GET', `/api/v1/uploads/${s.body.uploadId}`, { token: t });
    expect(probe.body.offset).toBe(1000); // the half chunk was not applied
    const done = await api.call('PATCH', `/api/v1/uploads/${s.body.uploadId}`, { token: t, headers: { 'Upload-Offset': '1000' }, raw: sheet.png.subarray(1000) });
    expect(done.body).toMatchObject({ state: 'COMPLETE', outcome: 'STORED' });
    expect(h.store.objects.get(`sheets/${primaryImageKey(examId, sheet.rollNo)}`)!.equals(sheet.png)).toBe(true);
  });

  it('attendance: a centre may only report for itself; operators may report for any centre; the body is validated', async () => {
    const examId = uniqueExam('att');
    const [r] = rolls(1);
    await assignSeats(h, examId, seatsFor([r!], 'C-001'));
    const entry = { rollNo: r!, status: 'PRESENT', recordedAt: '2026-12-05T09:00:00.000Z' };
    const post = (token: string | undefined, body: unknown) => api.call('POST', `/api/v1/exams/${examId}/attendance`, { token, body });
    expect((await post(undefined, { centreId: 'C-001', entries: [entry] })).status).toBe(401);
    expect((await post(candidate('c'), { centreId: 'C-001', entries: [entry] })).status).toBe(403);
    expect((await post(tokenFor({ sub: 'centre-2', role: 'centre', centreId: 'C-002' }), { centreId: 'C-001', entries: [entry] })).status).toBe(403);
    expect((await post(tokenFor({ sub: 'centre-1', role: 'centre', centreId: 'C-001' }), { centreId: 'C-001', entries: [] })).status).toBe(400);
    expect((await post(tokenFor({ sub: 'centre-1', role: 'centre', centreId: 'C-001' }), { centreId: 'C-001', entries: [{ ...entry, recordedAt: 'yesterday' }] })).status).toBe(400);
    const ok = await post(tokenFor({ sub: 'centre-1', role: 'centre', centreId: 'C-001' }), { centreId: 'C-001', entries: [entry] });
    expect(ok).toMatchObject({ status: 200, body: { received: 1, applied: 1, rejected: 0, results: [{ rollNo: r, result: 'APPLIED' }] } });
    const opsDid = await post(ops, { centreId: 'C-001', entries: [{ ...entry, status: 'ABSENT', recordedAt: '2026-12-05T10:00:00.000Z' }] });
    expect(opsDid.body.applied).toBe(1);
    const wrongCentre = await post(ops, { centreId: 'C-002', entries: [entry] });
    expect(wrongCentre.body.results[0]).toMatchObject({ result: 'REJECTED', reason: 'NOT_SEATED_AT_THIS_CENTRE' }); // 200 with per-entry results
  });

  it('the review queue is for reviewers and scanning staff only; claims conflict between reviewers; resolve validates its body', async () => {
    const examId = uniqueExam('review');
    const [r] = rolls(1);
    const sheet = makeSheet(r!, 1, 32, 'blur');
    await assignSeats(h, examId, seatsFor([r!]));
    await sendSheet(hub('D01'), examId, 'D01', 'B1', sheet).catch(() => undefined);
    await api.call('POST', '/api/v1/hubs/D01/batches', { token: hub('D01'), body: { examId, batchId: 'B1', expectedSheets: 1 } });
    await sendSheet(hub('D01'), examId, 'D01', 'B1', sheet);
    await runJobs(h, { examId });
    const base = `/api/v1/exams/${examId}/review/items`;
    expect((await api.call('GET', base)).status).toBe(401);
    expect((await api.call('GET', base, { token: candidate('c') })).status).toBe(403);
    expect((await api.call('GET', base, { token: hub('D01') })).status).toBe(403);
    const list = await api.call('GET', `${base}?kind=UNREADABLE&state=OPEN&limit=5`, { token: reviewer('alice') });
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    const item = list.body.items[0];
    expect(item).toMatchObject({ kind: 'UNREADABLE', state: 'OPEN', rollNo: r, imageUrl: `/api/v1/exams/${examId}/sheets/${r}/image` });
    expect((await api.call('GET', `${base}?kind=BOGUS`, { token: reviewer() })).status).toBe(400);

    expect((await api.call('POST', `${base}/${item.id}/claim`, { token: reviewer('alice') })).body).toMatchObject({ state: 'CLAIMED', claimedBy: 'alice' });
    const clash = await api.call('POST', `${base}/${item.id}/claim`, { token: reviewer('bob') });
    expect(clash).toMatchObject({ status: 409, body: { error: { code: 'CLAIMED_BY_OTHER' } } });
    expect((await api.call('POST', `${base}/${item.id}/resolve`, { token: reviewer('bob'), body: { answers: sheet.responses } })).status).toBe(409);
    expect((await api.call('POST', `${base}/${item.id}/resolve`, { token: reviewer('alice'), body: { answers: 'nonsense' } })).status).toBe(400);
    expect((await api.call('POST', `${base}/${item.id}/resolve`, { token: reviewer('alice'), body: {} })).status).toBe(400);
    const resolved = await api.call('POST', `${base}/${item.id}/resolve`, { token: reviewer('alice'), body: { answers: sheet.responses } });
    expect(resolved).toMatchObject({ status: 200, body: { state: 'RESOLVED', resolvedBy: 'alice' } });
    const replay = await api.call('POST', `${base}/${item.id}/resolve`, { token: ops, body: { answers: sheet.responses } });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    expect((await api.call('POST', `${base}/${item.id}/resolve`, { token: ops, body: { answers: 'A'.repeat(150) } })).body.error.code).toBe('ALREADY_RESOLVED');
    expect((await api.call('GET', `${base}/${item.id}`, { token: ops })).body.state).toBe('RESOLVED');
  });

  it('sheet images: reviewers, scanning staff and the owning candidate only; everybody else gets 404; corrupt uploads are never shown as images to candidates', async () => {
    const examId = uniqueExam('image');
    const [good, broken, stranger] = rolls(3);
    const seats = seatsFor([good!, broken!]);
    await assignSeats(h, examId, seats);
    const goodSheet = makeSheet(good!, 1, 33);
    const second = otherScan(goodSheet, 77);
    const brokenSheet = { ...makeSheet(broken!, 1, 34), png: corruptPng(makeSheet(broken!, 1, 34).png, 'truncate', 3), sha: '' };
    brokenSheet.sha = sha256(brokenSheet.png);
    for (const hubId of ['D01', 'D02']) await api.call('POST', `/api/v1/hubs/${hubId}/batches`, { token: hub(hubId), body: { examId, batchId: 'B1', expectedSheets: 2 } });
    await sendSheet(hub('D01'), examId, 'D01', 'B1', goodSheet);
    await sendSheet(hub('D01'), examId, 'D01', 'B1', brokenSheet);
    await sendSheet(hub('D02'), examId, 'D02', 'B1', second); // conflicting second image
    await runJobs(h, { examId });

    const url = (roll: string, q = '') => `/api/v1/exams/${examId}/sheets/${roll}/image${q}`;
    const mine = candidate(seats[0]!.candidateId);
    const other = candidate(seats[1]!.candidateId);
    expect((await api.call('GET', url(good!))).status).toBe(401);
    const staff = await api.call('GET', url(good!), { token: reviewer() });
    expect(staff.status).toBe(200);
    expect(staff.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(JSON.stringify(staff.body)).length).toBeGreaterThan(0);
    const raw = await fetch(api.base + url(good!), { headers: { authorization: `Bearer ${reviewer()}` } });
    expect(Buffer.from(await raw.arrayBuffer()).equals(goodSheet.png)).toBe(true);
    const own = await fetch(api.base + url(good!), { headers: { authorization: `Bearer ${mine}` } });
    expect(own.status).toBe(200);
    expect(Buffer.from(await own.arrayBuffer()).equals(goodSheet.png)).toBe(true);
    expect((await api.call('GET', url(good!), { token: other })).status).toBe(404); // another candidate
    expect((await api.call('GET', url(stranger!), { token: reviewer() })).status).toBe(404); // no such sheet
    expect((await api.call('GET', url(stranger!), { token: mine })).status).toBe(404);
    // the second image of a conflicting upload: staff only
    const sec = await fetch(api.base + url(good!, `?sha256=${second.sha}`), { headers: { authorization: `Bearer ${ops}` } });
    expect(Buffer.from(await sec.arrayBuffer()).equals(second.png)).toBe(true);
    expect((await api.call('GET', url(good!, `?sha256=${second.sha}`), { token: mine })).status).toBe(404);
    // the corrupt upload sits in quarantine: staff can fetch the bytes, the candidate sees nothing
    const q = await fetch(api.base + url(broken!), { headers: { authorization: `Bearer ${reviewer()}` } });
    expect(q.status).toBe(200);
    expect(q.headers.get('content-type')).toBe('application/octet-stream');
    expect(Buffer.from(await q.arrayBuffer()).equals(brokenSheet.png)).toBe(true);
    expect((await api.call('GET', url(broken!), { token: other })).status).toBe(404);

    // sheet status: a candidate sees only their own, and only the safe fields
    const status = await api.call('GET', `/api/v1/exams/${examId}/sheets/${good}`, { token: mine });
    expect(status.body).toMatchObject({ rollNo: good, status: 'READ', readBy: 'OMR' });
    expect(status.body.hubId).toBeUndefined();
    expect((await api.call('GET', `/api/v1/exams/${examId}/sheets/${good}`, { token: other })).status).toBe(404);
    expect((await api.call('GET', `/api/v1/exams/${examId}/sheets/${good}`, { token: ops })).body.hubId).toBe('D01');
  });

  it('summary and internal endpoints are gated by role; internal ones need the service token', async () => {
    const examId = uniqueExam('summary');
    expect((await api.call('GET', `/api/v1/exams/${examId}/scanning/summary`, { token: reviewer() })).status).toBe(403);
    expect((await api.call('GET', `/api/v1/exams/${examId}/scanning/summary`, { token: ops })).status).toBe(200);
    expect((await api.call('GET', `/api/v1/exams/${examId}/scanning/summary`, { token: tokenFor({ sub: 'ro', role: 'results_officer' }) })).status).toBe(200);
    for (const path of [`/internal/exams/${examId}/coverage`, `/internal/exams/${examId}/invariants`]) {
      expect((await api.call('GET', path)).status).toBe(401);
      expect((await api.call('GET', path, { token: ops })).status).toBe(403);
      expect((await api.call('GET', path, { service: true })).status).toBe(200);
    }
    const cov = (await api.call('GET', `/internal/exams/${examId}/coverage`, { service: true })).body;
    expect(cov).toMatchObject({ presentCount: 0, absentCount: 0, sheetsStored: 0, presentWithoutSheet: 0, readPending: 0, unreadableOpen: 0, corruptOpen: 0, flaggedOpen: 0, conflictOpen: 0, notAllocatedOpen: 0, complete: true, reasons: [] });
    const inv = (await api.call('GET', `/internal/exams/${examId}/invariants`, { service: true })).body;
    expect(inv.service).toBe('scanning');
    expect(inv.checks.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(['SCAN-1', 'SCAN-2', 'SCAN-3', 'SCAN-4', 'SCAN-5']));
    expect(inv.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    const sum = (await api.call('GET', `/api/v1/exams/${examId}/scanning/summary`, { token: ops })).body;
    expect(sum).toMatchObject({ attendance: { present: 0, absent: 0 }, sheets: { total: 0 }, batches: {}, hubs: [] });
  });
});
