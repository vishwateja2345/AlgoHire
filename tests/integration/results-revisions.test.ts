import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { postId } from '@ph/contracts';
import { resultsInvariants } from '../../services/results/invariants';
import { publishDue } from '../../services/results/publisher';
import { requestRevision, withdrawRevision } from '../../services/results/revisions';
import { runStageJob } from '../../services/results/stage';
import { Harness, T_PUBLISH, referenceMerit, referenceSelection, setSmallPages } from './results-harness';
import type { SeedCandidate } from './results-harness';

let db: TestDb;
let n = 0;
const newExam = () => `x-rev-${++n}`;
let restorePages: () => void;

beforeAll(async () => {
  db = await createTestDb('results');
  restorePages = setSmallPages(10, 3);
});
afterAll(async () => {
  restorePages();
  await db.drop();
});

const VAC = { [postId(1, 1)]: 3, [postId(1, 2)]: 2, [postId(2, 1)]: 2, [postId(2, 2)]: 1, [postId(3, 1)]: 2, [postId(3, 2)]: 1 };
const ask = (h: Harness, o: { publishAt?: string; reason?: string | null; normRunId?: string | null; idempotencyKey?: string | null } = {}) =>
  requestRevision(h.env, { examId: h.examId, normRunId: o.normRunId ?? null, publishAt: o.publishAt ?? T_PUBLISH, reason: o.reason ?? null, actor: 'officer-1', idempotencyKey: o.idempotencyKey ?? null });

/** Stages revision 1, lets lookup acknowledge it and records its publication at the announced minute. */
async function publishFirst(h: Harness, publishAt = T_PUBLISH) {
  const out = await ask(h, { publishAt });
  if (out.kind !== 'created') throw new Error(`blocked: ${out.preflight.blockers.join('; ')}`);
  await h.runJobs();
  await h.lookupAcknowledges(out.revision.revision);
  h.setNow(publishAt);
  const r = await publishDue(h.env, { examId: h.examId });
  expect(r.published).toHaveLength(1);
  await h.relay();
}

/** A correction: shift 2's normalisation was wrong, so its candidates lose 4 marks; they also get an explanation. */
const SHIFT2_DROP = 400;
function corrected(cs: SeedCandidate[]): SeedCandidate[] {
  return cs.map((c) => (c.shift === 2 ? { ...c, normalised: c.normalised - SHIFT2_DROP } : c));
}
const explainFor = (c: SeedCandidate) =>
  c.shift === 2
    ? { prev: { keyVersion: 2, specVersion: 1, rawX100: c.raw, normalisedX100: c.normalised + SHIFT2_DROP }, rawDeltaX100: 0, normalisedDeltaX100: -SHIFT2_DROP, reasons: [], normalisation: null }
    : null;

