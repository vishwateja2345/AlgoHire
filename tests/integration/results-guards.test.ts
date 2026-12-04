import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';

/**
 * The database itself refuses what the application must never do: these tests talk to Postgres with raw SQL, bypassing
 * every line of service code, and try to break the invariants of the results tables.
 */
let db: TestDb;
let n = 0;
const exam = () => `x-guards-${++n}`;

const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const failure = async (p: Promise<unknown>): Promise<{ code?: string; message: string }> => {
  try {
    await p;
  } catch (e) {
    return e as { code?: string; message: string };
  }
  throw new Error('expected the statement to be refused');
};

const T0 = '2026-12-05T04:30:00Z';

async function newRevision(examId: string, revision: number, over: Record<string, unknown> = {}) {
  const r = {
    kind: revision === 1 ? 'INITIAL' : 'CORRECTION',
    status: 'STAGING',
    publish_at: T0,
    norm_run_id: 'nr-1',
    key_version: 2,
    spec_version: 1,
    reason: revision === 1 ? null : 'because',
    previous_revision: revision === 1 ? null : revision - 1,
    ...over,
  };
  await q(
    `insert into revisions (exam_id, revision, kind, status, publish_at, norm_run_id, key_version, spec_version, reason, previous_revision, created_by, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'tester',$5)`,
    [examId, revision, r.kind, r.status, r.publish_at, r.norm_run_id, r.key_version, r.spec_version, r.reason, r.previous_revision],
  );
}

/** A staged revision with two merit rows (positions 1, 2) and one post with one vacancy (optionally already filled by c1). */
async function stagedRevision(examId: string, revision = 1, withSelection = false) {
  await newRevision(examId, revision);
  await q(`insert into revision_posts values ($1,$2,'P1','d1','Dept','Clerk',1)`, [examId, revision]);
  await q(
    `insert into merit (exam_id, revision, candidate_id, roll_no, rank, position, normalised_x100, raw_x100, wrong, shift, dob)
     values ($1,$2,'c1','R1',1,1,9000,9000,1,1,'2000-01-01'), ($1,$2,'c2','R2',2,2,8000,8000,2,1,'2000-01-02')`,
    [examId, revision],
  );
  if (withSelection) await q(`insert into selections values ($1,$2,'d1','P1','c1',1)`, [examId, revision]);
  await q(`update revisions set status = 'STAGED', count = 2, digest = 'd', pages_total = 1 where exam_id = $1 and revision = $2`, [examId, revision]);
}

beforeAll(async () => {
  db = await createTestDb('results');
});
afterAll(async () => {
  await db.drop();
});

describe('revisions: explained, numbered, one at a time', () => {
  it('revision 1 needs no reason; every later revision needs a non-empty one', async () => {
    expect((await failure(newRevision(exam(), 1, { status: 'WITHDRAWN' }))).code).toBe('23514'); // a withdrawal is explained too
    const e2 = exam();
    await newRevision(e2, 1);
    await q(`update revisions set status = 'WITHDRAWN', withdraw_reason = 'x' where exam_id = $1`, [e2]);
    expect((await failure(newRevision(e2, 2, { reason: null }))).code).toBe('23514');
    expect((await failure(newRevision(e2, 2, { reason: '   ' }))).code).toBe('23514');
    await newRevision(e2, 2, { kind: 'INITIAL', previous_revision: null, reason: 'restaged after withdrawal of revision 1' });
  });

  it('kind and previous_revision agree: a correction names the revision it corrects, an initial one has none', async () => {
    const e = exam();
    expect((await failure(newRevision(e, 1, { kind: 'CORRECTION', previous_revision: null, reason: 'r' }))).code).toBe('23514');
    expect((await failure(newRevision(e, 1, { kind: 'INITIAL', previous_revision: 3 }))).code).toBe('23514');
  });

  it('at most one revision is in flight (STAGING/STAGED) per exam and at most one is live (PUBLISHED)', async () => {
    const e = exam();
    await newRevision(e, 1);
    expect((await failure(newRevision(e, 2))).code).toBe('23505');
    await q(`update revisions set status = 'WITHDRAWN', withdraw_reason = 'no' where exam_id = $1 and revision = 1`, [e]);
    await newRevision(e, 2, { kind: 'INITIAL', previous_revision: null });
    // another exam is independent
    await newRevision(exam(), 1);
  });

  it('PUBLISHED requires the lookup acknowledgement and a publication time that is not before the minute', async () => {
    const e = exam();
    await stagedRevision(e);
    expect((await failure(q(`update revisions set status = 'PUBLISHED', published_at = $2 where exam_id = $1`, [e, T0]))).code).toBe('23514'); // lookup_ready false
    await q(`update revisions set lookup_ready = true where exam_id = $1`, [e]);
    expect((await failure(q(`update revisions set status = 'PUBLISHED', published_at = '2026-12-05T04:29:59Z' where exam_id = $1`, [e]))).code).toBe('23514'); // before publish_at
    expect((await failure(q(`update revisions set status = 'PUBLISHED' where exam_id = $1`, [e]))).code).toBe('23514'); // no published_at
    await q(`update revisions set status = 'PUBLISHED', published_at = $2 where exam_id = $1`, [e, T0]);
  });
});

