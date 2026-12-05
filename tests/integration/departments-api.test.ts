import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { postId } from '@ph/contracts';
import { verifySignature } from '../../services/departments/signing';
import { DeptHarness } from './departments-harness';

/** The HTTP surface of the departments service. */
let db: TestDb;
let n = 0;
const newExam = () => `x-dapi-${++n}`;

beforeAll(async () => {
  db = await createTestDb('departments');
});
afterAll(async () => {
  await db.drop();
});

async function withHarness<T>(fn: (h: DeptHarness) => Promise<T>, demoMode = true): Promise<T> {
  const h = await DeptHarness.create(newExam(), db);
  await h.startSim();
  await h.startHttp(demoMode);
  try {
    return await fn(h);
  } finally {
    await h.stop();
  }
}

const postDefined = async (h: DeptHarness) =>
  (await db.pool.query(`select body->'payload' as p from outbox where body->>'examId' = $1 and body->>'type' = 'post.defined' order by seq`, [h.examId])).rows.map((r) => r.p as { items: Array<Record<string, unknown>> });

const DEPT = (h: DeptHarness, id = 'dept-07') => h.url(`/${id}`);

describe('creating and updating departments', () => {
  it('PUT creates the department with a secret shown once, announces its posts, and a repeat changes and announces nothing', async () => {
    await withHarness(async (h) => {
      const body = { name: 'Revenue', webhookUrl: `${h.simUrl}/hook/dept-07`, posts: [{ postId: 'dept-07-P1', title: 'Clerk', vacancies: 4 }, { postId: 'dept-07-P2', title: 'Typist', vacancies: 2 }] };
      const first = await h.http('PUT', DEPT(h), { role: 'admin', body });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ deptId: 'dept-07', name: 'Revenue', created: true, postsAnnounced: 2 });
      expect(first.body.secret).toMatch(/^[0-9a-f]{64}$/);
      const stored = (await db.pool.query(`select secret from departments where exam_id = $1`, [h.examId])).rows[0].secret;
      expect(first.body.secret).toBe(stored);

      const again = await h.http('PUT', DEPT(h), { role: 'results_officer', body });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ created: false, postsAnnounced: 0 });
      expect(JSON.stringify(again.body)).not.toContain(stored); // never shown again

      const events = await postDefined(h);
      expect(events).toHaveLength(1);
      expect(events[0]!.items).toEqual([
        { postId: 'dept-07-P1', deptId: 'dept-07', deptName: 'Revenue', title: 'Clerk', vacancies: 4 },
        { postId: 'dept-07-P2', deptId: 'dept-07', deptName: 'Revenue', title: 'Typist', vacancies: 2 },
      ]);
    });
  });

  it('announces only what changed: a new vacancy count, a new post, or a rename (which touches every post of the department)', async () => {
    await withHarness(async (h) => {
      const base = { name: 'Revenue', posts: [{ postId: 'dept-07-P1', title: 'Clerk', vacancies: 4 }, { postId: 'dept-07-P2', title: 'Typist', vacancies: 2 }] };
      await h.http('PUT', DEPT(h), { role: 'admin', body: base });
      await h.http('PUT', DEPT(h), { role: 'admin', body: { ...base, posts: [{ postId: 'dept-07-P1', title: 'Clerk', vacancies: 9 }, base.posts[1]] } });
      await h.http('PUT', DEPT(h), { role: 'admin', body: { ...base, posts: [{ postId: 'dept-07-P1', title: 'Clerk', vacancies: 9 }, base.posts[1], { postId: 'dept-07-P3', title: 'Driver', vacancies: 1 }] } });
      await h.http('PUT', DEPT(h), { role: 'admin', body: { ...base, name: 'Revenue and Land', posts: [] } });
      const events = await postDefined(h);
      expect(events.map((e) => e.items.map((i) => i.postId))).toEqual([['dept-07-P1', 'dept-07-P2'], ['dept-07-P1'], ['dept-07-P3'], ['dept-07-P1', 'dept-07-P2', 'dept-07-P3']]);
      expect(events[1]!.items[0]).toMatchObject({ vacancies: 9 });
      expect(events[3]!.items.every((i) => i.deptName === 'Revenue and Land')).toBe(true);
    });
  });

  it('a post id belongs to one department; bad input is 400; the list never contains secrets', async () => {
    await withHarness(async (h) => {
      await h.http('PUT', DEPT(h, 'dept-07'), { role: 'admin', body: { name: 'Revenue', posts: [{ postId: 'shared-P1', title: 'Clerk', vacancies: 1 }] } });
      const clash = await h.http('PUT', DEPT(h, 'dept-08'), { role: 'admin', body: { name: 'Forest', posts: [{ postId: 'shared-P1', title: 'Guard', vacancies: 1 }] } });
      expect(clash.status).toBe(409);
      expect(clash.body.error.code).toBe('POST_OWNED_BY_OTHER_DEPARTMENT');
      expect(await h.count('departments', `and dept_id = 'dept-08'`)).toBe(0); // the whole request rolled back

      const put = (body: unknown) => h.http('PUT', DEPT(h), { role: 'admin', body });
      expect((await put({})).status).toBe(400);
      expect((await put({ name: 'x', posts: [{ postId: 'a', title: 't', vacancies: -1 }] })).status).toBe(400);
      expect((await put({ name: 'x', posts: [{ postId: 'a b', title: 't', vacancies: 1 }] })).status).toBe(400);
      expect((await put({ name: 'x', posts: [{ postId: 'a', title: 't', vacancies: 1 }, { postId: 'a', title: 'u', vacancies: 2 }] })).status).toBe(400);
      expect((await put({ name: 'x', webhookUrl: 'ftp://nope/x', posts: [] })).status).toBe(400);
      expect((await put({ name: 'x', webhookUrl: 'http://169.254.169.254/latest', posts: [] })).status).toBe(400);
      expect((await h.http('PUT', h.url('/bad id!'), { role: 'admin', body: { name: 'x' } })).status).toBe(400);

      const secret = (await db.pool.query(`select secret from departments where exam_id = $1 and dept_id = 'dept-07'`, [h.examId])).rows[0].secret as string;
      const list = await h.http('GET', h.url(''), { role: 'results_officer' });
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).not.toContain(secret);
      expect(list.body.departments[0]).toMatchObject({ deptId: 'dept-07', name: 'Revenue', vacancies: 1, feed: { entries: 0 }, deliveries: { pending: 0, delivered: 0, dead: 0 } });
    });
  });

  it('only admin / results_officer may define departments; candidates, departments and the public are refused', async () => {
    await withHarness(async (h) => {
      const body = { name: 'x', posts: [] };
      expect((await h.http('PUT', DEPT(h), { body })).status).toBe(401);
      for (const role of ['candidate', 'department', 'helpdesk', 'finance', 'hub']) expect((await h.http('PUT', DEPT(h), { role, deptId: 'dept-07', body })).status, role).toBe(403);
      expect((await h.http('GET', h.url(''), { role: 'candidate' })).status).toBe(403);
      expect((await h.http('GET', h.url(''), { role: 'helpdesk' })).status).toBe(200);
      expect((await h.http('POST', h.url('/generate'), { role: 'results_officer', body: {} })).status).toBe(403);
      expect((await h.http('POST', h.url('/dept-07/rotate-secret'), { role: 'results_officer' })).status).toBe(403);
    });
  });
});

