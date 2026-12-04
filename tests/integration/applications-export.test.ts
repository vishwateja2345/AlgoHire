import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { applyAndSubmit, createOpenExam, deliver, paymentCaptured, q, startHarness, validProfile } from './applications-testkit';
import type { Harness } from './applications-testkit';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const admin = () => h.token('admin');
const exportUrl = (examId: string, qs = '') => `/api/v1/exams/${examId}/applications/export${qs}`;

/** Walks the export from the start with the given page size; returns every page. */
async function walk(examId: string, limit: number, token = admin()): Promise<Array<{ items: any[]; nextCursor: string | null }>> {
  const pages: Array<{ items: any[]; nextCursor: string | null }> = [];
  let cursor = '';
  for (let guard = 0; guard < 5000; guard++) {
    const res = await h.http('GET', exportUrl(examId, `?cursor=${cursor}&limit=${limit}`), { token });
    expect(res.status).toBe(200);
    pages.push(res.body);
    if (!res.body.nextCursor) return pages;
    cursor = res.body.nextCursor;
  }
  throw new Error('export did not terminate');
}

describe('GET /api/v1/exams/:examId/applications/export (demo/test only)', () => {
  let examId: string;
  let expectedRolls: string[];

  beforeAll(async () => {
    examId = await createOpenExam(h);
    expect((await h.http('POST', `/api/v1/exams/${examId}/applications/seed`, { token: admin(), body: { count: 1234, seed: 'export' } })).status).toBe(200);
    // real applications next to the seeded ones, in every state, plus a draft that has no roll number
    const people = Array.from({ length: 5 }, () => randomUUID());
    for (const [i, id] of people.entries()) await applyAndSubmit(h, examId, id, i + 1);
    await deliver(h, paymentCaptured(examId, people[0]!));
    await h.http('POST', `/api/v1/exams/${examId}/applications/me/withdraw`, { token: h.token('candidate', people[1]!), body: {} });
    await h.http('POST', `/api/v1/exams/${examId}/applications/${(await q(h, `select candidate_id from applications where roll_seq = 10 and exam_id = $1`, [examId]))[0].candidate_id}/withdraw`, { token: h.token('controller'), body: { reason: 'disqualified' } });
    await h.http('PUT', `/api/v1/exams/${examId}/applications/me`, { token: h.token('candidate', randomUUID()), body: validProfile(99) }); // draft
    expectedRolls = (await q(h, `select roll_no from applications where exam_id = $1 and roll_no is not null order by roll_seq`, [examId])).map((r) => r.roll_no);
    expect(expectedRolls).toHaveLength(1239);
  });

  it('returns the documented item shape for an admin, first page from an empty cursor', async () => {
    const res = await h.http('GET', exportUrl(examId, '?cursor=&limit=1000'), { token: admin() });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['items', 'nextCursor']);
    expect(res.body.items).toHaveLength(1000);
    expect(res.body.nextCursor).toBe(res.body.items[999].rollNo);
    expect(Object.keys(res.body.items[0]).sort()).toEqual(['candidateId', 'category', 'districtPrefs', 'dob', 'feeStatus', 'name', 'needs', 'postPrefs', 'rollNo', 'status', 'submittedAt']);
    const first = res.body.items[0];
    const [row] = await q(h, `select candidate_id, profile, submitted_at from applications where exam_id = $1 and roll_no = $2`, [examId, first.rollNo]);
    expect(first).toEqual({
      candidateId: row.candidate_id,
      rollNo: 'SG26000001',
      name: row.profile.name,
      dob: row.profile.dob,
      category: row.profile.category,
      needs: row.profile.needs,
      districtPrefs: row.profile.districtPrefs,
      postPrefs: row.profile.postPrefs,
      submittedAt: row.submitted_at.toISOString(),
      status: 'COMPLETE',
      feeStatus: 'SEEDED',
    });
    // no contact details or photo leak through the export
    expect(JSON.stringify(res.body)).not.toMatch(/example\.test|\+91|photo/);
  });

  it.each([1, 7, 100, 500, 1000, 1239, 5000])('paginating with limit %i returns every row exactly once, in roll order, ending with a null cursor', async (limit) => {
    const pages = await walk(examId, limit);
    const rolls = pages.flatMap((p) => p.items.map((i) => i.rollNo));
    expect(rolls).toEqual(expectedRolls);
    expect(new Set(rolls).size).toBe(1239);
    expect(pages.every((p, i) => (i < pages.length - 1 ? p.nextCursor !== null && p.items.length === limit : p.nextCursor === null))).toBe(true);
    expect(pages).toHaveLength(Math.ceil(1239 / limit));
  });

  it('reports every state: seeded COMPLETE, paid, submitted and withdrawn (draft has no roll number and is not exported)', async () => {
    const all = (await walk(examId, 5000)).flatMap((p) => p.items);
    const count = (status: string, fee: string) => all.filter((i) => i.status === status && i.feeStatus === fee).length;
    expect(count('COMPLETE', 'SEEDED')).toBe(1233); // one seeded applicant was withdrawn
    expect(count('WITHDRAWN', 'SEEDED')).toBe(1);
    expect(count('COMPLETE', 'PAID')).toBe(1);
    expect(count('SUBMITTED', 'PENDING')).toBe(3);
    expect(count('WITHDRAWN', 'PENDING')).toBe(1);
    expect(all.some((i) => i.rollNo === null)).toBe(false);
  });

  it('rows written while a client is paging are neither skipped nor repeated', async () => {
    const seen: string[] = [];
    let cursor = '';
    let page = 0;
    for (;;) {
      const res = await h.http('GET', exportUrl(examId, `?cursor=${cursor}&limit=100`), { token: admin() });
      seen.push(...res.body.items.map((i: { rollNo: string }) => i.rollNo));
      if (page === 2) {
        // new applications and a status change on an already-exported row, in the middle of the walk
        await applyAndSubmit(h, examId, randomUUID(), 50);
        await applyAndSubmit(h, examId, randomUUID(), 51);
        await h.http('POST', `/api/v1/exams/${examId}/applications/${res.body.items[0].candidateId}/withdraw`, { token: h.token('controller'), body: { reason: 'late change' } });
      }
      page++;
      if (!res.body.nextCursor) break;
      cursor = res.body.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length); // nothing twice
    expect(seen.slice(0, 1239)).toEqual(expectedRolls); // everything that existed when the walk began, in order
    expect(seen.slice(1239)).toEqual(['SG26001240', 'SG26001241']); // and what arrived meanwhile, once
  });

  it('answers an out-of-range cursor with an empty last page, and refuses a malformed cursor or limit', async () => {
    const past = await h.http('GET', exportUrl(examId, '?cursor=SG26900000&limit=10'), { token: admin() });
    expect(past.body).toEqual({ items: [], nextCursor: null });
    const bad = await h.http('GET', exportUrl(examId, '?cursor=not-a-roll&limit=10'), { token: admin() });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_CURSOR');
    for (const limit of ['0', '5001', '-3', 'abc']) expect((await h.http('GET', exportUrl(examId, `?limit=${limit}`), { token: admin() })).status, limit).toBe(400);
    expect((await h.http('GET', exportUrl(examId), { token: admin() })).body.items).toHaveLength(1000); // default limit
    expect((await h.http('GET', exportUrl('no-such-exam'), { token: admin() })).status).toBe(404);
  });

  it('is admin only: everybody else is 403, anonymous is 401', async () => {
    for (const role of ['candidate', 'controller', 'helpdesk', 'results_officer', 'finance', 'department'] as const) {
      const res = await h.http('GET', exportUrl(examId, '?limit=5'), { token: h.token(role, randomUUID(), role === 'department' ? { deptId: 'dept-01' } : {}) });
      expect(res.status, role).toBe(403);
    }
    expect((await h.http('GET', exportUrl(examId, '?limit=5'))).status).toBe(401);
    expect((await h.http('GET', exportUrl(examId, '?limit=5'), { headers: { 'x-service-token': h.cfg.serviceToken } })).status).toBe(200); // the kernel's service principal passes every non-candidate check
  });

  it('is disabled (404) when DEMO_MODE is off, even for an admin', async () => {
    const off = await startHarness({ demoMode: false });
    try {
      const id = await createOpenExam(off);
      const res = await off.http('GET', exportUrl(id, '?limit=5'), { token: off.token('admin') });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('DEMO_DISABLED');
      expect((await off.http('GET', exportUrl(id, '?limit=5'), { token: off.token('candidate') })).status).toBe(403);
    } finally {
      await off.close();
    }
  });

  it('keys the pages on the numeric roll sequence, not on the string: order stays right past 999,999', async () => {
    const id = await createOpenExam(h);
    for (const seq of [1_000_001, 999_999, 1_000_000]) {
      const roll = seq < 1_000_000 ? `SG26${String(seq).padStart(6, '0')}` : `SG26${seq}`;
      await h.db.pool.query(
        `insert into applications (exam_id, candidate_id, roll_no, roll_seq, status, fee_status, seeded, profile, submitted_at, completed_at, photo_key, photo_version, photo_sha256)
         values ($1, $2, $3, $4, 'COMPLETE', 'SEEDED', true, '{"name":"Far Away"}', now(), now(), 'seed/avatar-0.png', 1, 'x')`,
        [id, randomUUID(), roll, seq],
      );
    }
    const pages = await walk(id, 2);
    expect(pages.flatMap((p) => p.items.map((i) => i.rollNo))).toEqual(['SG26999999', 'SG261000000', 'SG261000001']);
    expect(pages[0]!.nextCursor).toBe('SG261000000');
  });

  it('is served by an index range scan on (exam_id, roll_seq): no OFFSET, no sort', async () => {
    const plan = await h.db.pool.connect();
    try {
      await plan.query('begin');
      await plan.query('set local enable_seqscan = off'); // the test table is tiny; show the access path the planner has for the query at scale
      await plan.query('set local enable_bitmapscan = off');
      await plan.query('set local enable_sort = off'); // a plan without a Sort node proves the index delivers the rows already in roll order
      const { rows } = await plan.query(
        `explain select candidate_id, roll_no, profile->>'name', submitted_at, status, fee_status from applications where exam_id = $1 and roll_seq > $2 order by roll_seq limit 1001`,
        [examId, 500],
      );
      const text = rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(text).toMatch(/Index Scan using applications_exam_roll_seq_uq/);
      expect(text).not.toMatch(/Sort/);
      await plan.query('rollback');
    } finally {
      plan.release();
    }
  });
});