describe('the publication gate blocks staging and stores nothing', () => {
  const mutations: Array<[string, (h: Harness) => Promise<void> | void, string]> = [
    ['no final key', (h) => void (h.scoring = { ...(h.scoring as object), finalKeyVersion: null, finalIsLatest: false }), 'NO_FINAL_KEY'],
    ['a newer key exists', (h) => void (h.scoring = { ...(h.scoring as object), latestKeyVersion: 3, finalIsLatest: false }), 'FINAL_KEY_NOT_LATEST'],
    ['sheets still being scored', (h) => void (h.scoring = { ...(h.scoring as object), pendingScoring: 12 }), 'PENDING_SCORING'],
    ['the run is not final', (h) => void (h.scoring = { ...(h.scoring as { latestNormRun: object }), latestNormRun: { ...(h.scoring as { latestNormRun: object }).latestNormRun, final: false } }), 'NORM_RUN_NOT_FINAL'],
    ['stale input digest', (h) => void (h.scoring = { ...(h.scoring as object), currentInputDigest: 'changed-after-the-run' }), 'NORM_RUN_STALE'],
    ['scanning incomplete', (h) => void (h.scanning = { complete: false, reasons: ['41 sheets in the review queue'] }), 'SCANNING_INCOMPLETE'],
    ['scoring unreachable', (h) => void (h.scoringError = new Error('connect ECONNREFUSED 127.0.0.1:8108')), 'SCORING_UNREACHABLE'],
    ['scanning unreachable', (h) => void (h.scanningError = new Error('timeout')), 'SCANNING_UNREACHABLE'],
    ['a mark is missing', async (h) => void (await db.pool.query(`delete from marks_in where exam_id = $1 and candidate_id = 'cand-00007'`, [h.examId])), 'MARKS_INCOMPLETE'],
    ['a candidate is unknown', async (h) => void (await db.pool.query(`delete from candidates where exam_id = $1 and candidate_id = 'cand-00007'`, [h.examId])), 'CANDIDATES_MISSING'],
  ];
  it.each(mutations)('%s => blocked (%s): no revision, no rows, no job', async (_name, mutate, code) => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    await mutate(h);
    const out = await ask(h);
    expect(out.kind).toBe('blocked');
    if (out.kind === 'blocked') expect(out.preflight.blockerDetails.map((b) => b.code)).toContain(code);
    expect(await h.count('revisions')).toBe(0);
    expect(await h.count('merit')).toBe(0);
    expect(await h.count('revision_posts')).toBe(0);
    const outbox = await db.pool.query(`select count(*)::int as n from outbox where body->>'examId' = $1 and exchange <> 'ph.events'`, [h.examId]);
    expect(outbox.rows[0].n).toBe(0); // no staging job was queued
  });

  it('blockers that appear AFTER the request are caught again when the job runs: the revision is withdrawn, never staged', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    h.scoring = { ...(h.scoring as object), currentInputDigest: 'a sheet was voided after the request' }; // hard blocker
    await h.runJobs();
    const r = (await db.pool.query(`select status, withdraw_reason from revisions where exam_id = $1`, [h.examId])).rows[0];
    expect(r.status).toBe('WITHDRAWN');
    expect(r.withdraw_reason).toMatch(/NORM_RUN_STALE/);
    expect(await h.count('merit')).toBe(0);
    expect(h.eventsOf('result.revision_staged')).toHaveLength(0);
    expect(h.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_STAGING_WITHDRAWN')).toHaveLength(1);
  });

  it('a dependency that is only temporarily down makes the job retry (it throws) instead of withdrawing', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    h.scanningError = new Error('scanning is restarting');
    await expect(runStageJob(h.env, h.examId, 1)).rejects.toThrow(/waits for.*SCANNING_UNREACHABLE/);
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [h.examId])).rows[0].status).toBe('STAGING');
    h.scanningError = null;
    await h.runJobs();
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [h.examId])).rows[0].status).toBe('STAGED');
  });

  it('marks that arrive before norm.completed (reordering) are fine; the gate opens once everything is in', async () => {
    const h = await Harness.create(newExam(), db);
    const cs = h.makeCandidates(25);
    await h.deliverCandidates(cs);
    await h.deliverPosts(VAC);
    await h.finaliseKey(2);
    await h.deliverNormRun('run-1', cs, { marksFirst: true });
    h.scoringSays('run-1', cs.length);
    expect((await ask(h)).kind).toBe('created');
  });
});

describe('requesting a revision', () => {
  it('numbers revisions, refuses a second one while one is in flight, and a repeated Idempotency-Key returns the same revision', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    const [a, b] = await Promise.allSettled([ask(h, { idempotencyKey: 'k-1' }), ask(h, { idempotencyKey: 'k-2' })]);
    const settled = [a, b];
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1); // exactly one wins
    const loser = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: 'REVISION_IN_PROGRESS', status: 409 });
    expect(await h.count('revisions')).toBe(1);

    const winnerKey = a.status === 'fulfilled' ? 'k-1' : 'k-2';
    const again = await ask(h, { idempotencyKey: winnerKey });
    expect(again.kind === 'created' && again.replayed).toBe(true);
    expect(await h.count('revisions')).toBe(1);
    const jobs = await db.pool.query(`select count(*)::int as n from outbox where body->>'examId' = $1 and exchange = 'ph.jobs'`, [h.examId]);
    expect(jobs.rows[0].n).toBe(1);
  });

  it('first publication: the minute must not be in the past and must be a timestamp; a reason is optional', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    await expect(ask(h, { publishAt: '2026-12-01T00:00:00Z' })).rejects.toMatchObject({ code: 'PUBLISH_AT_IN_PAST', status: 422 });
    await expect(ask(h, { publishAt: 'next tuesday' })).rejects.toMatchObject({ code: 'INVALID_PUBLISH_AT', status: 422 });
    expect(await h.count('revisions')).toBe(0);
    const ok = await ask(h, { publishAt: h.nowIso() }); // exactly now is allowed
    expect(ok.kind).toBe('created');
  });

  it('a revision after the first needs a reason, even when the first was only withdrawn; re-staging keeps the INITIAL kind', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    await h.runJobs();
    expect(await withdrawRevision(h.env, h.examId, 1, 'wrong publication time')).toEqual({ ok: true, already: false });
    await expect(ask(h)).rejects.toMatchObject({ code: 'REASON_REQUIRED', status: 422 });
    await expect(ask(h, { reason: '   ' })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    const second = await ask(h, { reason: 'Re-staged with the corrected publication time' });
    expect(second.kind === 'created' && [second.revision.revision, second.revision.kind, second.revision.previous_revision]).toEqual([2, 'INITIAL', null]);
  });
});