describe('generating the demo departments', () => {
  it('creates 40 departments and 80 posts whose vacancies sum to the target, in one post.defined batch; repeating it announces nothing and reveals no secrets', async () => {
    await withHarness(async (h) => {
      const res = await h.http('POST', h.url('/generate'), { role: 'admin', body: { seed: 'demo' } });
      expect(res.status).toBe(201);
      expect(res.body.totalVacancies).toBe(3_200);
      expect(res.body.departments).toHaveLength(40);
      expect(res.body.departments.every((d: { created: boolean; secret: string }) => d.created && /^[0-9a-f]{64}$/.test(d.secret))).toBe(true);
      expect(res.body.departments[0]).toMatchObject({ deptId: 'dept-01', name: 'Revenue', posts: [{ postId: postId(1, 1) }, { postId: postId(1, 2) }] });
      const all = res.body.departments.flatMap((d: { posts: Array<{ vacancies: number }> }) => d.posts);
      expect(all).toHaveLength(80);
      expect(all.reduce((a: number, p: { vacancies: number }) => a + p.vacancies, 0)).toBe(3_200);
      expect(all.every((p: { vacancies: number }) => p.vacancies >= 1)).toBe(true);
      const events = await postDefined(h);
      expect(events).toHaveLength(1);
      expect(events[0]!.items).toHaveLength(80);

      const again = await h.http('POST', h.url('/generate'), { role: 'admin', body: { seed: 'demo' } });
      expect(again.status).toBe(201);
      expect(again.body.postsAnnounced).toBe(0);
      expect(again.body.departments.every((d: { created: boolean; secret?: string }) => !d.created && d.secret === undefined)).toBe(true);
      expect(await postDefined(h)).toHaveLength(1);
    });
  });

  it('scales to the applicant pool, honours explicit totals and counts, and is refused outside demo mode', async () => {
    await withHarness(async (h) => {
      const scaled = await h.http('POST', h.url('/generate'), { role: 'admin', body: { count: 10, targetCandidates: 450_000, seed: 's' } });
      expect(scaled.body.totalVacancies).toBe(1_600);
      expect(scaled.body.departments).toHaveLength(10);
      expect(scaled.body.departments.flatMap((d: { posts: Array<{ vacancies: number }> }) => d.posts).reduce((a: number, p: { vacancies: number }) => a + p.vacancies, 0)).toBe(1_600);
    });
    await withHarness(async (h) => {
      const small = await h.http('POST', h.url('/generate'), { role: 'admin', body: { count: 3, totalVacancies: 20 } });
      expect(small.body.totalVacancies).toBe(20);
      expect((await h.http('POST', h.url('/generate'), { role: 'admin', body: { count: 41 } })).status).toBe(400);
    });
    await withHarness(async (h) => {
      const off = await h.http('POST', h.url('/generate'), { role: 'admin', body: {} });
      expect(off.status).toBe(403);
      expect(await h.count('departments')).toBe(0);
    }, false);
  });
});

