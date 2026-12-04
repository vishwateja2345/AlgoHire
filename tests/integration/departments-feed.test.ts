import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { departmentsInvariants } from '../../services/departments/invariants';
import { DeptHarness } from './departments-harness';

/** The per-department feed: seq 1..n without gaps, one entry per revision, immutable, each with a delivery row. */
let db: TestDb;
let n = 0;
const newExam = () => `x-feed-${++n}`;

beforeAll(async () => {
  db = await createTestDb('departments');
});
afterAll(async () => {
  await db.drop();
});

const DEPTS = ['dept-01', 'dept-02', 'dept-03'];

async function expectHealthyFeed(h: DeptHarness) {
  const inv = await departmentsInvariants(db.pool, h.examId);
  for (const c of inv.checks) expect(c.ok, `${c.id} ${JSON.stringify(c.detail)}`).toBe(true);
}

describe('appending notifications', () => {
  it('assigns seq 1,2,3 per department, one entry and one delivery per revision, with the body a department receives', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { name: 'Revenue', webhook: false });
    for (const rev of [1, 2, 3]) expect(await h.deliverNotice('dept-01', rev)).toBe('appended');
    expect(await h.deliverNotice('dept-02', 1)).toBe('appended'); // an unknown department: still delivered to its feed, named by its id
    expect((await h.feedOf('dept-01')).map((f) => [f.seq, f.revision, f.kind])).toEqual([[1, 1, 'SELECTION_LIST'], [2, 2, 'SELECTION_REVISION'], [3, 3, 'SELECTION_REVISION']]);
    expect((await h.feedOf('dept-02')).map((f) => f.seq)).toEqual([1]); // each department has its own counter
    expect(await h.count('deliveries')).toBe(4);

    const row = (await db.pool.query(`select body, event_id from feed where exam_id = $1 and dept_id = 'dept-01' and seq = 2`, [h.examId])).rows[0];
    expect(Object.keys(row.body).sort()).toEqual(['department', 'digest', 'eventId', 'exam', 'kind', 'posts', 'publishedAt', 'reason', 'revision', 'seq'].sort());
    expect(row.body).toMatchObject({ eventId: row.event_id, seq: 2, kind: 'SELECTION_REVISION', exam: h.examId, revision: 2, reason: 'Correction 2', department: { id: 'dept-01', name: 'Revenue' } });
    expect(Object.keys(row.body.posts[0]).sort()).toEqual(['added', 'postId', 'removed', 'selected', 'title', 'vacancies']);
    expect(Object.keys(row.body.posts[0].selected[0]).sort()).toEqual(['name', 'normalisedX100', 'rank', 'rollNo']); // no candidate id leaves the platform
    const unknown = (await db.pool.query(`select body from feed where exam_id = $1 and dept_id = 'dept-02'`, [h.examId])).rows[0];
    expect(unknown.body.department).toEqual({ id: 'dept-02', name: 'dept-02' });
    await expectHealthyFeed(h);
  });

  it('a repeated message, a repeated revision under another message id, and a late older revision are all no-ops', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { webhook: false });
    expect(await h.deliverNotice('dept-01', 1, { id: 'm-1' })).toBe('appended');
    expect(await h.deliverNotice('dept-01', 1, { id: 'm-1' })).toBe('inbox-duplicate'); // broker redelivery
    expect(await h.deliverNotice('dept-01', 1, { id: 'm-other' })).toBe('duplicate'); // a second event for the same revision
    expect(await h.deliverNotice('dept-01', 3)).toBe('appended');
    expect(await h.deliverNotice('dept-01', 2)).toBe('stale'); // revision 2 arrived after revision 3: obsolete, the newer notice carries the full list
    expect((await h.feedOf('dept-01')).map((f) => [f.seq, f.revision])).toEqual([[1, 1], [2, 3]]);
    expect(await h.count('deliveries')).toBe(2);
    await expectHealthyFeed(h);
  });

  it('a notification whose digest does not match its own lists is still delivered (a department must never miss a revision) but raises a critical alert', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { webhook: false });
    const { applySelectionRevised } = await import('../../services/departments/handlers');
    const payload = { ...h.notice('dept-01', 1), digest: 'f'.repeat(64) };
    await db.pool.query('begin');
    await applySelectionRevised(db.pool, h.clock, { id: 'm-x', type: 'selection.revised', version: 1, examId: h.examId, occurredAt: h.nowIso(), producer: 'results', traceId: 't', payload });
    await db.pool.query('commit');
    expect(await h.count('feed')).toBe(1);
    const alert = (await db.pool.query(`select body->'payload' as p from outbox where body->>'examId' = $1 and body->>'type' = 'ops.alert'`, [h.examId])).rows;
    expect(alert).toHaveLength(1);
    expect(alert[0].p).toMatchObject({ kind: 'DEPT_DIGEST_MISMATCH', severity: 'critical', service: 'departments' });
  });
});