describe('a correction: revision 2 after revision 1 is live', () => {
  it('requires a reason, diffs against what is live, explains itself, and tells every department exactly what changed', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 60 });
    await publishFirst(h);
    const live1 = referenceMerit(cs);
    const byRoll1 = new Map(cs.map((c) => [c.rollNo, c]));
    const sel1 = referenceSelection(live1.map((r) => byRoll1.get(r.rollNo)!), VAC);

    // a correction without a reason is refused before anything is staged
    const cs2 = corrected(cs);
    await h.deliverNormRun('run-2', cs2, { specVersion: 2, explain: explainFor });
    h.scoringSays('run-2', cs2.length, { specVersion: 2 });
    await expect(ask(h, { publishAt: h.nowIso() })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    expect(await h.count('revisions')).toBe(1);

    // a correction may ask for "now": a minute in the past becomes now
    const out = await ask(h, { publishAt: '2026-12-01T00:00:00Z', reason: 'Shift 2 normalisation parameters were wrong' });
    expect(out.kind).toBe('created');
    if (out.kind !== 'created') return;
    expect(out.revision).toMatchObject({ revision: 2, kind: 'CORRECTION', previous_revision: 1 });
    expect(out.revision.publish_at.toISOString()).toBe(h.nowIso());
    await h.runJobs();

    // the staged rows equal the independent oracle for the corrected marks
    const live2 = referenceMerit(cs2);
    const byRoll2 = new Map(cs2.map((c) => [c.rollNo, c]));
    const sel2 = referenceSelection(live2.map((r) => byRoll2.get(r.rollNo)!), VAC);
    const rank1 = new Map(live1.map((r) => [r.rollNo, r.rank]));
    const changedRolls = new Set(
      live2.filter((r) => rank1.get(r.rollNo) !== r.rank || byRoll1.get(r.rollNo)!.normalised !== byRoll2.get(r.rollNo)!.normalised || sel1.get(r.rollNo) !== sel2.get(r.rollNo)).map((r) => r.rollNo),
    );
    expect(changedRolls.size).toBeGreaterThan(0);
    expect(changedRolls.size).toBeLessThan(cs.length); // not everyone: unaffected candidates are not notified

    const staged = h.eventsOf('result.revision_staged', (p) => p.revision === 2)[0]!.payload;
    expect(staged).toMatchObject({ revision: 2, previousRevision: 1, kind: 'CORRECTION', reason: 'Shift 2 normalisation parameters were wrong', specVersion: 2, normRunId: 'run-2', changedCount: changedRolls.size });
    const rows = h.eventsOf('result.rows', (p) => p.revision === 2).flatMap((e) => e.payload.items as Array<Record<string, any>>);
    expect(rows).toHaveLength(cs.length);
    for (const row of rows) {
      const changed = changedRolls.has(row.rollNo);
      expect(row.change !== null, `change of ${row.rollNo}`).toBe(changed);
      if (changed) {
        expect(row.change).toEqual({
          prevRevision: 1,
          prevRank: rank1.get(row.rollNo),
          prevNormalisedX100: byRoll1.get(row.rollNo)!.normalised,
          prevSelection: sel1.has(row.rollNo) ? { deptId: sel1.get(row.rollNo)!.replace(/-P\d+$/, ''), postId: sel1.get(row.rollNo), postTitle: `Post ${sel1.get(row.rollNo)}` } : null,
        });
      }
      if (row.shift === 2) expect(row.explain).toMatchObject({ normalisedDeltaX100: -SHIFT2_DROP }); // the explanation travels with the row
      expect(row.specVersion).toBe(2);
    }

    // not live until lookup holds it and the minute has come; then the live revision is replaced exactly once
    expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]);
    await h.lookupAcknowledges(2);
    const pub = await Promise.all([1, 2, 3].map(() => publishDue(h.env, { examId: h.examId })));
    expect(pub.flatMap((p) => p.published)).toHaveLength(1);
    await h.relay();
    const status = (await db.pool.query(`select revision, status from revisions where exam_id = $1 order by revision`, [h.examId])).rows;
    expect(status.map((s) => [s.revision, s.status])).toEqual([[1, 'SUPERSEDED'], [2, 'PUBLISHED']]);
    expect(h.eventsOf('result.published', (p) => p.revision === 2)[0]!.payload).toMatchObject({ kind: 'CORRECTION', reason: 'Shift 2 normalisation parameters were wrong', changedCount: changedRolls.size });

    // departments: one REVISION notice each; added / removed are exactly the oracle's delta per post
    const notices = h.eventsOf('selection.revised', (p) => p.revision === 2);
    expect(notices.map((e) => e.payload.deptId).sort()).toEqual(['dept-01', 'dept-02', 'dept-03']);
    const before = new Map(h.eventsOf('selection.revised', (p) => p.revision === 1).map((e) => [e.payload.deptId as string, e.payload]));
    let anyDelta = false;
    for (const e of notices) {
      expect(e.payload).toMatchObject({ kind: 'REVISION', reason: 'Shift 2 normalisation parameters were wrong' });
      for (const p of e.payload.posts) {
        const was = new Set([...sel1.entries()].filter(([, post]) => post === p.postId).map(([roll]) => roll));
        const now = new Set([...sel2.entries()].filter(([, post]) => post === p.postId).map(([roll]) => roll));
        expect(p.selected.map((s: { rollNo: string }) => s.rollNo).sort()).toEqual([...now].sort());
        expect(p.added.slice().sort()).toEqual([...now].filter((r) => !was.has(r)).sort());
        expect(p.removed.slice().sort()).toEqual([...was].filter((r) => !now.has(r)).sort());
        if (p.added.length || p.removed.length) anyDelta = true;
      }
      // a department whose list (rollNo, rank, marks) did not change keeps its digest; one whose list changed gets a new one
      const prev = before.get(e.payload.deptId)!;
      const listOf = (posts: Array<{ selected: Array<{ rollNo: string; rank: number; normalisedX100: number }> }>) => JSON.stringify(posts.map((p) => p.selected.map((s) => [s.rollNo, s.rank, s.normalisedX100])));
      expect(e.payload.digest === prev.digest).toBe(listOf(prev.posts) === listOf(e.payload.posts));
    }
    expect(anyDelta).toBe(true);

    // revision 1 is untouched and still verifies against its sealed digest; the invariants agree
    const inv = await resultsInvariants(h.env, h.examId);
    for (const c of inv.checks) expect(c.ok, `${c.id} ${JSON.stringify(c.detail)}`).toBe(true);
  });

  it('a correction that changes nothing is withdrawn with an explanation instead of being published as noise', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 30 });
    await publishFirst(h);
    await h.deliverNormRun('run-2', cs, { specVersion: 2 }); // a new run with identical numbers
    h.scoringSays('run-2', cs.length, { specVersion: 2 });
    expect((await ask(h, { publishAt: h.nowIso(), reason: 'Re-ran normalisation after a spec edit' })).kind).toBe('created');
    await h.runJobs();
    const r = (await db.pool.query(`select status, withdraw_reason from revisions where exam_id = $1 and revision = 2`, [h.examId])).rows[0];
    expect(r.status).toBe('WITHDRAWN');
    expect(r.withdraw_reason).toMatch(/no change/);
    expect(await h.count('merit', 'and revision = 2')).toBe(0);
    // revision 1 is still the live one and nothing was announced for revision 2
    expect(h.eventsOf('result.revision_staged', (p) => p.revision === 2)).toHaveLength(0);
    expect((await db.pool.query(`select status from revisions where exam_id = $1 and revision = 1`, [h.examId])).rows[0].status).toBe('PUBLISHED');
  });

  it('a correction can also come from changed vacancies alone (same marks, different selection)', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 40 });
    await publishFirst(h);
    await h.deliverPosts({ [postId(1, 1)]: 6 }); // department 1 got three more vacancies in post 1
    await h.deliverNormRun('run-2', cs, { specVersion: 2 });
    h.scoringSays('run-2', cs.length, { specVersion: 2 });
    expect((await ask(h, { publishAt: h.nowIso(), reason: 'Three more vacancies sanctioned for dept-01 post 1' })).kind).toBe('created');
    await h.runJobs();
    expect((await db.pool.query(`select status from revisions where exam_id = $1 and revision = 2`, [h.examId])).rows[0].status).toBe('STAGED');
    await h.lookupAcknowledges(2);
    await publishDue(h.env, { examId: h.examId });
    await h.relay();
    const d1 = h.eventsOf('selection.revised', (p) => p.revision === 2 && p.deptId === 'dept-01')[0]!.payload;
    const post = d1.posts.find((p: { postId: string }) => p.postId === postId(1, 1));
    expect(post.vacancies).toBe(6);
    expect(post.added.length).toBeGreaterThan(0);
    expect(post.removed).toEqual([]);
    const d3 = h.eventsOf('selection.revised', (p) => p.revision === 2 && p.deptId === 'dept-03')[0]!.payload;
    expect(d3.posts.every((p: { added: string[] }) => p.added.length === 0)).toBe(true); // an unaffected department is told "no change"
  });
});

