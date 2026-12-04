import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { Harness } from './results-harness';

/** Input events arrive twice, late and out of order; the state they build must not depend on it. */
let db: TestDb;
let n = 0;
const newExam = () => `x-in-${++n}`;

beforeAll(async () => {
  db = await createTestDb('results');
});
afterAll(async () => {
  await db.drop();
});

const cand = (id: string, over: Record<string, unknown> = {}) => ({
  candidateId: id,
  rollNo: `SG26${id.padStart(6, '0')}`,
  name: `Name ${id}`,
  dob: '2000-01-01',
  phone: '+910000000000',
  email: 'x@example.test',
  category: 'GEN',
  needs: { groundFloor: false, scribe: false },
  districtPrefs: ['D01'],
  postPrefs: ['dept-01-P1', 'dept-01-P2'],
  submittedAt: '2026-10-01T10:00:00.000Z',
  photo: { key: 'k', version: 1, sha256: 'x' },
  waived: false,
  ...over,
});

describe('application.completed', () => {
  it('applies a candidate once however often it arrives, keeps the preference ORDER, and an older event never overwrites a newer one', async () => {
    const h = await Harness.create(newExam(), db);
    const id = randomUUID();
    await h.deliver('application.completed', { items: [cand('1', { postPrefs: ['b', 'a', 'c'] })] }, { at: '2026-10-02T00:00:00Z', id });
    await h.deliver('application.completed', { items: [cand('1', { postPrefs: ['b', 'a', 'c'] })] }, { at: '2026-10-02T00:00:00Z', id }); // same message again
    await h.deliver('application.completed', { items: [cand('1', { name: 'Corrected Name', postPrefs: ['c'] })] }, { at: '2026-10-03T00:00:00Z' }); // newer
    await h.deliver('application.completed', { items: [cand('1', { name: 'Stale Name', postPrefs: ['a'] })] }, { at: '2026-10-01T00:00:00Z' }); // older, arrives last
    const rows = (await db.pool.query(`select name, post_prefs from candidates where exam_id = $1`, [h.examId])).rows;
    expect(rows).toEqual([{ name: 'Corrected Name', post_prefs: ['c'] }]);

    await h.deliver('application.completed', { items: [cand('2', { postPrefs: ['z', 'y', 'x', 'w'] })] });
    expect((await db.pool.query(`select post_prefs from candidates where exam_id = $1 and candidate_id = '2'`, [h.examId])).rows[0].post_prefs).toEqual(['z', 'y', 'x', 'w']);
  });

  it('a candidate listed twice in one batch is stored once (the last one wins) and a big batch is fully stored', async () => {
    const h = await Harness.create(newExam(), db);
    await h.deliver('application.completed', { items: [cand('1', { name: 'first' }), cand('1', { name: 'second' })] });
    expect((await db.pool.query(`select name from candidates where exam_id = $1`, [h.examId])).rows).toEqual([{ name: 'second' }]);
    const many = Array.from({ length: 1_200 }, (_, i) => cand(String(i + 10)));
    await h.deliver('application.completed', { items: many });
    expect(await h.count('candidates')).toBe(1_201);
  });
});