describe('revisions: the state machine and immutability', () => {
  it('only legal transitions: STAGING->STAGED|WITHDRAWN, STAGED->PUBLISHED|WITHDRAWN, PUBLISHED->SUPERSEDED', async () => {
    const e = exam();
    await newRevision(e, 1);
    expect((await failure(q(`update revisions set status = 'PUBLISHED', published_at = $2, lookup_ready = true where exam_id = $1`, [e, T0]))).message).toMatch(/illegal transition/);
    await q(`update revisions set status = 'STAGED', count = 0, digest = 'd' where exam_id = $1`, [e]);
    await q(`update revisions set lookup_ready = true where exam_id = $1`, [e]);
    await q(`update revisions set status = 'PUBLISHED', published_at = $2 where exam_id = $1`, [e, T0]);
    // a published revision can never be withdrawn, un-published or sent back
    expect((await failure(q(`update revisions set status = 'WITHDRAWN', withdraw_reason = 'oops' where exam_id = $1`, [e]))).message).toMatch(/illegal transition/);
    expect((await failure(q(`update revisions set status = 'STAGED', published_at = null where exam_id = $1`, [e]))).message).toMatch(/illegal transition/);
    await q(`update revisions set status = 'SUPERSEDED' where exam_id = $1`, [e]);
    // terminal
    expect((await failure(q(`update revisions set touched_at = now() where exam_id = $1`, [e]))).message).toMatch(/can no longer change/);
  });

  it('a published revision cannot be edited, re-dated, re-explained or deleted', async () => {
    const e = exam();
    await stagedRevision(e);
    await q(`update revisions set lookup_ready = true where exam_id = $1`, [e]);
    await q(`update revisions set status = 'PUBLISHED', published_at = $2 where exam_id = $1`, [e, T0]);
    for (const set of [
      `digest = 'tampered'`,
      `count = 3`,
      `changed_count = 9`,
      `published_at = '2027-01-01T00:00:00Z'`,
      `publish_at = '2027-01-01T00:00:00Z'`,
      `reason = 'a different story'`,
      `norm_run_id = 'nr-2'`,
      `key_version = 9`,
      `lookup_ready = false`,
    ]) {
      expect((await failure(q(`update revisions set ${set} where exam_id = $1`, [e]))).code, set).toBe('23001');
    }
    expect((await failure(q(`delete from revisions where exam_id = $1`, [e]))).message).toMatch(/never deleted/);
    expect((await failure(q(`truncate revisions`))).message).toMatch(/append-only|cannot truncate/);
  });

  it('a withdrawn revision is terminal and a staged one keeps its sealed digest', async () => {
    const e = exam();
    await stagedRevision(e);
    expect((await failure(q(`update revisions set digest = 'other' where exam_id = $1`, [e]))).code).toBe('23001');
    await q(`update revisions set status = 'WITHDRAWN', withdraw_reason = 'key changed' where exam_id = $1`, [e]);
    expect((await failure(q(`update revisions set status = 'STAGED' where exam_id = $1`, [e]))).code).toBe('23001');
  });

  it('publishing is refused when merit rows are missing (the drop tool must rebuild first)', async () => {
    const e = exam();
    await stagedRevision(e);
    await q(`update revisions set lookup_ready = true where exam_id = $1`, [e]);
    await q(`select set_config('ph.row_admin', $1, false)`, [e]); // session level: this pool connection only matters per query below
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('ph.row_admin', $1, true)`, [e]);
      await client.query(`delete from merit where exam_id = $1 and candidate_id = 'c2'`, [e]);
      await client.query('commit');
    } finally {
      client.release();
    }
    const f = await failure(q(`update revisions set status = 'PUBLISHED', published_at = $2 where exam_id = $1`, [e, T0]));
    expect(f.message).toMatch(/1 of 2 merit rows exist/);
  });
});

describe('result rows are write-once', () => {
  it('UPDATE of a merit / selection / post row is refused whatever the status of the revision', async () => {
    const e = exam();
    await stagedRevision(e, 1, true);
    expect((await failure(q(`update merit set rank = 1 where exam_id = $1 and candidate_id = 'c2'`, [e]))).message).toMatch(/immutable/);
    expect((await failure(q(`update merit set normalised_x100 = 9999 where exam_id = $1`, [e]))).message).toMatch(/immutable/);
    expect((await failure(q(`update selections set post_id = 'P1' where exam_id = $1`, [e]))).message).toMatch(/immutable/);
    expect((await failure(q(`update revision_posts set vacancies = 5 where exam_id = $1`, [e]))).message).toMatch(/immutable/);
    expect((await failure(q(`truncate selections`))).message).toMatch(/append-only/);
  });

  it('DELETE is refused unless the drop/rebuild tool names exactly this exam inside its own transaction', async () => {
    const e = exam();
    const other = exam();
    await stagedRevision(e);
    expect((await failure(q(`delete from merit where exam_id = $1`, [e]))).message).toMatch(/immutable/);
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('ph.row_admin', $1, true)`, [other]);
      expect((await failure(client.query(`delete from merit where exam_id = $1`, [e]))).message).toMatch(/immutable/);
      await client.query('rollback');
      await client.query('begin');
      await client.query(`select set_config('ph.row_admin', $1, true)`, [e]);
      await client.query(`delete from merit where exam_id = $1`, [e]);
      await client.query('commit');
      // the flag was transaction-local: it does not leak to the next statement on the same connection
      await client.query('begin');
      expect((await failure(client.query(`delete from revision_posts where exam_id = $1`, [e]))).message).toMatch(/immutable/);
      await client.query('rollback');
    } finally {
      client.release();
    }
    expect((await q(`select count(*)::int as n from merit where exam_id = $1`, [e])).rows[0].n).toBe(0);
  });

  it('rows can only be added to a revision that is being staged', async () => {
    const e = exam();
    await stagedRevision(e); // STAGED now
    const insert = `insert into merit (exam_id, revision, candidate_id, roll_no, rank, position, normalised_x100, raw_x100, wrong, shift, dob) values ($1,1,'c9','R9',3,3,1,1,1,1,'2000-01-01')`;
    expect((await failure(q(insert, [e]))).message).toMatch(/being staged/);
    const e2 = exam();
    await newRevision(e2, 1);
    await q(insert.replace('c9', 'c9'), [e2]); // STAGING: fine
  });
});