describe('withdrawing, and staged revisions that go stale', () => {
  it('a staged revision can be withdrawn: lookup is told, it can never be published; a published one can never be withdrawn', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    await h.runJobs();
    await h.lookupAcknowledges(1);
    expect(await withdrawRevision(h.env, h.examId, 1, 'announced minute changed')).toEqual({ ok: true, already: false });
    expect(await withdrawRevision(h.env, h.examId, 1, 'announced minute changed')).toEqual({ ok: true, already: true }); // idempotent
    await h.relay();
    expect(h.eventsOf('result.revision_withdrawn')).toHaveLength(1);
    expect(h.eventsOf('result.revision_withdrawn')[0]!.payload).toEqual({ revision: 1, reason: 'announced minute changed' });
    h.setNow(T_PUBLISH);
    expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]);
    expect(h.eventsOf('result.published')).toHaveLength(0);
    // the database agrees: WITHDRAWN cannot become PUBLISHED
    await expect(db.pool.query(`update revisions set status = 'PUBLISHED', published_at = now() where exam_id = $1`, [h.examId])).rejects.toThrow(/can no longer change/);

    const h2 = await Harness.create(newExam(), db);
    await h2.seedExam({ candidates: 20 });
    await publishFirst(h2);
    expect(await withdrawRevision(h2.env, h2.examId, 1, 'oops')).toMatchObject({ ok: false, code: 'NOT_WITHDRAWABLE' });
    expect(await withdrawRevision(h2.env, h2.examId, 9, 'oops')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('a revision whose minute has passed and which lookup already serves is live: withdrawing it is refused', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    await h.runJobs();
    await h.lookupAcknowledges(1);
    h.setNow(T_PUBLISH); // the minute came; our publisher has not recorded it yet
    expect(await withdrawRevision(h.env, h.examId, 1, 'too late')).toMatchObject({ ok: false, code: 'ALREADY_LIVE' });
    expect((await publishDue(h.env, { examId: h.examId })).published).toHaveLength(1);
  });

  it('a newer answer-key version published while a revision is staged withdraws it; after publication it raises a critical alert instead', async () => {
    const staged = await Harness.create(newExam(), db);
    await staged.seedExam({ candidates: 20 });
    expect((await ask(staged)).kind).toBe('created');
    await staged.runJobs();
    await staged.lookupAcknowledges(1);
    await staged.deliver('key.version_published', { version: 3, status: 'REVISED', basedOn: 2, shifts: {}, changes: [], reason: 'expert panel', publishedAt: staged.nowIso() });
    await staged.relay();
    const w = (await db.pool.query(`select status, withdraw_reason from revisions where exam_id = $1`, [staged.examId])).rows[0];
    expect(w.status).toBe('WITHDRAWN');
    expect(w.withdraw_reason).toMatch(/newer answer-key version \(v3\)/);
    expect(staged.eventsOf('result.revision_withdrawn')).toHaveLength(1);
    staged.setNow(T_PUBLISH);
    expect((await publishDue(staged.env, { examId: staged.examId })).published).toEqual([]); // and it can never go live

    const live = await Harness.create(newExam(), db);
    await live.seedExam({ candidates: 20 });
    await publishFirst(live);
    await live.deliver('key.version_published', { version: 3, status: 'REVISED', basedOn: 2, shifts: {}, changes: [], reason: 'expert panel', publishedAt: live.nowIso() });
    await live.relay();
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [live.examId])).rows[0].status).toBe('PUBLISHED'); // still live: only a correction replaces it
    const alerts = live.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_KEY_CHANGED_AFTER_PUBLICATION');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.payload).toMatchObject({ severity: 'critical', service: 'results' });

    // an old or repeated key event changes nothing
    const calm = await Harness.create(newExam(), db);
    await calm.seedExam({ candidates: 20 });
    expect((await ask(calm)).kind).toBe('created');
    await calm.deliver('key.version_published', { version: 2, status: 'REVISED', basedOn: 1, shifts: {}, changes: [], reason: 'redelivered', publishedAt: calm.nowIso() });
    await calm.deliver('key.version_published', { version: 1, status: 'PROVISIONAL', basedOn: null, shifts: {}, changes: [], reason: 'late', publishedAt: calm.nowIso() });
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [calm.examId])).rows[0].status).toBe('STAGING');
  });

  it('a newer FINAL normalisation run withdraws an unpublished revision and only warns when the old one is already live', async () => {
    const h = await Harness.create(newExam(), db);
    const { cs } = await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    await h.runJobs();
    h.advance(1_000);
    await h.deliverNormRun('run-2', corrected(cs), { specVersion: 2 });
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [h.examId])).rows[0].status).toBe('WITHDRAWN');

    const live = await Harness.create(newExam(), db);
    const { cs: cs2 } = await live.seedExam({ candidates: 20 });
    await publishFirst(live);
    live.advance(1_000);
    await live.deliverNormRun('run-2', corrected(cs2), { specVersion: 2 });
    await live.relay();
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [live.examId])).rows[0].status).toBe('PUBLISHED');
    expect(live.eventsOf('ops.alert', (p) => p.kind === 'RESULTS_CORRECTION_NEEDED')).toHaveLength(1);

    // a provisional run, or a final run that finished BEFORE the revision was requested, is not a reason to act
    const calm = await Harness.create(newExam(), db);
    const { cs: cs3 } = await calm.seedExam({ candidates: 20 });
    const requestedAt = calm.nowIso();
    expect((await ask(calm)).kind).toBe('created');
    calm.advance(1_000);
    await calm.deliverNormRun('run-prov', corrected(cs3), { final: false, specVersion: 2 });
    await calm.deliver('norm.completed', { normRunId: 'run-older', keyVersion: 2, specVersion: 2, final: true, inputDigest: 'x', eligible: cs3.length, stats: { overall: { n: 1, mean: 1, sd: 1 }, shifts: {} } }, { at: new Date(Date.parse(requestedAt) - 60_000).toISOString() });
    expect((await db.pool.query(`select status from revisions where exam_id = $1`, [calm.examId])).rows[0].status).toBe('STAGING');
  });
});

