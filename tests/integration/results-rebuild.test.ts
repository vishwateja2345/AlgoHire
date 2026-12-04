import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { postId } from '@ph/contracts';
import { resultsInvariants } from '../../services/results/invariants';
import { publishDue } from '../../services/results/publisher';
import { dropMerit, rebuildMerit } from '../../services/results/rebuild';
import { Harness, T_PUBLISH, setSmallPages } from './results-harness';

/**
 * Scenario 18: "the merit list is deleted => rebuilt from the system's own history => matches the published one exactly".
 * The ledger is an in-memory fake that records every event in the order it happened; the rebuild must work from it alone.
 */
let db: TestDb;
let n = 0;
const newExam = () => `x-rebuild-${++n}`;
let restorePages: () => void;

beforeAll(async () => {
  db = await createTestDb('results');
  restorePages = setSmallPages(10, 3);
});
afterAll(async () => {
  restorePages();
  await db.drop();
});

async function snapshot(h: Harness) {
  const merit = (await db.pool.query(`select revision, position, rank, roll_no, candidate_id, normalised_x100, raw_x100, wrong, shift, dob from merit where exam_id = $1 order by revision, position`, [h.examId])).rows;
  const sel = (await db.pool.query(`select revision, position, dept_id, post_id, candidate_id from selections where exam_id = $1 order by revision, position`, [h.examId])).rows;
  return { merit, sel };
}

