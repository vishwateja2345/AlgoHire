import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHttpApp, createLogger, createRedis, loadConfig, signToken } from '@ph/kernel';
import type { Redis, ServiceContext } from '@ph/kernel';
import type { Role } from '@ph/contracts';
import { routes } from '../../services/admitcards/routes';
import {
  BUCKETS,
  assignSeats,
  cid,
  deliver,
  liveCard,
  makeHarness,
  photoBytes,
  photoKey,
  roll,
  runJobs,
  seedWorld,
  sha256,
  takeJobs,
} from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';

describe('admit card HTTP API (real kernel HTTP stack, real Postgres, in-memory object store)', () => {
  let h: Harness;
  let redis: Redis;
  let server: Server;
  let base: string;
  let secret: string;

  const tok = (sub: string, role: Role) => `Bearer ${signToken({ sub, role }, secret)}`;
  const asCandidate = (n: number) => tok(cid(n), 'candidate');
  const api = (path: string, init: RequestInit & { auth?: string; service?: boolean } = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { ...(init.auth ? { authorization: init.auth } : {}), ...(init.service ? { 'x-service-token': 'dev-only-service-token' } : {}), ...(init.headers ?? {}) },
    });
  const download = (n: number, headers: Record<string, string> = {}) => api(`/api/v1/exams/${h.examId}/cards/me/download`, { auth: asCandidate(n), headers });

  beforeAll(async () => {
    h = await makeHarness({ chunkSize: 5 });
    redis = createRedis(REDIS);
    redis.on('error', () => undefined);
    const cfg = loadConfig('admitcards', 0, { database: false });
    cfg.qrSecret = h.deps.qrSecret;
    cfg.publicBaseUrl = h.deps.publicBaseUrl;
    secret = cfg.jwtSecret;
    const ctx = {
      cfg,
      log: createLogger('admitcards-http-test', 'test', 'silent'),
      pool: h.db.pool,
      redis,
      store: h.store,
      clock: h.clock,
      broker: { queueDepth: async () => ({ messages: 7, consumers: 2 }) },
      isApi: true,
      isWorker: true,
    } as unknown as ServiceContext;
    const app = createHttpApp({ cfg, routes: routes(ctx), pool: h.db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
    await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', () => r())));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    redis.disconnect();
    await h.close();
  });

  describe('before release, while generating, and ownership', () => {
    it('409 CARD_NOT_READY {state: NOT_RELEASED} until the controller releases', async () => {
      await seedWorld(h, 12);
      const r = await download(1);
      expect(r.status).toBe(409);
      const body = (await r.json()) as any;
      expect(body.error).toMatchObject({ code: 'CARD_NOT_READY', details: { state: 'NOT_RELEASED', ordinal: null, runDone: null, runTotal: null } });
    });

    it('release: only controllers/admins; 202 {runId}; a second call while planning returns the same run', async () => {
      const path = `/api/v1/exams/${h.examId}/cards/release`;
      expect((await api(path, { method: 'POST' })).status).toBe(401);
      expect((await api(path, { method: 'POST', auth: asCandidate(1) })).status).toBe(403);
      expect((await api(path, { method: 'POST', auth: tok('h1', 'helpdesk') })).status).toBe(403);
      const a = await api(path, { method: 'POST', auth: tok('c1', 'controller'), headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(a.status).toBe(202);
      const first = (await a.json()) as any;
      expect(first).toMatchObject({ runId: expect.stringMatching(/^run-/), state: 'PLANNING', alreadyPlanning: false });
      const b = await api(path, { method: 'POST', auth: tok('admin1', 'admin'), headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(((await b.json()) as any)).toMatchObject({ runId: first.runId, alreadyPlanning: true });
    });

    it('release without the exam timetable is a clear 409', async () => {
      const r = await api(`/api/v1/exams/no-such-exam/cards/release`, { method: 'POST', auth: tok('c1', 'controller') });
      expect(r.status).toBe(409);
      expect(((await r.json()) as any).error.code).toBe('EXAM_NOT_READY');
    });

    it('while the run is generating: 409 with the candidate\'s own position and the run progress', async () => {
      await runJobs(h, { queue: 'plan' });
      const jobs = await takeJobs(h, 'jobs.cards.render');
      // render the first chunk only (candidates 1..5), leave the rest queued
      const { renderChunk } = await import('../../services/admitcards/render');
      await renderChunk(h.deps, h.examId, jobs.sort((a, b) => a.seq - b.seq)[0]!.env.payload);

      const waiting = (await (await download(9)).json()) as any;
      expect(waiting.error.details).toMatchObject({ state: 'QUEUED', ordinal: 9, runDone: 5, runTotal: 12, ahead: 4, urgent: false }); // ahead = max(0, ordinal - done), as on the lookup status page
      const first = await download(2);
      expect(first.status).toBe(200); // generated already: downloadable while the run is still going
      // everyone else is rendered next
      for (const j of jobs.slice(1).sort((a, b) => a.seq - b.seq)) await renderChunk(h.deps, h.examId, j.env.payload);
    });

    it('200 with the candidate\'s OWN card only: headers, bytes, and no way to ask for somebody else\'s', async () => {
      const r1 = await download(1);
      expect(r1.status).toBe(200);
      const c1 = (await liveCard(h, 1))!;
      expect(r1.headers.get('content-type')).toBe('application/pdf');
      expect(r1.headers.get('etag')).toBe(`"${c1.token}"`);
      expect(r1.headers.get('cache-control')).toBe('private, max-age=60');
      expect(r1.headers.get('content-disposition')).toBe(`attachment; filename="admit-card-${roll(1)}.pdf"`);
      const bytes1 = Buffer.from(await r1.arrayBuffer());
      expect(bytes1.equals(await h.store.get(BUCKETS.cards, c1.object_key))).toBe(true);
      expect(bytes1.subarray(0, 5).toString()).toBe('%PDF-');

      const r2 = await download(2);
      const bytes2 = Buffer.from(await r2.arrayBuffer());
      expect(bytes2.equals(bytes1)).toBe(false);
      expect(bytes2.equals(await h.store.get(BUCKETS.cards, (await liveCard(h, 2))!.object_key))).toBe(true);

      // nothing in the request can redirect it: query strings, other ids in the path, header tricks
      const probe = await api(`/api/v1/exams/${h.examId}/cards/me/download?candidateId=${cid(2)}&candidate=${cid(2)}`, { auth: asCandidate(1), headers: { 'x-candidate-id': cid(2) } });
      expect(Buffer.from(await probe.arrayBuffer()).equals(bytes1)).toBe(true);
      const other = await api(`/api/v1/exams/${h.examId}/cards/${cid(2)}/download`, { auth: asCandidate(1) });
      expect(other.status).toBe(404);
      const other2 = await api(`/api/v1/exams/${h.examId}/cards/me/download/${cid(2)}`, { auth: asCandidate(1) });
      expect(other2.status).toBe(404);
    });

    it('401 without a valid token (none, garbage, wrong signing secret, expired); a stranger has nothing to download (404)', async () => {
      const path = `/api/v1/exams/${h.examId}/cards/me/download`;
      expect((await api(path)).status).toBe(401);
      expect((await api(path, { auth: 'Bearer not.a.jwt' })).status).toBe(401);
      expect((await api(path, { auth: `Bearer ${signToken({ sub: cid(1), role: 'candidate' }, 'another-secret')}` })).status).toBe(401);
      expect((await api(path, { auth: `Bearer ${signToken({ sub: cid(1), role: 'candidate' }, secret, -10)}` })).status).toBe(401);
      const stranger = await api(path, { auth: tok('00000000-0000-4000-8000-000000000000', 'candidate') });
      expect(stranger.status).toBe(404);
      expect(((await stranger.json()) as any).error.code).toBe('NO_ADMIT_CARD');
      // the service token passes role checks but has no card of its own; staff roles are not candidates at all
      expect((await api(path, { service: true })).status).toBe(404);
      expect((await api(path, { auth: tok('helpdesk-1', 'helpdesk') })).status).toBe(403);
    });

    it('If-None-Match: the current ETag gives 304 without touching storage; a stale ETag gets the new card', async () => {
      const c = (await liveCard(h, 3))!;
      const etag = `"${c.token}"`;
      let storageReads = 0;
      h.store.getFault = () => {
        storageReads++;
        return null;
      };
      for (const h2 of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
        const r = await download(3, { 'if-none-match': h2 });
        expect(r.status, h2).toBe(304);
        expect(r.headers.get('etag')).toBe(etag);
        expect(r.headers.get('cache-control')).toBe('private, max-age=60');
        expect((await r.arrayBuffer()).byteLength).toBe(0);
      }
      expect(storageReads).toBe(0);
      expect((await download(3, { 'if-none-match': '"stale"' })).status).toBe(200);
      h.store.getFault = null;
    });
  });

  describe('replacement while the candidate is looking', () => {
    it('after a photo update the old card is gone at once: 409 (priority job pending), then 200 with a NEW etag; the old etag never validates', async () => {
      const old = (await liveCard(h, 4))!;
      const bytes = photoBytes(4, 2);
      await h.store.put(BUCKETS.photos, photoKey(h.examId, 4, 2), bytes);
      await deliver(h, 'application.photo_updated', { candidateId: cid(4), rollNo: roll(4), photo: { key: photoKey(h.examId, 4, 2), version: 2, sha256: sha256(bytes) }, updatedAt: h.clock.iso(h.examId) });

      const pending = await download(4, { 'if-none-match': `"${old.token}"` }); // the browser still holds the old card
      expect(pending.status).toBe(409);
      expect(((await pending.json()) as any).error.details).toMatchObject({ state: 'QUEUED', ordinal: null, urgent: true });

      await runJobs(h);
      const now = await download(4, { 'if-none-match': `"${old.token}"` });
      expect(now.status).toBe(200);
      expect(now.headers.get('etag')).not.toBe(`"${old.token}"`);
      expect(now.headers.get('x-card-version')).toBe('2');
    });

    it('a withdrawn candidate has no card to download', async () => {
      await deliver(h, 'application.withdrawn', { candidateId: cid(5), rollNo: roll(5), reason: 'withdrew' });
      const r = await download(5);
      expect(r.status).toBe(404);
      expect(((await r.json()) as any).error.code).toBe('NO_ADMIT_CARD');
    });

    it('a candidate who lost their seat is told the card is pending (not an error page)', async () => {
      const cur = (await liveCard(h, 6))!;
      await deliver(h, 'seat.released', { items: [{ candidateId: cid(6), rollNo: roll(6), centreId: cur.centre_id, shift: cur.shift, seatNo: cur.seat_no, reason: 'centre closed' }] });
      const r = await download(6);
      expect(r.status).toBe(409);
      expect(((await r.json()) as any).error.details.state).toBe('PENDING');
      await assignSeats(h, [{ n: 6, centreId: 'C-002', shift: 2, seatNo: 77, version: 2 }], 'TOPUP');
      await runJobs(h);
      expect((await download(6)).status).toBe(200);
    });
  });

  describe('storage trouble', () => {
    it('a lost PDF is rebuilt from the card\'s own snapshot: identical bytes, restored to storage', async () => {
      const c = (await liveCard(h, 7))!;
      const original = Buffer.from(await h.store.get(BUCKETS.cards, c.object_key));
      h.store.remove(BUCKETS.cards, c.object_key);
      const r = await download(7);
      expect(r.status).toBe(200);
      expect(Buffer.from(await r.arrayBuffer()).equals(original)).toBe(true);
      expect(await h.store.exists(BUCKETS.cards, c.object_key)).toBe(true);
    });

    it('a storage outage is a retryable 503, never a wrong or empty card', async () => {
      h.store.getFault = () => new Error('S3 connection reset');
      const r = await download(8);
      expect(r.status).toBe(503);
      expect(((await r.json()) as any).error.code).toBe('CARD_STORAGE_UNAVAILABLE');
      h.store.getFault = null;
    });
  });

  describe('operations routes', () => {
    it('runs list / run detail (progress, rate, ETA) / summary / candidate history, with the narrowest roles', async () => {
      const list = await api(`/api/v1/exams/${h.examId}/cards/runs`, { auth: tok('c1', 'controller') });
      expect(list.status).toBe(200);
      const runs = ((await list.json()) as any).runs;
      expect(runs.length).toBeGreaterThanOrEqual(1);
      expect(runs[0]).toMatchObject({ state: 'COMPLETED', kind: 'RELEASE', total: 12, done: 12, failed: 0, pending: 0, percent: 100, etaSeconds: 0, etaAt: null });
      expect(typeof runs[0].avgRatePerSec).toBe('number');

      const one1 = await api(`/api/v1/exams/${h.examId}/cards/runs/${runs[0].runId}`, { auth: tok('h1', 'helpdesk') });
      expect(one1.status).toBe(200);
      expect(((await one1.json()) as any).runId).toBe(runs[0].runId);
      expect((await api(`/api/v1/exams/${h.examId}/cards/runs/nope`, { auth: tok('c1', 'controller') })).status).toBe(404);
      expect((await api(`/api/v1/exams/${h.examId}/cards/runs`, { auth: asCandidate(1) })).status).toBe(403);
      expect((await api(`/api/v1/exams/${h.examId}/cards/runs?limit=0`, { auth: tok('c1', 'controller') })).status).toBe(400);

      const sum = (await (await api(`/api/v1/exams/${h.examId}/cards/summary`, { auth: tok('c1', 'controller') })).json()) as any;
      expect(sum.cards).toMatchObject({ ISSUED: 11, QUEUED: 0, WITHDRAWN: 1 });
      expect(sum.cards.SUPERSEDED).toBeGreaterThanOrEqual(2);
      expect(sum.live).toBe(sum.cards.ISSUED + sum.cards.QUEUED);
      expect(sum.queueDepthHint).toMatchObject({ renderJobsReady: 7, renderConsumers: 2 });

      const hist = (await (await api(`/api/v1/exams/${h.examId}/cards/candidates/${cid(4)}`, { auth: tok('h1', 'helpdesk') })).json()) as any;
      expect(hist.liveVersion).toBe(2);
      expect(hist.versions.map((v: any) => [v.version, v.status, v.reason])).toEqual([[2, 'ISSUED', null], [1, 'SUPERSEDED', 'PHOTO_UPDATED']]);
      expect(hist.versions[0].token).toBe((await liveCard(h, 4))!.token);
      expect((await api(`/api/v1/exams/${h.examId}/cards/candidates/${cid(4)}`, { auth: asCandidate(4) })).status).toBe(403); // not even your own history through the ops route
      expect((await api(`/api/v1/exams/${h.examId}/cards/candidates/${cid(999)}`, { auth: tok('h1', 'helpdesk') })).status).toBe(404);
    });

    it('heal: 404 for an unknown run, 202 with a new HEAL run otherwise (controllers only)', async () => {
      const runs = ((await (await api(`/api/v1/exams/${h.examId}/cards/runs`, { auth: tok('c1', 'controller') })).json()) as any).runs;
      const path = (id: string) => `/api/v1/exams/${h.examId}/cards/runs/${id}/heal`;
      expect((await api(path('nope'), { method: 'POST', auth: tok('c1', 'controller') })).status).toBe(404);
      expect((await api(path(runs[0].runId), { method: 'POST', auth: tok('h1', 'helpdesk') })).status).toBe(403);
      const ok = await api(path(runs[0].runId), { method: 'POST', auth: tok('c1', 'controller') });
      expect(ok.status).toBe(202);
      expect(((await ok.json()) as any)).toMatchObject({ healedRunId: runs[0].runId, replacedFailed: 0, runId: expect.stringMatching(/^run-/) });
      await runJobs(h);
    });

    it('/internal/exams/:examId/invariants answers only to the service token and reports CARD-1..8, all green', async () => {
      const path = `/internal/exams/${h.examId}/invariants`;
      expect((await api(path)).status).toBe(401);
      expect((await api(path, { auth: tok('c1', 'controller') })).status).toBe(403);
      const r = await api(path, { service: true });
      expect(r.status).toBe(200);
      const body = (await r.json()) as any;
      expect(body.service).toBe('admitcards');
      expect(body.checks.map((c: any) => c.id)).toEqual(['CARD-1', 'CARD-2', 'CARD-3', 'CARD-4', 'CARD-5', 'CARD-6', 'CARD-7', 'CARD-8']);
      expect(body.checks.filter((c: any) => !c.ok)).toEqual([]);
    });
  });
});