describe('lookup acknowledgement', () => {
  it('acknowledges only the digest and count that were sealed; a look-alike raises a critical alert and is never accepted', async () => {
    const h = await Harness.create(newExam(), db);
    await h.seedExam({ candidates: 20 });
    expect((await ask(h)).kind).toBe('created');
    await h.runJobs();
    const staged = h.eventsOf('result.revision_staged')[0]!.payload;
    await h.deliver('lookup.revision_ready', { revision: 1, count: 20, digest: 'not-our-digest' });
    await h.deliver('lookup.revision_ready', { revision: 1, count: 19, digest: staged.digest });
    await h.deliver('lookup.revision_ready', { revision: 7, count: 20, digest: staged.digest }); // unknown revision: ignored
    await h.relay();
    expect((await db.pool.query(`select lookup_ready from revisions where exam_id = $1`, [h.examId])).rows[0].lookup_ready).toBe(false);
    expect(h.eventsOf('ops.alert', (p) => p.kind === 'LOOKUP_DIGEST_MISMATCH')).toHaveLength(2);
    h.setNow(T_PUBLISH);
    expect((await publishDue(h.env, { examId: h.examId })).published).toEqual([]);

    await h.deliver('lookup.revision_ready', { revision: 1, count: 20, digest: staged.digest });
    await h.deliver('lookup.revision_ready', { revision: 1, count: 20, digest: staged.digest }); // a duplicate announcement under another message id
    expect((await db.pool.query(`select lookup_ready from revisions where exam_id = $1`, [h.examId])).rows[0].lookup_ready).toBe(true);
    expect((await publishDue(h.env, { examId: h.examId })).published).toHaveLength(1);
  });
});