describe('drop and rebuild (scenario 18)', () => {
  it('a deleted merit list is rebuilt from the ledger alone and equals what was published, revision by revision', async () => {
    const h = await Harness.create(newExam(), db);
    await h.startHttp();
    try {
      const { cs } = await h.seedExam({ candidates: 60 });
      await h.publishFirst();
      await h.publishCorrection(cs);
      const before = await snapshot(h);
      expect(before.merit.filter((m) => m.revision === 1)).toHaveLength(60);
      expect(before.merit.filter((m) => m.revision === 2)).toHaveLength(60);
      const read = async (rev: number) => (await h.http('GET', h.url(`/merit?revision=${rev}&limit=1000`), { role: 'results_officer' })).body;
      const published1 = await read(1);
      const published2 = await read(2);
      expect(published1.valid).toBe(false); // superseded
      expect(published2.valid).toBe(true);

      // the chaos tool: delete the merit and selection rows of the exam
      const dropped = await dropMerit(h.env, h.examId, 'admin-1');
      expect(dropped).toMatchObject({ deletedMerit: 120, revisions: [1, 2] });
      expect(dropped.deletedSelections).toBeGreaterThan(0);
      expect((await snapshot(h)).merit).toHaveLength(0);
      // nothing reads a dropped list as "empty": it is an error that says what to do
      const gone = await h.http('GET', h.url('/merit'), { role: 'results_officer' });
      expect(gone.status).toBe(503);
      expect(gone.body.error.code).toBe('MERIT_ROWS_MISSING');
      const inv = await resultsInvariants(h.env, h.examId);
      expect(inv.checks.find((c) => c.id === 'RES-2')!.ok).toBe(false);

      // the service's own input tables are damaged: the rebuild must not depend on them, only on history
      const saved = (await db.pool.query(`select candidate_id, dob, post_prefs, submitted_at from candidates where exam_id = $1`, [h.examId])).rows;
      await db.pool.query(`delete from marks_in where exam_id = $1`, [h.examId]);
      await db.pool.query(`delete from posts where exam_id = $1`, [h.examId]);
      await db.pool.query(`update candidates set dob = '1900-01-01', post_prefs = '{}', submitted_at = 'garbage' where exam_id = $1`, [h.examId]);

      const report = await rebuildMerit(h.env, h.examId);
      expect(report.allMatch).toBe(true);
      expect(report.revisions).toHaveLength(2);
      for (const r of report.revisions) {
        expect(r).toMatchObject({ match: true, restored: true, rows: 60 });
        expect(r.rebuiltDigest).toBe(r.expectedDigest);
        expect(r.ledgerDigest).toBe(r.expectedDigest);
      }
      expect(report.replayedEvents).toBeGreaterThan(4);

      // exactly what was published: rows, selections and the API's answers
      expect(await snapshot(h)).toEqual(before);
      expect(await read(1)).toEqual(published1);
      expect(await read(2)).toEqual(published2);
      // (RES-4 compares selections with the local preference table, which this test damaged: it must notice)
      expect((await resultsInvariants(h.env, h.examId)).checks.find((c) => c.id === 'RES-4')!.ok).toBe(false);
      for (const s of saved) await db.pool.query(`update candidates set dob = $3, post_prefs = $4, submitted_at = $5 where exam_id = $1 and candidate_id = $2`, [h.examId, s.candidate_id, s.dob, s.post_prefs, s.submitted_at]);
      for (const c of (await resultsInvariants(h.env, h.examId)).checks) expect(c.ok, `${c.id} ${JSON.stringify(c.detail)}`).toBe(true);

      // idempotent: nothing is damaged any more, so nothing is rewritten
      const again = await rebuildMerit(h.env, h.examId);
      expect(again.allMatch).toBe(true);
      expect(again.revisions.every((r) => r.match && !r.restored)).toBe(true);
    } finally {
      await h.stopHttp();
    }
  });

  it('publication refuses to announce from a dropped merit list; after the rebuild the same tick publishes', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 40 });
    await h.publishFirst();
    // revision 2 is staged and acknowledged but not yet recorded as published
    const cs2 = (await import('./results-harness')).corrected(cs);
    await h.deliverNormRun('run-2', cs2, { specVersion: 2 });
    h.scoringSays('run-2', cs2.length, { specVersion: 2 });
    const asked = await h.ask({ publishAt: h.nowIso(), reason: 'Shift 2 normalisation parameters were wrong' });
    expect(asked.kind).toBe('created');
    await h.runJobs();
    await h.lookupAcknowledges(2);

    await dropMerit(h.env, h.examId, 'admin-1');
    const blocked = await publishDue(h.env, { examId: h.examId });
    expect(blocked.published).toEqual([]);
    await h.relay();
    expect(h.eventsOf('selection.revised', (p) => p.revision === 2)).toHaveLength(0); // no department is told anything from missing rows
    expect(h.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_ROWS_DAMAGED')).toHaveLength(1);
    expect((await db.pool.query(`select status from revisions where exam_id = $1 and revision = 2`, [h.examId])).rows[0].status).toBe('STAGED');
    // and the database refuses even if the application tried: the merit rows must exist to publish
    await expect(db.pool.query(`update revisions set status = 'PUBLISHED', published_at = now() where exam_id = $1 and revision = 2`, [h.examId])).rejects.toThrow(/merit rows exist/);

    const report = await rebuildMerit(h.env, h.examId);
    expect(report.allMatch).toBe(true);
    expect((await publishDue(h.env, { examId: h.examId })).published).toHaveLength(1);
    await h.relay();
    expect(h.eventsOf('selection.revised', (p) => p.revision === 2)).toHaveLength(3);
  });

  it('a revision that does not reproduce its sealed digest is reported and NEVER written back', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 40 });
    await h.publishFirst();
    await h.publishCorrection(cs);
    await dropMerit(h.env, h.examId, 'admin-1');

    // history that disagrees with what was sealed: one mark of the corrected run differs
    const marksEvent = h.ledger.find((e) => e.type === 'marks.published' && e.payload.normRunId === 'run-2')!;
    const original = marksEvent.payload.items[3].normalisedX100;
    marksEvent.payload.items[3].normalisedX100 = original + 100;
    const bad = await rebuildMerit(h.env, h.examId);
    expect(bad.allMatch).toBe(false);
    const [r1, r2] = bad.revisions;
    expect(r1).toMatchObject({ revision: 1, match: true, restored: true });
    expect(r2).toMatchObject({ revision: 2, match: false, restored: false });
    expect(r2!.rebuiltDigest).not.toBe(r2!.expectedDigest);
    expect(r2!.note).toMatch(/differs from the sealed digest/);
    expect(await h.count('merit', 'and revision = 2')).toBe(0); // the wrong list was not written
    expect(await h.count('merit', 'and revision = 1')).toBe(40);

    // history repaired: the next rebuild restores revision 2 exactly
    marksEvent.payload.items[3].normalisedX100 = original;
    const good = await rebuildMerit(h.env, h.examId);
    expect(good.allMatch).toBe(true);
    expect(good.revisions.map((r) => [r.revision, r.restored])).toEqual([[1, false], [2, true]]);
  });

  it('an incomplete history (a candidate whose application event is missing) is reported, not papered over', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 30 });
    await h.publishFirst();
    await dropMerit(h.env, h.examId, 'admin-1');
    const apps = h.ledger.find((e) => e.type === 'application.completed')!;
    apps.payload.items = apps.payload.items.filter((i: { candidateId: string }) => i.candidateId !== 'cand-00005');
    const report = await rebuildMerit(h.env, h.examId);
    expect(report.allMatch).toBe(false);
    expect(report.revisions[0]!.note).toMatch(/no application.completed for 1 marked candidate/);
    expect(await h.count('merit')).toBe(0);
  });

  it('inputs are taken as of each revision: posts changed between two revisions do not change how the first one rebuilds', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 40 });
    await h.publishFirst();
    await h.deliverPosts({ [postId(1, 1)]: 6, [postId(3, 2)]: 0 }); // vacancies change AFTER revision 1 was staged
    await h.deliverNormRun('run-2', cs, { specVersion: 2 });
    h.scoringSays('run-2', cs.length, { specVersion: 2 });
    expect((await h.ask({ publishAt: h.nowIso(), reason: 'Vacancies changed' })).kind).toBe('created');
    await h.runJobs();
    await h.lookupAcknowledges(2);
    await publishDue(h.env, { examId: h.examId });
    const before = await snapshot(h);
    await dropMerit(h.env, h.examId, 'admin-1');
    const report = await rebuildMerit(h.env, h.examId);
    expect(report.allMatch).toBe(true);
    expect(await snapshot(h)).toEqual(before);
  });

  it('an unreachable ledger fails the rebuild and changes nothing', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    await h.publishFirst();
    await dropMerit(h.env, h.examId, 'admin-1');
    h.ledgerError = new Error('ledger is down');
    await expect(rebuildMerit(h.env, h.examId)).rejects.toThrow(/ledger is down/);
    expect(await h.count('merit')).toBe(0);
    h.ledgerError = null;
    expect((await rebuildMerit(h.env, h.examId)).allMatch).toBe(true);
  });

  it('two rebuilds at once: one runs, the other is told so (no interleaved writes)', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    await h.publishFirst();
    await dropMerit(h.env, h.examId, 'admin-1');
    const settled = await Promise.allSettled([rebuildMerit(h.env, h.examId), rebuildMerit(h.env, h.examId)]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect((settled.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'REBUILD_IN_PROGRESS' });
    expect(await h.count('merit')).toBe(20);
  });

  it('refuses to drop while a revision is still being staged, and an exam without revisions rebuilds to nothing', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await h.ask({ publishAt: T_PUBLISH })).kind).toBe('created'); // STAGING, job not run yet
    await expect(dropMerit(h.env, h.examId, 'admin-1')).rejects.toMatchObject({ code: 'STAGING_IN_PROGRESS', status: 409 });
    const empty = await Harness.create(newExam(), db);
    expect(await rebuildMerit(empty.env, empty.examId)).toMatchObject({ revisions: [], allMatch: true });
  });
});
