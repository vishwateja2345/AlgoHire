import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, withTx } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import type { Ranked } from '@ph/domain';
import { insertMerit, insertPostSnapshot, insertSelections } from '../../services/results/store';
import type { MeritInput } from '../../services/results/store';

/**
 * Found by benchmarking staging at 100k candidates: a freshly bulk-loaded `merit` table has no statistics, and with three indexes that
 * all start with (exam_id, revision) the planner probed the foreign key of `selections` through the roll-number index and filtered
 * every row of the revision per probe (22 ms per probe at 100k rows; minutes at 9 lakh). Loading code must leave the planner informed.
 */
let db: TestDb;

beforeAll(async () => {
  db = await createTestDb('results');
});
afterAll(async () => {
  await db.drop();
});

const ROLLBACK = new Error('rollback');

function rows(n: number): Array<Ranked<MeritInput>> {
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    return {
      candidateId: `c-${String(i).padStart(7, '0')}`,
      rollNo: `SG${String(i).padStart(7, '0')}`,
      normalisedX100: 9_000_000 - i,
      rawX100: 9_000_000 - i,
      wrong: i % 7,
      shift: 1,
      dob: '1999-01-01',
      submittedAt: '2026-10-01T10:00:00.000Z',
      postPrefs: ['P1'],
      rank: i,
      position: i,
    };
  });
}

/** What the planner does with the probe the database runs for every selection row: SELECT … FROM ONLY merit WHERE <primary key> FOR KEY SHARE. */
const probePlan = async (tx: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }> }, exam: string, candidateId: string) =>
  JSON.stringify(
    (await tx.query(`explain (format json) select 1 from only merit x where exam_id = '${exam}' and revision = 1 and candidate_id = '${candidateId}' for key share of x`)).rows[0]!['QUERY PLAN'],
  );

describe('bulk loads leave the planner informed', () => {
  it('after insertMerit the selections foreign-key probe is an index condition on candidate_id, not a filter over the whole revision', async () => {
    const exam = 'x-bulk-1';
    const all = rows(20_000);
    let plan = '';
    await withTx(db.pool, async (tx) => {
      await tx.query(
        `insert into revisions (exam_id, revision, kind, status, publish_at, norm_run_id, key_version, spec_version, created_by, created_at)
         values ($1, 1, 'INITIAL', 'STAGING', now(), 'nr', 1, 1, 'tester', now())`,
        [exam],
      );
      await insertMerit(tx, exam, 1, all);
      plan = await probePlan(tx, exam, 'c-0000042');
      throw ROLLBACK;
    }).catch((e) => {
      if (e !== ROLLBACK) throw e;
    });
    expect(plan).toMatch(/"Index Cond":"[^"]*candidate_id/);
    expect(plan).not.toMatch(/"Filter":"[^"]*candidate_id/);
  });

  it('inserting the selections that reference those rows works end to end (and the vacancy guard still holds)', async () => {
    const exam = 'x-bulk-2';
    const all = rows(5_000);
    const selection = new Map(all.slice(0, 50).map((r) => [r.candidateId, 'P1']));
    await withTx(db.pool, async (tx) => {
      await tx.query(
        `insert into revisions (exam_id, revision, kind, status, publish_at, norm_run_id, key_version, spec_version, created_by, created_at)
         values ($1, 1, 'INITIAL', 'STAGING', now(), 'nr', 1, 1, 'tester', now())`,
        [exam],
      );
      await insertPostSnapshot(tx, exam, 1, [{ postId: 'P1', deptId: 'D1', deptName: 'Dept', title: 'Clerk', vacancies: 50 }]);
      await insertMerit(tx, exam, 1, all);
      await insertSelections(tx, exam, 1, all, selection, new Map([['P1', 'D1']]));
      expect((await tx.query(`select count(*)::int as n from selections where exam_id = $1`, [exam])).rows[0].n).toBe(50);
      throw ROLLBACK;
    }).catch((e) => {
      if (e !== ROLLBACK) throw e;
    });
    const tooMany = new Map(all.slice(0, 51).map((r) => [r.candidateId, 'P1']));
    await expect(
      withTx(db.pool, async (tx) => {
        await tx.query(
          `insert into revisions (exam_id, revision, kind, status, publish_at, norm_run_id, key_version, spec_version, created_by, created_at)
           values ($1, 1, 'INITIAL', 'STAGING', now(), 'nr', 1, 1, 'tester', now())`,
          [exam],
        );
        await insertPostSnapshot(tx, exam, 1, [{ postId: 'P1', deptId: 'D1', deptName: 'Dept', title: 'Clerk', vacancies: 50 }]);
        await insertMerit(tx, exam, 1, all);
        await insertSelections(tx, exam, 1, all, tooMany, new Map([['P1', 'D1']]));
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