describe('secrets', () => {
  it('rotate-secret returns a new secret once; deliveries and pulled entries are signed with the new one from then on', async () => {
    await withHarness(async (h) => {
      const created = await h.http('PUT', DEPT(h, 'dept-01'), { role: 'admin', body: { name: 'Revenue', posts: [] } });
      const old = created.body.secret as string;
      await h.deliverNotice('dept-01', 1);
      const rotated = await h.http('POST', h.url('/dept-01/rotate-secret'), { role: 'admin' });
      expect(rotated.status).toBe(200);
      const fresh = rotated.body.secret as string;
      expect(fresh).not.toBe(old);
      const feed = (await h.http('GET', h.url('/dept-01/feed'), { role: 'department', deptId: 'dept-01' })).body.entries[0];
      const now = Math.floor(h.now().getTime() / 1000);
      const check = (secret: string) => verifySignature({ secret, timestamp: String(feed.timestamp), signature: feed.signature, rawBody: feed.rawBody, nowSeconds: now });
      expect(check(fresh)).toEqual({ ok: true });
      expect(check(old)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' }); // the old secret stopped working at once
      expect((await h.http('POST', h.url('/dept-99/rotate-secret'), { role: 'admin' })).status).toBe(404);
    });
  });
});

describe('what a department reads', () => {
  async function published(h: DeptHarness, revisions = [1, 2]) {
    await h.http('PUT', DEPT(h, 'dept-01'), { role: 'admin', body: { name: 'Revenue', posts: [] } });
    await h.http('PUT', DEPT(h, 'dept-02'), { role: 'admin', body: { name: 'Forest', posts: [] } });
    for (const rev of revisions) {
      await h.deliverNotice('dept-01', rev, rev === 2 ? { selected: ['SG26010001', 'SG26010009'], removed: ['SG26010002'], added: ['SG26010009'] } : {});
      await h.deliverNotice('dept-02', rev);
    }
  }
  const dept = (id: string) => ({ role: 'department', deptId: id });

  it('selection: 403 NOT_PUBLISHED until a revision is published; then the current list is valid and replaced revisions are invalid', async () => {
    await withHarness(async (h) => {
      await h.http('PUT', DEPT(h, 'dept-01'), { role: 'admin', body: { name: 'Revenue', posts: [] } });
      const before = await h.http('GET', h.url('/dept-01/selection'), dept('dept-01'));
      expect(before.status).toBe(403);
      expect(before.body.error.code).toBe('NOT_PUBLISHED');

      await h.deliverNotice('dept-01', 1);
      const first = await h.http('GET', h.url('/dept-01/selection'), dept('dept-01'));
      expect(first.body).toMatchObject({ deptId: 'dept-01', revision: 1, valid: true, supersededByRevision: null, kind: 'SELECTION_LIST', reason: 'Initial publication', department: { id: 'dept-01', name: 'Revenue' } });
      expect(first.body.posts[0].selected).toHaveLength(2);

      await h.deliverNotice('dept-01', 2, { selected: ['SG26010001', 'SG26010009'], removed: ['SG26010002'], added: ['SG26010009'] });
      const cur = await h.http('GET', h.url('/dept-01/selection'), dept('dept-01'));
      expect(cur.body).toMatchObject({ revision: 2, valid: true, kind: 'SELECTION_REVISION', reason: 'Correction 2' });
      expect(cur.body.posts[0]).toMatchObject({ added: ['SG26010009'], removed: ['SG26010002'] });
      expect(cur.body.history.map((x: { revision: number; valid: boolean }) => [x.revision, x.valid])).toEqual([[1, false], [2, true]]);

      const old = await h.http('GET', h.url('/dept-01/selection?revision=1'), dept('dept-01'));
      expect(old.body).toMatchObject({ revision: 1, valid: false, supersededByRevision: 2 }); // replaced: shows as invalid
      expect((await h.http('GET', h.url('/dept-01/selection?revision=7'), dept('dept-01'))).status).toBe(404);
      for (const role of ['admin', 'results_officer']) expect((await h.http('GET', h.url('/dept-01/selection'), { role })).status, role).toBe(200);
    });
  });

  it('a department sees only its own pages: another department gets 404 (not 403), candidates and the public are refused', async () => {
    await withHarness(async (h) => {
      await published(h);
      for (const leaf of ['selection', 'feed', 'deliveries']) {
        expect((await h.http('GET', h.url(`/dept-01/${leaf}`), dept('dept-02'))).status, `dept-02 reading dept-01 ${leaf}`).toBe(404);
        expect((await h.http('GET', h.url(`/dept-01/${leaf}`), dept('dept-01'))).status, `own ${leaf}`).toBe(200);
        expect((await h.http('GET', h.url(`/dept-01/${leaf}`), { role: 'candidate' })).status, `candidate ${leaf}`).toBe(403);
        expect((await h.http('GET', h.url(`/dept-01/${leaf}`))).status, `anonymous ${leaf}`).toBe(401);
        expect((await h.http('GET', h.url(`/dept-01/${leaf}`), { role: 'admin' })).status, `admin ${leaf}`).toBe(200);
      }
      expect((await h.http('GET', h.url('/dept-01/feed'), { role: 'results_officer' })).status).toBe(403); // the pull API is for the department and admin
    });
  });

  it('feed: every notification in order with its signature; pages by afterSeq; a pulled entry verifies and a tampered one does not', async () => {
    await withHarness(async (h) => {
      const secret = (await h.http('PUT', DEPT(h, 'dept-01'), { role: 'admin', body: { name: 'Revenue', posts: [] } })).body.secret as string;
      for (const rev of [1, 2, 3, 4, 5]) await h.deliverNotice('dept-01', rev);
      const page1 = await h.http('GET', h.url('/dept-01/feed?limit=2'), dept('dept-01'));
      expect(page1.body).toMatchObject({ headSeq: 5, nextAfterSeq: 2, hasMore: true });
      expect(page1.body.entries.map((e: { seq: number; revision: number }) => [e.seq, e.revision])).toEqual([[1, 1], [2, 2]]);
      const rest = await h.http('GET', h.url(`/dept-01/feed?afterSeq=${page1.body.nextAfterSeq}&limit=100`), dept('dept-01'));
      expect(rest.body.entries.map((e: { seq: number }) => e.seq)).toEqual([3, 4, 5]);
      expect(rest.body).toMatchObject({ hasMore: false, nextAfterSeq: 5, headSeq: 5 });
      expect((await h.http('GET', h.url('/dept-01/feed?afterSeq=5'), dept('dept-01'))).body.entries).toEqual([]);
      expect((await h.http('GET', h.url('/dept-01/feed?limit=0'), dept('dept-01'))).status).toBe(400);

      const now = Math.floor(h.now().getTime() / 1000);
      for (const e of [...page1.body.entries, ...rest.body.entries]) {
        expect(e.body.seq).toBe(e.seq);
        expect(e.body.eventId).toBe(e.eventId);
        expect(JSON.parse(e.rawBody)).toEqual(e.body);
        expect(verifySignature({ secret, timestamp: String(e.timestamp), signature: e.signature, rawBody: e.rawBody, nowSeconds: now })).toEqual({ ok: true });
        expect(verifySignature({ secret, timestamp: String(e.timestamp), signature: e.signature, rawBody: e.rawBody.replace('Clerk', 'Chief'), nowSeconds: now })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
        expect(e.delivery).toMatchObject({ state: 'PENDING', attempts: 0 });
      }
    });
  });

  it('deliveries: state per seq with attempts, next attempt and the last error, filterable by state', async () => {
    await withHarness(async (h) => {
      await h.addDepartment('dept-01');
      h.sim.controlDept('dept-01', { down: true });
      await h.deliverNotice('dept-01', 1);
      await h.deliverNotice('dept-01', 2);
      await h.tick();
      const all = await h.http('GET', h.url('/dept-01/deliveries'), dept('dept-01'));
      expect(all.body.deliveries.map((d: { seq: number; state: string; attempts: number }) => [d.seq, d.state, d.attempts])).toEqual([[1, 'PENDING', 1], [2, 'PENDING', 0]]);
      expect(all.body.deliveries[0]).toMatchObject({ lastStatus: 503, lastError: 'HTTP 503', deliveredAt: null });
      expect(all.body.deliveries[0].nextAttemptAt).toBe(new Date(h.now().getTime() + 5_000).toISOString());
      h.sim.controlDept('dept-01', { down: false });
      h.advance(5_000);
      await h.tick();
      const delivered = await h.http('GET', h.url('/dept-01/deliveries?state=DELIVERED'), dept('dept-01'));
      expect(delivered.body.deliveries.map((d: { seq: number }) => d.seq)).toEqual([1]);
      expect(delivered.body.deliveries[0].deliveredAt).toBe(h.nowIso());
    });
  });

  it('PUT /departments/me/webhook is for departments only, validates the url and never returns the secret', async () => {
    await withHarness(async (h) => {
      await h.http('PUT', DEPT(h, 'dept-01'), { role: 'admin', body: { name: 'Revenue', posts: [] } });
      const path = '/api/v1/departments/me/webhook';
      expect((await h.http('PUT', path, { body: { examId: h.examId, url: 'https://x.example/hook' } })).status).toBe(401);
      expect((await h.http('PUT', path, { role: 'admin', body: { examId: h.examId, url: 'https://x.example/hook' } })).status).toBe(403); // admins set endpoints through PUT /exams/:examId/departments/:deptId
      expect((await h.http('PUT', path, { role: 'candidate', body: { examId: h.examId, url: 'https://x.example/hook' } })).status).toBe(403);
      expect((await h.http('PUT', path, { ...dept('dept-01'), body: { examId: h.examId, url: 'javascript:alert(1)' } })).status).toBe(400);
      expect((await h.http('PUT', path, { ...dept('dept-77'), body: { examId: h.examId, url: 'https://x.example/hook' } })).status).toBe(404);
      const ok = await h.http('PUT', path, { ...dept('dept-01'), body: { examId: h.examId, url: 'https://dept.example.gov/hook' } });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ deptId: 'dept-01', examId: h.examId, webhookUrl: 'https://dept.example.gov/hook' });
      expect((await db.pool.query(`select webhook_url from departments where exam_id = $1`, [h.examId])).rows[0].webhook_url).toBe('https://dept.example.gov/hook');
    });
  });

  it('GET /departments/:deptId/webhook shows a department the address on file, never another department\'s, never the secret', async () => {
    await withHarness(async (h) => {
      await h.http('PUT', DEPT(h, 'dept-01'), { role: 'admin', body: { name: 'Revenue', posts: [] } });
      await h.http('PUT', DEPT(h, 'dept-02'), { role: 'admin', body: { name: 'Agriculture', posts: [] } });
      const path = `${DEPT(h, 'dept-01')}/webhook`;
      expect((await h.http('GET', path)).status).toBe(401);
      expect((await h.http('GET', path, { role: 'candidate' })).status).toBe(403);
      const empty = await h.http('GET', path, dept('dept-01'));
      expect(empty.status).toBe(200);
      expect(empty.body).toMatchObject({ deptId: 'dept-01', examId: h.examId, webhookUrl: null });
      await h.http('PUT', '/api/v1/departments/me/webhook', { ...dept('dept-01'), body: { examId: h.examId, url: 'https://dept.example.gov/hook' } });
      const set = await h.http('GET', path, dept('dept-01'));
      expect(set.body.webhookUrl).toBe('https://dept.example.gov/hook');
      expect(JSON.stringify(set.body)).not.toMatch(/secret/i);
      expect((await h.http('GET', path, dept('dept-02'))).status).toBe(404); // another department's page does not exist for it
      expect((await h.http('GET', path, { role: 'admin' })).body.webhookUrl).toBe('https://dept.example.gov/hook');
    });
  });

  it('the invariants endpoint needs the service token and reports DEPT-1..DEPT-4', async () => {
    await withHarness(async (h) => {
      await published(h);
      const path = `/internal/exams/${h.examId}/invariants`;
      expect((await h.http('GET', path)).status).toBe(401);
      expect((await h.http('GET', path, { role: 'admin' })).status).toBe(403); // internal routes take the service token only
      const ok = await h.http('GET', path, { headers: { 'x-service-token': 'dev-only-service-token' } });
      expect(ok.status).toBe(200);
      expect(ok.body.service).toBe('departments');
      expect(ok.body.checks.map((c: { id: string; ok: boolean }) => [c.id, c.ok])).toEqual([['DEPT-1', true], ['DEPT-2', true], ['DEPT-3', true], ['DEPT-4', true]]);
    });
  });
});