describe('merit and selection shape', () => {
  it('positions are a strict order, rank never exceeds position, a candidate is selected once, selections respect vacancies and posts', async () => {
    const e = exam();
    await newRevision(e, 1);
    await q(`insert into revision_posts values ($1,1,'P1','d1','Dept','Clerk',1), ($1,1,'P2','d1','Dept','Typist',2)`, [e]);
    const row = (cid: string, roll: string, rank: number, pos: number) =>
      q(`insert into merit values ($1,1,$2,$3,$4,$5,100,100,0,1,'2000-01-01')`, [e, cid, roll, rank, pos]);
    await row('c1', 'R1', 1, 1);
    expect((await failure(row('c2', 'R2', 1, 1))).code).toBe('23505'); // same position
    expect((await failure(row('c1', 'R9', 1, 2))).code).toBe('23505'); // same candidate
    expect((await failure(row('c3', 'R1', 2, 2))).code).toBe('23505'); // same roll number
    expect((await failure(row('c3', 'R3', 3, 2))).code).toBe('23514'); // rank > position
    expect((await failure(row('c3', 'R3', 0, 2))).code).toBe('23514'); // rank < 1
    await row('c2', 'R2', 1, 2); // tie: shares rank 1, distinct position
    await row('c3', 'R3', 3, 3);
    await q(`insert into selections values ($1,1,'d1','P1','c1',1)`, [e]);
    expect((await failure(q(`insert into selections values ($1,1,'d1','P2','c1',1)`, [e]))).code).toBe('23505'); // a candidate holds one post
    expect((await failure(q(`insert into selections values ($1,1,'d1','P1','c2',2)`, [e]))).code).toBe('23514'); // P1 has one vacancy
    expect((await failure(q(`insert into selections values ($1,1,'d1','P9','c2',2)`, [e]))).code).toBe('23503'); // unknown post
    expect((await failure(q(`insert into selections values ($1,1,'d1','P2','c9',2)`, [e]))).code).toBe('23503'); // not on the merit list
    await q(`insert into selections values ($1,1,'d1','P2','c2',2), ($1,1,'d1','P2','c3',3)`, [e]);
    expect((await failure(q(`insert into selections values ($1,1,'d1','P2','c9',3)`, [e]))).code).toBe('23503');
  });

  it('a batch that over-fills a post is refused as a whole', async () => {
    const e = exam();
    await newRevision(e, 1);
    await q(`insert into revision_posts values ($1,1,'P1','d1','Dept','Clerk',1)`, [e]);
    await q(`insert into merit values ($1,1,'c1','R1',1,1,1,1,0,1,'2000-01-01'), ($1,1,'c2','R2',2,2,1,1,0,1,'2000-01-01')`, [e]);
    expect((await failure(q(`insert into selections values ($1,1,'d1','P1','c1',1), ($1,1,'d1','P1','c2',2)`, [e]))).code).toBe('23514');
    expect((await q(`select count(*)::int as n from selections where exam_id = $1`, [e])).rows[0].n).toBe(0);
  });
});