describe('post.defined and key state', () => {
  it('posts are last-writer-wins by event time and never go negative', async () => {
    const h = await Harness.create(newExam(), db);
    const post = (vacancies: number) => ({ items: [{ postId: 'dept-01-P1', deptId: 'dept-01', deptName: 'Revenue', title: 'Clerk', vacancies }] });
    await h.deliver('post.defined', post(5), { at: '2026-10-02T00:00:00Z' });
    await h.deliver('post.defined', post(9), { at: '2026-10-03T00:00:00Z' });
    await h.deliver('post.defined', post(1), { at: '2026-10-01T00:00:00Z' }); // late and older
    expect((await db.pool.query(`select vacancies from posts where exam_id = $1`, [h.examId])).rows[0].vacancies).toBe(9);
    await h.deliver('post.defined', post(-4), { at: '2026-10-04T00:00:00Z' });
    expect((await db.pool.query(`select vacancies from posts where exam_id = $1`, [h.examId])).rows[0].vacancies).toBe(0);
  });

  it('key state only moves forward: a late older version or a finalisation before its publication cannot move it back', async () => {
    const h = await Harness.create(newExam(), db);
    const pub = (version: number) => ({ version, status: 'REVISED', basedOn: version - 1, shifts: {}, changes: [], reason: 'r', publishedAt: '2026-10-01T00:00:00Z' });
    await h.deliver('key.finalised', { version: 3, finalisedAt: '2026-10-01T00:00:00Z' }); // before key v3's own announcement
    await h.deliver('key.version_published', pub(2));
    await h.deliver('key.version_published', pub(3));
    await h.deliver('key.version_published', pub(1));
    expect((await db.pool.query(`select latest_version, final_version from key_state where exam_id = $1`, [h.examId])).rows[0]).toEqual({ latest_version: 3, final_version: 3 });
    await h.deliver('key.finalised', { version: 2, finalisedAt: '2026-10-02T00:00:00Z' }); // an old finalisation
    expect((await db.pool.query(`select final_version from key_state where exam_id = $1`, [h.examId])).rows[0].final_version).toBe(3);
  });

  it('exam.created may arrive at any time and any number of times', async () => {
    const h = await Harness.create(newExam(), db);
    const created = { name: 'SSRB Exam', shortName: 'SSRB', year: 2026, shifts: [], applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 1, objectionFeePaise: 1, questionsPerShift: 150, options: [], marking: { correct: 100, wrong: -25, blank: 0 } };
    await h.deliver('exam.created', created);
    await h.deliver('exam.created', { ...created, name: 'SSRB Exam (renamed)' });
    expect((await db.pool.query(`select name from exams_seen where exam_id = $1`, [h.examId])).rows).toEqual([{ name: 'SSRB Exam (renamed)' }]);
  });
});

describe('marks.published and norm.completed', () => {
  it('marks are an idempotent upsert per (run, candidate): redelivery changes nothing, a corrected mark replaces the old one, runs do not mix', async () => {
    const h = await Harness.create(newExam(), db);
    const cs = h.makeCandidates(12);
    await h.deliverNormRun('run-a', cs);
    await h.deliverNormRun('run-a', cs); // the whole run delivered again
    expect(await h.count('marks_in', `and norm_run_id = 'run-a'`)).toBe(12);

    const changed = cs.map((c, i) => (i === 0 ? { ...c, normalised: c.normalised + 100 } : c));
    await h.deliver('marks.published', { normRunId: 'run-a', keyVersion: 2, specVersion: 1, final: true, items: [h.markItem(changed[0]!, { keyVersion: 2, specVersion: 1 })] });
    expect((await db.pool.query(`select normalised_x100 from marks_in where exam_id = $1 and candidate_id = $2`, [h.examId, cs[0]!.candidateId])).rows[0].normalised_x100).toBe(cs[0]!.normalised + 100);

    await h.deliverNormRun('run-b', cs, { specVersion: 2 });
    expect(await h.count('marks_in')).toBe(24);
    expect(await h.count('norm_runs_seen')).toBe(2);
  });

  it('the explanation travels with the mark and a missing one is stored as null', async () => {
    const h = await Harness.create(newExam(), db);
    const cs = h.makeCandidates(3);
    await h.deliverNormRun('run-x', cs, { explain: (c) => (c.shift === 2 ? { prev: { keyVersion: 1, specVersion: 1, rawX100: 1, normalisedX100: 1 }, rawDeltaX100: 0, normalisedDeltaX100: 5, reasons: [], normalisation: null } : null) });
    const rows = (await db.pool.query(`select shift, explain from marks_in where exam_id = $1 order by shift`, [h.examId])).rows;
    for (const r of rows) expect(r.explain === null).toBe(r.shift !== 2);
  });

  it('two exams may use the same normalisation run id without colliding', async () => {
    const a = await Harness.create(newExam(), db);
    const b = await Harness.create(newExam(), db);
    await a.deliverNormRun('run-1', a.makeCandidates(5));
    await b.deliverNormRun('run-1', b.makeCandidates(7, 'other'));
    expect(await a.count('marks_in')).toBe(5);
    expect(await b.count('marks_in')).toBe(7);
    expect((await db.pool.query(`select eligible from norm_runs_seen where exam_id = $1`, [b.examId])).rows[0].eligible).toBe(7);
  });
});
