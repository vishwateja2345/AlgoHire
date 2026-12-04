import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { digestOf, createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { postId } from '@ph/contracts';
import { publishDue } from '../../services/results/publisher';
import { requestRevision } from '../../services/results/revisions';
import { TUNING } from '../../services/results/env';
import { runStageJob } from '../../services/results/stage';
import { Harness, T_PUBLISH, killedAtConnect, referenceMerit, referenceSelection, setSmallPages } from './results-harness';
import type { SeedCandidate } from './results-harness';

let db: TestDb;
let n = 0;
const newExam = () => `x-pipe-${++n}`;
let restorePages: () => void;

beforeAll(async () => {
  db = await createTestDb('results');
  restorePages = setSmallPages(10, 2);
});
afterAll(async () => {
  restorePages();
  await db.drop();
});

const VAC = { [postId(1, 1)]: 3, [postId(1, 2)]: 2, [postId(2, 1)]: 2, [postId(2, 2)]: 1, [postId(3, 1)]: 2, [postId(3, 2)]: 1 };

/** The digest the oracle expects, from plain reference code: rollNo, rank, position, normalised, wrong, post. */
function oracleDigest(cs: SeedCandidate[]): { digest: string; ref: ReturnType<typeof referenceMerit>; sel: Map<string, string> } {
  const ref = referenceMerit(cs);
  const byRoll = new Map(cs.map((c) => [c.rollNo, c]));
  const sel = referenceSelection(ref.map((r) => byRoll.get(r.rollNo)!), VAC);
  const tuples = ref.map((r) => [r.rollNo, r.rank, r.position, byRoll.get(r.rollNo)!.normalised, byRoll.get(r.rollNo)!.wrong, sel.get(r.rollNo) ?? null]);
  return { digest: digestOf(tuples), ref, sel };
}

async function stageFirst(h: Harness, publishAt = T_PUBLISH) {
  const out = await requestRevision(h.env, { examId: h.examId, normRunId: null, publishAt, reason: null, actor: 'officer-1', idempotencyKey: null });
  if (out.kind !== 'created') throw new Error(`blocked: ${out.preflight.blockers.join('; ')}`);
  await h.runJobs();
  return out.revision;
}

describe('staging a revision', () => {
  it('computes merit and selections that equal an independent reference, seals the digest and announces every row exactly once', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 43 });
    const rev = await stageFirst(h);
    expect(rev.revision).toBe(1);
    expect(rev.kind).toBe('INITIAL');

    const { digest, ref, sel } = oracleDigest(cs);
    const row = (await db.pool.query(`select * from revisions where exam_id = $1`, [h.examId])).rows[0];
    expect(row.status).toBe('STAGED');
    expect(row.count).toBe(43);
    expect(row.digest).toBe(digest);
    expect(row.pages_total).toBe(5);
    expect(row.pages_emitted).toBe(5);
    expect(row.tie_groups).toBeGreaterThan(0); // the generator makes ties on purpose
    expect(row.lookup_ready).toBe(false);

    const merit = (await db.pool.query(`select roll_no, rank, position from merit where exam_id = $1 order by position`, [h.examId])).rows;
    expect(merit.map((m) => ({ rollNo: m.roll_no, rank: m.rank, position: m.position }))).toEqual(ref);
    const selected = (await db.pool.query(`select m.roll_no, s.post_id from selections s join merit m using (exam_id, revision, candidate_id) where s.exam_id = $1`, [h.examId])).rows;
    expect(new Map(selected.map((s) => [s.roll_no, s.post_id]))).toEqual(sel);

    // announced exactly once: one revision_staged, pages 1..5 once each, rows cover every candidate exactly once
    expect(h.eventsOf('result.revision_staged')).toHaveLength(1);
    const staged = h.eventsOf('result.revision_staged')[0]!.payload;
    expect(staged).toMatchObject({ revision: 1, previousRevision: null, kind: 'INITIAL', count: 43, digest, changedCount: 0, reason: 'Initial publication', publishAt: T_PUBLISH });
    const pages = h.eventsOf('result.rows').map((e) => e.payload.page);
    expect(pages.sort()).toEqual([1, 2, 3, 4, 5]);
    const rolls = h.eventsOf('result.rows').flatMap((e) => e.payload.items.map((i: { rollNo: string }) => i.rollNo));
    expect(rolls.sort()).toEqual(cs.map((c) => c.rollNo).sort());
    for (const e of h.eventsOf('result.rows')) {
      expect(e.payload.items.length).toBeLessThanOrEqual(TUNING.pageRows);
      for (const i of e.payload.items) {
        expect(i.change).toBeNull(); // first publication: nothing to compare with
        expect(i.sheetId).toBe(`sheet-${i.candidateId}`);
        expect(i.keyVersion).toBe(2);
        expect(i.selection === null || i.selection.postId === sel.get(i.rollNo)).toBe(true);
      }
    }
    // nothing is published, nothing is readable
    expect(h.eventsOf('result.published')).toHaveLength(0);
    expect(h.eventsOf('selection.revised')).toHaveLength(0);
  });

  it('is idempotent: repeated and concurrent staging jobs store and announce nothing twice', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 25 });
    await stageFirst(h);
    const before = await db.pool.query(`select count(*)::int as n from outbox`);
    const settled = await Promise.allSettled([runStageJob(h.env, h.examId, 1), runStageJob(h.env, h.examId, 1), runStageJob(h.env, h.examId, 1), runStageJob(h.env, h.examId, 1)]);
    // a runner that loses the advisory lock is told to retry later; nobody does the work twice
    for (const s of settled) if (s.status === 'rejected') expect(String(s.reason)).toMatch(/another worker/);
    await runStageJob(h.env, h.examId, 1);
    const after = await db.pool.query(`select count(*)::int as n from outbox`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(await h.count('merit')).toBe(25);
    expect(h.eventsOf('result.revision_staged')).toHaveLength(1);
  });

  it('two workers racing for a brand new revision still stage it once', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 30 });
    const out = await requestRevision(h.env, { examId: h.examId, normRunId: null, publishAt: T_PUBLISH, reason: null, actor: 'o', idempotencyKey: null });
    expect(out.kind).toBe('created');
    const settled = await Promise.allSettled([runStageJob(h.env, h.examId, 1), runStageJob(h.env, h.examId, 1), runStageJob(h.env, h.examId, 1)]);
    expect(settled.some((s) => s.status === 'fulfilled')).toBe(true);
    await runStageJob(h.env, h.examId, 1); // whoever lost simply finds it done
    await h.relay();
    expect(await h.count('merit')).toBe(30);
    expect(h.eventsOf('result.revision_staged')).toHaveLength(1);
    expect(h.eventsOf('result.rows').map((e) => e.payload.page).sort()).toEqual([1, 2, 3]);
  });

  // connect #1 = the staging lock, #2 = input snapshot, #3 = store + seal, #4.. = one per two pages announced (5 pages here)
  it.each([
    [2, 'while reading its inputs'],
    [3, 'before the revision was stored'],
    [4, 'after the revision was sealed, before the first page'],
    [5, 'after the first pages were announced'],
    [6, 'after the second batch of pages'],
  ])('a worker killed at connection %i (%s) loses nothing: the redelivered job finishes, every page exactly once', async (killAt) => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 47 }); // 5 pages of 10, 2 pages per transaction
    const out = await requestRevision(h.env, { examId: h.examId, normRunId: null, publishAt: T_PUBLISH, reason: null, actor: 'o', idempotencyKey: null });
    expect(out.kind).toBe('created');
    const flaky = killedAtConnect(db.pool, killAt);
    await expect(runStageJob({ ...h.env, pool: flaky.pool }, h.examId, 1)).rejects.toThrow(/worker killed/);
    const mid = (await db.pool.query(`select status, pages_emitted, pages_total from revisions where exam_id = $1`, [h.examId])).rows[0];
    // whatever was committed before the kill is consistent: either nothing, or a sealed revision with a page counter that matches the events
    if (killAt <= 3) expect(mid.status).toBe('STAGING');
    else expect(mid.status).toBe('STAGED');
    await h.relay();
    expect(h.eventsOf('result.rows')).toHaveLength(mid.pages_emitted);

    await runStageJob(h.env, h.examId, 1); // the broker redelivers the job
    await h.relay();
    expect(h.eventsOf('result.revision_staged')).toHaveLength(1);
    expect(h.eventsOf('result.rows').map((e) => e.payload.page).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(await h.count('merit')).toBe(47);
    await h.lookupAcknowledges(1); // lookup counts every row exactly once
  });
});

