import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { Harness, T_PUBLISH, corrected, referenceMerit, setSmallPages } from './results-harness';

/** The HTTP surface of the results service: who may call what, what is refused and when, and the shapes clients rely on. */
let db: TestDb;
let n = 0;
const newExam = () => `x-http-${++n}`;
let restorePages: () => void;

beforeAll(async () => {
  db = await createTestDb('results');
  restorePages = setSmallPages(10, 3);
});
afterAll(async () => {
  restorePages();
  await db.drop();
});

async function withHarness<T>(fn: (h: Harness) => Promise<T>, candidates = 30): Promise<T> {
  const h = await Harness.create(newExam(), db);
  await h.startHttp();
  try {
    await h.seedExam({ candidates });
    return await fn(h);
  } finally {
    await h.stopHttp();
  }
}

describe('authentication and roles', () => {
  it('every endpoint needs a token; candidates and departments are refused; the narrowest staff roles are enforced', async () => {
    await withHarness(async (h) => {
      const body = { publishAt: T_PUBLISH };
      expect((await h.http('POST', h.url('/revisions'), { body })).status).toBe(401);
      expect((await h.http('GET', h.url('/revisions'))).status).toBe(401);
      for (const role of ['candidate', 'department', 'hub', 'centre', 'finance']) {
        expect((await h.http('POST', h.url('/revisions'), { role, body })).status, `${role} may not stage`).toBe(403);
        expect((await h.http('GET', h.url('/revisions'), { role })).status, `${role} may not list`).toBe(403);
        expect((await h.http('GET', h.url('/merit'), { role })).status, `${role} may not read merit`).toBe(403);
      }
      // helpdesk reads manifests but can neither stage nor read the whole merit list; it may look up one roll number
      expect((await h.http('GET', h.url('/revisions'), { role: 'helpdesk' })).status).toBe(200);
      expect((await h.http('POST', h.url('/revisions'), { role: 'helpdesk', body })).status).toBe(403);
      expect((await h.http('GET', h.url('/merit'), { role: 'helpdesk' })).status).toBe(403);
      expect((await h.http('GET', h.url('/merit/SG26000001'), { role: 'helpdesk' })).status).toBe(403); // 403 NOT_PUBLISHED, but past the role check
      expect((await h.http('GET', h.url('/merit/SG26000001'), { role: 'helpdesk' })).body.error.code).toBe('NOT_PUBLISHED');
      // chaos tools are admin only; internal invariants need the service token
      expect((await h.http('POST', h.url('/merit/drop'), { role: 'results_officer' })).status).toBe(403);
      expect((await h.http('POST', h.url('/merit/rebuild'), { role: 'results_officer' })).status).toBe(403);
      const inv = `/internal/exams/${h.examId}/invariants`;
      expect((await h.http('GET', inv, { role: 'results_officer' })).status).toBe(403);
      expect((await h.http('GET', inv)).status).toBe(401);
      const ok = await h.http('GET', inv, { headers: { 'x-service-token': 'dev-only-service-token' } });
      expect(ok.status).toBe(200);
      expect(ok.body.service).toBe('results');
      expect(ok.body.checks.map((c: { id: string }) => c.id)).toEqual(['RES-1', 'RES-2', 'RES-3', 'RES-4', 'RES-5', 'RES-6']);
      expect(ok.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    });
  });

  it('validates its input: unusable bodies and parameters are 400 with a message, never a 500', async () => {
    await withHarness(async (h) => {
      const post = (body: unknown) => h.http('POST', h.url('/revisions'), { role: 'results_officer', body });
      expect((await post({})).status).toBe(400);
      expect((await post({ publishAt: 'whenever' })).status).toBe(400);
      expect((await post({ publishAt: T_PUBLISH, reason: 'x'.repeat(2_001) })).status).toBe(400);
      expect((await h.http('GET', h.url('/revisions/abc'), { role: 'results_officer' })).status).toBe(400);
      expect((await h.http('GET', h.url('/revisions/0'), { role: 'results_officer' })).status).toBe(400);
      expect((await h.http('GET', h.url('/revisions/99'), { role: 'results_officer' })).status).toBe(404);
      expect((await h.http('GET', h.url('/merit?limit=100000'), { role: 'results_officer' })).status).toBe(400);
      expect((await h.http('POST', h.url('/revisions/1/withdraw'), { role: 'results_officer', body: { reason: '' } })).status).toBe(400);
    });
  });
});

describe('staging through the API', () => {
  it('a closed gate answers 409 with the blockers (as a list and in the error details) and stages nothing', async () => {
    await withHarness(async (h) => {
      h.scanning = { complete: false, reasons: ['3 sheets await human review'] };
      h.scoring = { ...(h.scoring as object), pendingScoring: 5 };
      const res = await h.http('POST', h.url('/revisions'), { role: 'results_officer', body: { publishAt: T_PUBLISH } });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PREFLIGHT_FAILED');
      expect(res.body.blockers).toEqual(expect.arrayContaining([expect.stringMatching(/^PENDING_SCORING: /), expect.stringMatching(/^SCANNING_INCOMPLETE: .*3 sheets await human review/)]));
      expect(res.body.error.details.blockers).toEqual(res.body.blockers);
      expect(res.body.blockerDetails.map((b: { code: string }) => b.code).sort()).toEqual(['PENDING_SCORING', 'SCANNING_INCOMPLETE']);
      expect(await h.count('revisions')).toBe(0);
      expect(await h.count('merit')).toBe(0);
    });
  });

  it('202 with a manifest; the Idempotency-Key makes a retried request return the same revision', async () => {
    await withHarness(async (h) => {
      const first = await h.http('POST', h.url('/revisions'), { role: 'results_officer', body: { publishAt: T_PUBLISH }, headers: { 'idempotency-key': 'abc-1' } });
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({ revision: 1, kind: 'INITIAL', status: 'STAGING', previousRevision: null, publishAt: T_PUBLISH, replayed: false, reason: 'Initial publication', normRunId: 'run-1', keyVersion: 2, specVersion: 1 });
      const again = await h.http('POST', h.url('/revisions'), { role: 'results_officer', body: { publishAt: T_PUBLISH }, headers: { 'idempotency-key': 'abc-1' } });
      expect(again.status).toBe(202);
      expect(again.body.replayed).toBe(true);
      expect(again.headers.get('idempotent-replay')).toBe('true');
      expect(again.body.revision).toBe(1);
      // without the key, a second request while one is in flight is a conflict that names it
      const third = await h.http('POST', h.url('/revisions'), { role: 'results_officer', body: { publishAt: T_PUBLISH } });
      expect(third.status).toBe(409);
      expect(third.body.error).toMatchObject({ code: 'REVISION_IN_PROGRESS', details: { revision: 1, status: 'STAGING' } });
      expect(await h.count('revisions')).toBe(1);
    });
  });

  it('a past minute for the first publication is 422, and so is a missing reason for a later revision', async () => {
    await withHarness(async (h) => {
      const past = await h.http('POST', h.url('/revisions'), { role: 'results_officer', body: { publishAt: '2026-01-01T00:00:00Z' } });
      expect(past.status).toBe(422);
      expect(past.body.error.code).toBe('PUBLISH_AT_IN_PAST');
      await h.publishFirst();
      const cs2 = corrected(h.makeCandidates(30));
      await h.deliverNormRun('run-2', cs2, { specVersion: 2 });
      h.scoringSays('run-2', 30, { specVersion: 2 });
      const noReason = await h.http('POST', h.url('/revisions'), { role: 'results_officer', body: { publishAt: h.nowIso() } });
      expect(noReason.status).toBe(422);
      expect(noReason.body.error.code).toBe('REASON_REQUIRED');
    });
  });
});

describe('nothing is readable before the announced minute, then everything is, consistently', () => {
  it('merit, selections, diff and per-candidate lookups answer 403 NOT_PUBLISHED until the revision is published and its minute has come', async () => {
    await withHarness(async (h) => {
      const officer = { role: 'results_officer' };
      const reads = ['/merit', '/merit?revision=1', '/selections', '/selections?revision=1', '/revisions/1/diff'];
      const assertClosed = async (revisionExists = true) => {
        for (const p of reads) {
          const r = await h.http('GET', h.url(p), officer);
          // an explicit revision that does not exist is 404; everything that exists but is not yet public is 403
          const expected = !revisionExists && (p.includes('revision=1') || p.includes('/revisions/1')) ? 404 : 403;
          expect(r.status, p).toBe(expected);
          if (expected === 403) expect(r.body.error.code, p).toBe('NOT_PUBLISHED');
          expect(JSON.stringify(r.body), `${p} leaks no rows`).not.toMatch(/SG26\d{6}|rollNo|normalised/);
        }
        const one = await h.http('GET', h.url('/merit/SG26000001'), { role: 'helpdesk' });
        expect(one.status).toBe(403);
      };
      await assertClosed(false); // nothing staged
      await h.ask();
      await assertClosed(); // STAGING
      await h.runJobs();
      await assertClosed(); // STAGED: sealed rows exist but readers get nothing
      await h.lookupAcknowledges(1);
      await assertClosed(); // acknowledged, minute not yet
      // staff may see the manifest: counts, digest, minute, status, never rows
      const manifest = await h.http('GET', h.url('/revisions/1'), officer);
      expect(manifest.status).toBe(200);
      expect(manifest.body).toMatchObject({ revision: 1, status: 'STAGED', count: 30, lookupReady: true, visible: false, live: false, publishAt: T_PUBLISH });
      expect(manifest.body.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.body.ties.groups).toBeGreaterThan(0);
      expect(Object.keys(manifest.body)).not.toContain('items');

      h.setNow(new Date(Date.parse(T_PUBLISH) - 1_000).toISOString());
      await h.publishTick();
      await assertClosed(); // one second before the minute: still sealed
      h.setNow(T_PUBLISH);
      await h.publishTick();
      const open = await h.http('GET', h.url('/merit?limit=5'), officer);
      expect(open.status).toBe(200);
      expect(open.body).toMatchObject({ revision: 1, status: 'PUBLISHED', valid: true, supersededBy: null, count: 30 });
      expect(open.body.items).toHaveLength(5);

      // a clock that moves back behind the minute closes the door again (readers can never see a result "early")
      h.setNow(new Date(Date.parse(T_PUBLISH) - 60_000).toISOString());
      expect((await h.http('GET', h.url('/merit'), officer)).status).toBe(403);
    });
  });
});

describe('reading published results', () => {
  it('pages the merit list by position, names the live revision, and matches the independent reference order', async () => {
    await withHarness(async (h) => {
      const cs = h.makeCandidates(30);
      await h.publishFirst();
      const officer = { role: 'results_officer' };
      const ref = referenceMerit(cs);
      const seen: Array<{ rollNo: string; rank: number; position: number }> = [];
      let cursor = 0;
      for (let page = 0; page < 10; page++) {
        const r = await h.http('GET', h.url(`/merit?limit=7&cursor=${cursor}`), officer);
        expect(r.status).toBe(200);
        for (const i of r.body.items) seen.push({ rollNo: i.rollNo, rank: i.rank, position: i.position });
        if (r.body.nextCursor === null) break;
        cursor = r.body.nextCursor;
      }
      expect(seen).toEqual(ref);

      const selections = await h.http('GET', h.url('/selections'), officer);
      expect(selections.status).toBe(200);
      expect(selections.body.departments.map((d: { deptId: string }) => d.deptId)).toEqual(['dept-01', 'dept-02', 'dept-03']);
      const post = selections.body.departments[0].posts[0];
      expect(post.selected.length).toBeLessThanOrEqual(post.vacancies);
      const only = await h.http('GET', h.url('/selections?deptId=dept-02'), officer);
      expect(only.body.departments).toHaveLength(1);

      const top = await h.http('GET', h.url(`/merit/${ref[0]!.rollNo}`), { role: 'helpdesk' });
      expect(top.status).toBe(200);
      expect(top.body).toMatchObject({ rollNo: ref[0]!.rollNo, liveRevision: 1, current: { revision: 1, valid: true, rank: 1, position: 1 } });
      expect((await h.http('GET', h.url('/merit/SG26999999'), { role: 'helpdesk' })).status).toBe(404);

      const diffOfFirst = await h.http('GET', h.url('/revisions/1/diff'), officer);
      expect(diffOfFirst.status).toBe(422);
      expect(diffOfFirst.body.error.code).toBe('NO_PREVIOUS_REVISION');
    });
  });

  it('after a correction the replaced revision reads as invalid everywhere, and the diff lists exactly the candidates that changed', async () => {
    await withHarness(async (h) => {
      const cs = h.makeCandidates(30);
      await h.publishFirst();
      await h.publishCorrection(cs);
      const officer = { role: 'results_officer' };

      const list = await h.http('GET', h.url('/revisions'), officer);
      expect(list.body.liveRevision).toBe(2);
      expect(list.body.revisions.map((r: any) => [r.revision, r.status, r.supersededBy, r.live])).toEqual([[1, 'SUPERSEDED', 2, false], [2, 'PUBLISHED', null, true]]);
      expect(list.body.revisions[1]).toMatchObject({ kind: 'CORRECTION', previousRevision: 1, reason: 'Shift 2 normalisation parameters were wrong' });

      const old = await h.http('GET', h.url('/merit?revision=1&limit=3'), officer);
      expect(old.status).toBe(200);
      expect(old.body).toMatchObject({ revision: 1, status: 'SUPERSEDED', valid: false, supersededBy: 2 });
      const live = await h.http('GET', h.url('/merit?limit=3'), officer);
      expect(live.body).toMatchObject({ revision: 2, valid: true });
      expect((await h.http('GET', h.url('/selections?revision=1'), officer)).body).toMatchObject({ valid: false, supersededBy: 2 });

      // the helpdesk sees why a candidate's rank moved: both revisions, only one valid
      const moved = (await h.http('GET', h.url('/revisions/2/diff?limit=1000'), officer)).body;
      expect(moved.items.length).toBe(moved.changedCount - moved.items.filter((i: { change: string }) => i.change === 'REMOVED').length + 0);
      const first = moved.items[0];
      const history = await h.http('GET', h.url(`/merit/${first.rollNo}`), { role: 'helpdesk' });
      expect(history.body.history.map((x: { revision: number; valid: boolean }) => [x.revision, x.valid])).toEqual([[2, true], [1, false]]);
      expect(history.body.current.revision).toBe(2);
      expect(history.body.history[1].rank).toBe(first.previous.rank);
      expect(history.body.history[0].rank).toBe(first.current.rank);

      // the diff pages by roll number without gaps or repeats
      const pages: string[] = [];
      let cursor = '';
      for (let i = 0; i < 30; i++) {
        const r = await h.http('GET', h.url(`/revisions/2/diff?limit=4${cursor ? `&cursor=${cursor}` : ''}`), officer);
        pages.push(...r.body.items.map((x: { rollNo: string }) => x.rollNo));
        if (!r.body.nextCursor) break;
        cursor = r.body.nextCursor;
      }
      expect(pages).toEqual(moved.items.map((x: { rollNo: string }) => x.rollNo));
      expect(new Set(pages).size).toBe(pages.length);
    });
  });

  it('withdraw over HTTP: 200 for a staged revision, 409 NOT_WITHDRAWABLE for a published one, 404 for an unknown one', async () => {
    await withHarness(async (h) => {
      const officer = { role: 'results_officer' };
      await h.ask();
      await h.runJobs();
      const w = await h.http('POST', h.url('/revisions/1/withdraw'), { ...officer, body: { reason: 'wrong minute announced' } });
      expect(w.status).toBe(200);
      expect(w.body).toMatchObject({ status: 'WITHDRAWN', withdrawReason: 'wrong minute announced', alreadyWithdrawn: false });
      expect((await h.http('POST', h.url('/revisions/9/withdraw'), { ...officer, body: { reason: 'no such revision' } })).status).toBe(404);

      const h2 = await Harness.create(newExam(), db);
      await h2.startHttp();
      try {
        await h2.seedExam({ candidates: 30 });
        await h2.publishFirst();
        const r = await h2.http('POST', h2.url('/revisions/1/withdraw'), { ...officer, body: { reason: 'oops, published already' } });
        expect(r.status).toBe(409);
        expect(r.body.error.code).toBe('NOT_WITHDRAWABLE');
      } finally {
        await h2.stopHttp();
      }
    });
  });

  it('drop and rebuild over HTTP: reads say 503 MERIT_ROWS_MISSING until the admin rebuilds', async () => {
    await withHarness(async (h) => {
      await h.publishFirst();
      const officer = { role: 'results_officer' };
      const before = (await h.http('GET', h.url('/merit?limit=1000'), officer)).body;
      const drop = await h.http('POST', h.url('/merit/drop'), { role: 'admin' });
      expect(drop.status).toBe(200);
      expect(drop.body.deletedMerit).toBe(30);
      const gone = await h.http('GET', h.url('/merit'), officer);
      expect(gone.status).toBe(503);
      expect(gone.body.error.code).toBe('MERIT_ROWS_MISSING');
      expect((await h.http('GET', h.url('/selections'), officer)).status).toBe(503);
      const rebuilt = await h.http('POST', h.url('/merit/rebuild'), { role: 'admin' });
      expect(rebuilt.status).toBe(200);
      expect(rebuilt.body.allMatch).toBe(true);
      expect(rebuilt.body.revisions).toEqual([expect.objectContaining({ revision: 1, match: true, restored: true })]);
      expect((await h.http('GET', h.url('/merit?limit=1000'), officer)).body).toEqual(before);
    });
  });
});

describe('the control-room status', () => {
  it('reports key versions, runs, inputs, the gate and revisions; /pipeline is the gateway-safe alias', async () => {
    await withHarness(async (h) => {
      for (const leaf of ['status', 'pipeline']) {
        const r = await h.http('GET', h.url(`/${leaf}`), { role: 'results_officer' });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({
          examId: h.examId,
          keys: { latest: 2, final: 2 },
          inputs: { marks: 30, candidates: 30, posts: 6, vacancies: 11 },
          preflight: { ok: true, normRunId: 'run-1', blockers: [] },
          liveRevision: null,
          revisions: [],
        });
        expect(r.body.normRuns[0]).toMatchObject({ normRunId: 'run-1', final: true, eligible: 30, marksReceived: 30 });
      }
      h.scoringError = new Error('scoring is down');
      const blocked = await h.http('GET', h.url('/pipeline'), { role: 'results_officer' });
      expect(blocked.body.preflight.ok).toBe(false);
      expect(blocked.body.preflight.blockers[0]).toMatch(/^SCORING_UNREACHABLE/);
    });
  });
});
