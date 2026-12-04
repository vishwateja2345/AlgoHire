import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admin, candidate, expert, setupKeys } from './keys-harness';
import type { Http, KeysHarness } from './keys-harness';

describe('keys: HTTP surface', () => {
  let h: KeysHarness;
  let http: Http;
  const exam = 'k-http';
  const P = `/api/v1/exams/${exam}`;
  beforeAll(async () => {
    h = await setupKeys();
    http = await h.startHttp();
  });
  afterAll(async () => {
    http.close();
    await h.stop();
  });

  it('only an admin generates a demo key, and it is deterministic from the seed', async () => {
    expect((await http.call('POST', `${P}/keys/versions/generate-demo`, expert, { seed: 'x' })).status).toBe(403);
    expect((await http.call('POST', `${P}/keys/versions/generate-demo`, candidate('c'), { seed: 'x' })).status).toBe(403);
    const a = await http.call('POST', `${P}/keys/versions/generate-demo`, admin, { seed: 'demo-1' });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ version: 1, status: 'PROVISIONAL' });
    expect((await http.call('POST', `${P}/keys/versions/generate-demo`, admin, { seed: 'demo-1' })).status).toBe(409); // a key already exists
    // the same seed in another exam gives the identical key
    const b = await http.call('POST', `/api/v1/exams/k-http-2/keys/versions/generate-demo`, admin, { seed: 'demo-1' });
    expect(b.status).toBe(201);
    const ka = (await http.call('GET', `${P}/keys/versions/1`, candidate('c'))).body.shifts;
    const kb = (await http.call('GET', `/api/v1/exams/k-http-2/keys/versions/1`, candidate('c'))).body.shifts;
    expect(ka).toEqual(kb);
    expect(Object.keys(ka)).toEqual(['1', '2', '3']);
  });

  it('publishing is for key experts; every authenticated role can read keys (candidates need the provisional key to object)', async () => {
    const v1 = (await http.call('GET', `${P}/keys/versions/1`, candidate('c1'))).body;
    const q17 = v1.shifts['1'][16] as string;
    const change = { basedOn: 1, reason: 'expert committee', changes: [{ shift: 1, q: 17, answers: q17 === 'A' ? 'B' : 'A' }] };
    expect((await http.call('POST', `${P}/keys/versions`, null, change)).status).toBe(401);
    expect((await http.call('POST', `${P}/keys/versions`, candidate('c1'), change)).status).toBe(403);
    expect((await http.call('POST', `${P}/keys/versions`, { sub: 'h', role: 'helpdesk' }, change)).status).toBe(403);
    const ok = await http.call('POST', `${P}/keys/versions`, expert, change);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ version: 2, status: 'REVISED', basedOn: 1, forced: false });
    expect(ok.body.changes).toEqual([{ shift: 1, q: 17, before: q17, after: change.changes[0]!.answers }]);

    const bad = await http.call('POST', `${P}/keys/versions`, expert, { reason: 'x' });
    expect(bad.status).toBe(400); // reason too short
    const stale = await http.call('POST', `${P}/keys/versions`, expert, change);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'STALE_BASE', details: { latestVersion: 2 } });
    const invalid = await http.call('POST', `${P}/keys/versions`, expert, { reason: 'bad entry', changes: [{ shift: 1, q: 3, answers: 'Z' }] });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('INVALID_KEY');

    const list = (await http.call('GET', `${P}/keys/versions`, candidate('c1'))).body;
    expect(list).toMatchObject({ latestVersion: 2, finalVersion: null });
    expect(list.versions.map((v: any) => [v.version, v.status, v.changeCount, v.final])).toEqual([[1, 'PROVISIONAL', 0, false], [2, 'REVISED', 1, false]]);
    expect(list.versions.every((v: any) => v.createdBy === undefined)).toBe(true); // who published it is for staff
    const staffList = (await http.call('GET', `${P}/keys/versions`, expert)).body;
    expect(staffList.versions.every((v: any) => typeof v.createdBy === 'string')).toBe(true);
    expect((await http.call('GET', `${P}/keys/versions/2`, candidate('c1'))).body.createdBy).toBeUndefined();
    expect((await http.call('GET', `${P}/keys/versions`, null)).status).toBe(401);
    expect((await http.call('GET', `${P}/keys/versions/9`, expert)).status).toBe(404);

    const diff = (await http.call('GET', `${P}/keys/versions/2/diff`, candidate('c1'))).body;
    expect(diff).toMatchObject({ from: 1, to: 2 });
    expect(diff.changes).toEqual([{ shift: 1, q: 17, kind: 'ANSWER_CHANGED', before: q17, after: change.changes[0]!.answers }]);
    expect((await http.call('GET', `${P}/keys/versions/1/diff`, expert)).status).toBe(400); // version 1 has no base
    expect((await http.call('GET', `${P}/keys/versions/2/diff?from=1`, expert)).status).toBe(200);
  });

  it('finalise over HTTP is idempotent; internal endpoints answer the service token only', async () => {
    const f1 = await http.call('POST', `${P}/keys/versions/2/finalise`, expert);
    expect(f1.status).toBe(200);
    expect(f1.body).toMatchObject({ version: 2, alreadyFinal: false });
    const f2 = await http.call('POST', `${P}/keys/versions/2/finalise`, expert);
    expect(f2.body).toMatchObject({ version: 2, alreadyFinal: true, finalisedAt: f1.body.finalisedAt });
    expect((await http.call('POST', `${P}/keys/versions/1/finalise`, expert)).status).toBe(409);
    expect((await http.call('POST', `${P}/keys/versions/2/finalise`, candidate('c'))).status).toBe(403);

    const latest = await fetch(`${http.url}/internal/exams/${exam}/keys/latest`, { headers: { 'x-service-token': 'dev-only-service-token' } });
    expect(await latest.json()).toEqual({ examId: exam, latestVersion: 2, finalVersion: 2, latestIsFinal: true });
    expect((await http.call('GET', `/internal/exams/${exam}/keys/latest`, expert)).status).toBe(403);
    const inv = (await (await fetch(`${http.url}/internal/exams/${exam}/invariants`, { headers: { 'x-service-token': 'dev-only-service-token' } })).json()) as any;
    expect(inv.service).toBe('keys');
    expect(inv.checks.map((c: { id: string }) => c.id)).toEqual(['KEYS-1', 'KEYS-2', 'KEYS-3', 'KEYS-4', 'KEYS-5']);
    expect(inv.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
  });
});