describe('seq contiguity under concurrent consumption', () => {
  it('revisions 1..30 consumed concurrently for one department: no gap, no repeat, increasing revisions, the newest always present', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { webhook: false });
    const outcomes = await Promise.all(Array.from({ length: 30 }, (_, i) => h.deliverNotice('dept-01', i + 1)));
    expect(outcomes.every((o) => o === 'appended' || o === 'stale')).toBe(true);
    const feed = await h.feedOf('dept-01');
    expect(feed.map((f) => f.seq)).toEqual(feed.map((_, i) => i + 1));
    expect(feed.map((f) => f.revision)).toEqual([...feed.map((f) => f.revision)].sort((a, b) => a - b));
    expect(feed[feed.length - 1]!.revision).toBe(30);
    expect(feed.length).toBe(outcomes.filter((o) => o === 'appended').length);
    expect(await h.count('deliveries')).toBe(feed.length);
    await expectHealthyFeed(h);
  });

  it('property: any interleaving and any redelivery of any set of revisions for several departments ends in a contiguous, ordered, fully delivered-ready feed', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ dept: fc.constantFrom(...DEPTS), revision: fc.integer({ min: 1, max: 8 }), dup: fc.boolean() }), { minLength: 1, maxLength: 30 }),
        async (ops) => {
          const examId = `x-feedprop-${++n}`;
          const h = await DeptHarness.create(examId, db);
          for (const d of DEPTS) await h.addDepartment(d, { webhook: false });
          // message ids are unique per message (as event ids are in production); a "dup" is the SAME id delivered twice
          const msgs = ops.flatMap((o, i) => (o.dup ? [{ ...o, id: `${examId}-m-${i}` }, { ...o, id: `${examId}-m-${i}` }] : [{ ...o, id: `${examId}-m-${i}` }]));
          await Promise.all(msgs.map((m) => h.deliverNotice(m.dept, m.revision, { id: m.id })));
          for (const d of DEPTS) {
            const feed = await h.feedOf(d);
            const asked = new Set(ops.filter((o) => o.dept === d).map((o) => o.revision));
            expect(feed.map((f) => f.seq)).toEqual(feed.map((_, i) => i + 1));
            expect(feed.map((f) => f.revision)).toEqual([...new Set(feed.map((f) => f.revision))].sort((a, b) => a - b));
            expect(feed.every((f) => asked.has(f.revision))).toBe(true);
            if (asked.size) expect(feed[feed.length - 1]!.revision, 'the newest revision asked for is never lost').toBe(Math.max(...asked));
          }
          await expectHealthyFeed(h);
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe('the database refuses what the application must never do', () => {
  const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
  const fails = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as { code?: string; message: string };
    }
    throw new Error('expected the statement to be refused');
  };

  it('feed: a gap in seq, an update, a delete and a missing delivery row are all refused', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { webhook: false });
    await h.deliverNotice('dept-01', 1);
    const insertFeed = (seq: number, revision: number, ev: string) =>
      q(`insert into feed (exam_id, dept_id, seq, event_id, kind, revision, reason, body, created_at) values ($1, 'dept-01', $2, $3, 'SELECTION_REVISION', $4, 'r', '{}', now())`, [h.examId, seq, ev, revision]);
    expect((await fails(insertFeed(3, 3, 'e3'))).message).toMatch(/gap-free: next seq is 2, got 3/);
    expect((await fails(insertFeed(1, 9, 'e9'))).message).toMatch(/gap-free|duplicate key/); // a repeated seq
    expect((await fails(q(`update feed set reason = 'rewritten' where exam_id = $1`, [h.examId]))).message).toMatch(/immutable/);
    expect((await fails(q(`delete from feed where exam_id = $1`, [h.examId]))).message).toMatch(/immutable/);
    // a feed entry without a delivery row cannot be committed
    await q('begin').catch(() => undefined);
    const c = await db.pool.connect();
    try {
      await c.query('begin');
      await c.query(`insert into feed (exam_id, dept_id, seq, event_id, kind, revision, reason, body, created_at) values ($1, 'dept-01', 2, 'e2', 'SELECTION_REVISION', 2, 'r', '{}', now())`, [h.examId]);
      await expect(c.query('commit')).rejects.toThrow(/has no delivery row/);
    } finally {
      await c.query('rollback').catch(() => undefined);
      c.release();
    }
    // the same revision twice is a unique violation
    expect((await fails(insertFeed(2, 1, 'e-dup'))).code).toBe('23505');
  });

  it('deliveries: DELIVERED is final (never delivered twice), needs an attempt and a time, attempts never decrease, nothing is deleted', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { webhook: false });
    await h.deliverNotice('dept-01', 1);
    const where = `exam_id = '${h.examId}' and dept_id = 'dept-01' and seq = 1`;
    expect((await fails(q(`update deliveries set state = 'DELIVERED' where ${where}`))).code).toBe('23514'); // DEPT-3: needs attempts >= 1 and delivered_at
    await q(`update deliveries set attempts = 2 where ${where}`);
    expect((await fails(q(`update deliveries set attempts = 1 where ${where}`))).message).toMatch(/cannot decrease/);
    await q(`update deliveries set state = 'DELIVERED', delivered_at = now() where ${where}`);
    expect((await fails(q(`update deliveries set state = 'PENDING' where ${where}`))).message).toMatch(/DELIVERED and final/);
    expect((await fails(q(`update deliveries set attempts = 5 where ${where}`))).message).toMatch(/DELIVERED and final/);
    expect((await fails(q(`delete from deliveries where ${where}`))).message).toMatch(/never deleted/);
  });

  it('the invariants endpoint notices damage done behind the application (gap, orphan, impossible delivery)', async () => {
    const h = await DeptHarness.create(newExam(), db);
    await h.addDepartment('dept-01', { webhook: false });
    for (const rev of [1, 2, 3]) await h.deliverNotice('dept-01', rev);
    await expectHealthyFeed(h);
    await q(`alter table feed disable trigger feed_append_only`);
    await q(`alter table deliveries disable trigger deliveries_guard`);
    await q(`alter table deliveries drop constraint deliveries_feed_fk`);
    await q(`alter table feed disable trigger feed_has_delivery`);
    try {
      await q(`delete from deliveries where exam_id = $1 and seq = 2`, [h.examId]);
      await q(`delete from feed where exam_id = $1 and seq = 2`, [h.examId]); // a gap: 1, 3
      const gap = await departmentsInvariants(db.pool, h.examId);
      expect(gap.checks.find((c) => c.id === 'DEPT-1')!.ok).toBe(false);
      await q(`update feed_seq set next = 4 where exam_id = $1`, [h.examId]);
      await q(`insert into deliveries (exam_id, dept_id, seq, state, attempts, first_due_at, next_attempt_at) values ($1, 'dept-01', 9, 'PENDING', 0, now(), now())`, [h.examId]);
      await q(`delete from deliveries where exam_id = $1 and seq = 3`, [h.examId]);
      const orphan = await departmentsInvariants(db.pool, h.examId);
      expect(orphan.checks.find((c) => c.id === 'DEPT-2')!.ok).toBe(false); // feed seq 3 lost its delivery row
    } finally {
      await q(`delete from deliveries where exam_id = $1`, [h.examId]);
      await q(`delete from feed where exam_id = $1`, [h.examId]);
      await q(`alter table feed enable trigger feed_append_only`);
      await q(`alter table deliveries enable trigger deliveries_guard`);
      await q(`alter table feed enable trigger feed_has_delivery`);
      await q(`alter table deliveries add constraint deliveries_feed_fk foreign key (exam_id, dept_id, seq) references feed(exam_id, dept_id, seq)`);
    }
  });
});