describe('publication at the announced minute', () => {
  it('records the publication exactly once, with one selection.revised per department, only once lookup holds the rows', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 40 });
    await stageFirst(h);

    // not yet: lookup has not acknowledged and the minute has not come
    expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]);
    await h.lookupAcknowledges(1);
    expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]); // acknowledged but too early
    h.setNow(new Date(Date.parse(T_PUBLISH) - 1).toISOString());
    expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]); // one millisecond early
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [h.examId])).rows[0].status).toBe('STAGED');

    h.setNow(T_PUBLISH);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => publishDue(h.env, { examId: h.examId })));
    expect(results.flatMap((r) => r.published)).toHaveLength(1); // five concurrent ticks, one publication
    await h.relay();
    expect((await db.pool.query(`select status, published_at from revisions where exam_id = $1`, [h.examId])).rows[0]).toMatchObject({ status: 'PUBLISHED' });
    expect(h.eventsOf('result.published')).toHaveLength(1);
    expect(h.eventsOf('result.published')[0]!.payload).toMatchObject({ revision: 1, kind: 'INITIAL', publishAt: T_PUBLISH, publishedAt: T_PUBLISH, count: 40, changedCount: 0, reason: 'Initial publication' });

    // one selection.revised per department that owns a post (3 departments), INITIAL, everybody selected is "added"
    const notices = h.eventsOf('selection.revised');
    expect(notices.map((e) => e.payload.deptId).sort()).toEqual(['dept-01', 'dept-02', 'dept-03']);
    const { sel } = oracleDigest(cs);
    const byRoll = new Map(cs.map((c) => [c.rollNo, c]));
    for (const e of notices) {
      expect(e.payload).toMatchObject({ revision: 1, kind: 'INITIAL', reason: 'Initial publication', publishedAt: T_PUBLISH });
      for (const p of e.payload.posts) {
        const expected = [...sel.entries()].filter(([, post]) => post === p.postId).map(([roll]) => roll).sort();
        expect(p.selected.map((s: { rollNo: string }) => s.rollNo).sort()).toEqual(expected);
        expect(p.added.slice().sort()).toEqual(expected);
        expect(p.removed).toEqual([]);
        expect(p.selected.every((s: { name: string; rollNo: string }) => s.name === byRoll.get(s.rollNo)!.name)).toBe(true);
      }
    }

    // later ticks and a redelivered tick change nothing
    await publishDue(h.env);
    await publishDue(h.env);
    await h.relay();
    expect(h.eventsOf('result.published')).toHaveLength(1);
    expect(h.eventsOf('selection.revised')).toHaveLength(3);
  });

  it('a minute that passes without the lookup acknowledgement raises ONE critical alert and publishes nothing; the late acknowledgement then publishes', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    await stageFirst(h);
    h.setNow(T_PUBLISH);
    h.advance(60_000);
    for (let i = 0; i < 4; i++) expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]);
    await h.relay();
    const alerts = h.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_PUBLISH_OVERDUE');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.payload.severity).toBe('critical');
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [h.examId])).rows[0].status).toBe('STAGED');

    h.advance(6 * 60_000); // still stuck 6 minutes later: a reminder, not a flood
    await publishDue(h.env, { examId: h.examId });
    await publishDue(h.env, { examId: h.examId });
    await h.relay();
    expect(h.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_PUBLISH_OVERDUE')).toHaveLength(2);

    await h.lookupAcknowledges(1);
    expect((await publishDue(h.env, { examId: h.examId })).published).toHaveLength(1);
    const r = (await db.pool.query(`select published_at, publish_at from revisions where exam_id = $1`, [h.examId])).rows[0];
    expect(r.published_at.getTime()).toBeGreaterThan(r.publish_at.getTime()); // recorded late, never early
  });

  it('refuses to announce a revision whose rows are damaged: the digest is re-verified before departments are told anything', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    await stageFirst(h);
    await h.lookupAcknowledges(1);
    // an administrator with superuser rights tampers with a sealed row behind the application's back
    await db.pool.query(`alter table merit disable trigger merit_immutable`);
    await db.pool.query(`update merit set normalised_x100 = normalised_x100 + 1 where exam_id = $1 and position = 3`, [h.examId]);
    await db.pool.query(`alter table merit enable trigger merit_immutable`);
    h.setNow(T_PUBLISH);
    const r = await publishDue(h.env, { examId: h.examId });
    expect(r.published).toEqual([]);
    expect(r.waiting[0]!.reason).toMatch(/no longer match the sealed digest/);
    await h.relay();
    expect(h.eventsOf('selection.revised')).toHaveLength(0);
    expect(h.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_ROWS_DAMAGED')).toHaveLength(1);
  });
});
