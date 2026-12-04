import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestDb } from '@ph/kernel';
import { computeInvariants } from '../../services/allocation/invariants';
import { executeInTx } from '../../services/allocation/exec';
import { createRun } from '../../services/allocation/runs';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, deps, newExamId, putApplicants, putCentres, runCancel, runFull, testDb } from './allocation-world';

/**
 * The invariants endpoint must be able to FAIL. Here the state is corrupted behind the triggers' back
 * (session_replication_role = replica skips them; CHECK constraints still apply) and every check has to notice.
 */
let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});

async function healthy(): Promise<string> {
  const examId = newExamId();
  await createExam(db.pool, examId);
  await putCentres(db.pool, examId, centres(4, 2, 12, 2, 1));
  await putApplicants(db.pool, examId, applicants(60, 2, mulberry32(6), { groundRate: 0.1, scribeRate: 0.1 }));
  await runFull(db.pool, examId);
  return examId;
}

async function corrupt(sql: string, params: unknown[]): Promise<void> {
  const c = await db.pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local session_replication_role = replica`);
    await c.query(sql, params);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

const status = async (examId: string) => {
  const r = await computeInvariants(db.pool, examId);
  return Object.fromEntries(r.checks.map((c) => [c.id, c.ok]));
};

describe('invariants route: report shape and sensitivity', () => {
  it('a healthy exam passes ALLOC-1..ALLOC-8, each with name and detail', async () => {
    const examId = await healthy();
    const r = await computeInvariants(db.pool, examId);
    expect(r.service).toBe('allocation');
    expect(r.checks.map((c) => c.id)).toEqual(['ALLOC-1', 'ALLOC-2', 'ALLOC-3', 'ALLOC-4', 'ALLOC-5', 'ALLOC-6', 'ALLOC-7', 'ALLOC-8']);
    for (const c of r.checks) {
      expect(c.ok, `${c.id}: ${JSON.stringify(c.detail)}`).toBe(true);
      expect(c.name.length).toBeGreaterThan(10);
      expect(c.detail).toBeDefined();
    }
    const a6 = r.checks.find((c) => c.id === 'ALLOC-6')!.detail as any;
    expect(a6.skipped).toBeUndefined(); // really recomputed, not skipped
    expect(a6.stored).toBe(a6.current);
    await expect(computeInvariants(db.pool, 'no-such-exam')).resolves.toMatchObject({ service: 'allocation' }); // empty exam: vacuously fine
  });

  it('ALLOC-1 notices a slot counter that disagrees with the rows', async () => {
    const examId = await healthy();
    await corrupt(`update slots set assigned = assigned - 1 where exam_id = $1 and centre_id = 'C-001' and shift = 1`, [examId]);
    expect(await status(examId)).toMatchObject({ 'ALLOC-1': false, 'ALLOC-4': true, 'ALLOC-5': true });
  });

  it('ALLOC-2 notices a considered applicant that is neither seated nor reported, and a seated one that is also "unallocated"', async () => {
    const lost = await healthy();
    await corrupt(`delete from assignments where exam_id = $1 and candidate_id = (select min(candidate_id) from assignments where exam_id = $1)`, [lost]);
    await corrupt(`update applicants set received_at = now() - interval '2 hours' where exam_id = $1`, [lost]);
    expect((await status(lost))['ALLOC-2']).toBe(false);

    const both = await healthy();
    await corrupt(`insert into unallocated (exam_id, candidate_id, reason, run_id) select $1, min(candidate_id), 'CAPACITY', 'x' from assignments where exam_id = $1`, [both]);
    expect((await status(both))['ALLOC-2']).toBe(false);
  });

  it('ALLOC-3 notices a candidate whose ground-floor need is not met by the seat held', async () => {
    const examId = await healthy();
    await corrupt(`update applicants set needs_ground = true where exam_id = $1 and candidate_id = (select min(candidate_id) from assignments where exam_id = $1 and not ground)`, [examId]);
    expect((await status(examId))['ALLOC-3']).toBe(false);
  });

  it('ALLOC-4 notices a seat number outside 1..capacity', async () => {
    const examId = await healthy();
    await corrupt(`update assignments set seat_no = 1000 where exam_id = $1 and candidate_id = (select min(candidate_id) from assignments where exam_id = $1)`, [examId]);
    expect((await status(examId))['ALLOC-4']).toBe(false);
  });

  it('ALLOC-5 notices somebody seated in a cancelled centre', async () => {
    const examId = await healthy();
    await runCancel(db.pool, examId, 'C-003');
    expect((await status(examId))['ALLOC-5']).toBe(true);
    await corrupt(`update assignments set centre_id = 'C-003', seat_no = 1 where exam_id = $1 and candidate_id = (select min(candidate_id) from assignments where exam_id = $1)`, [examId]);
    expect((await status(examId))['ALLOC-5']).toBe(false);
  });

  it('ALLOC-6 notices that the assignments no longer reproduce the latest FULL run (and says so when later operations make the comparison moot)', async () => {
    const examId = await healthy();
    // move one candidate to a free seat of the same slot: counters, ranges and uniqueness all stay valid, only the digest differs
    await corrupt(
      `update assignments a set seat_no = (select s.capacity from slots s where s.exam_id = a.exam_id and s.centre_id = a.centre_id and s.shift = a.shift)
        where a.exam_id = $1 and a.candidate_id = (select a2.candidate_id from assignments a2 join slots s2 on s2.exam_id = a2.exam_id and s2.centre_id = a2.centre_id and s2.shift = a2.shift
                                                    where a2.exam_id = $1 and a2.seat_no < s2.capacity and not exists (select 1 from assignments x where x.exam_id = a2.exam_id and x.centre_id = a2.centre_id and x.shift = a2.shift and x.seat_no = s2.capacity)
                                                    order by a2.candidate_id limit 1)`,
      [examId],
    );
    const r = await computeInvariants(db.pool, examId);
    expect(r.checks.find((c) => c.id === 'ALLOC-6')!.ok).toBe(false);

    const later = await healthy();
    await runCancel(db.pool, later, 'C-002');
    const d = (await computeInvariants(db.pool, later)).checks.find((c) => c.id === 'ALLOC-6')!;
    expect(d.ok).toBe(true);
    expect((d.detail as any).skipped).toBe(true);
    expect((d.detail as any).reason).toMatch(/later operation/);
  });

  it('ALLOC-6 orders operations by when they ran under the exam lock, not by when their transaction began', async () => {
    const examId = await healthy();
    // the cancellation's transaction BEGINs first (it will take the lock last) ...
    const { run: cancel } = await createRun(db.pool, deps, { examId, kind: 'CANCEL_MOVE', seed: 'ssrb', centreId: 'C-002', reason: 'flood' });
    const early = await db.pool.connect();
    try {
      await early.query('begin');
      await early.query('select now()'); // transaction start time is fixed here
      await new Promise((r) => setTimeout(r, 30));
      // ... meanwhile another FULL (replace) starts later but finishes first
      const full = await runFull(db.pool, examId, { seed: 'second', replace: true });
      expect(full.outcome).toBe('APPLIED');
      await early.query('update runs set state = $2 where run_id = $1', [cancel.runId, 'RUNNING']);
      const { run: done } = await executeInTx(early as never, deps, examId, cancel.runId);
      expect(done!.outcome).toBe('APPLIED');
      await early.query('commit');
    } finally {
      early.release();
    }
    const stamps = (await db.pool.query(`select kind, touched_at from runs where exam_id = $1 and outcome = 'APPLIED' order by touched_at`, [examId])).rows.map((r) => r.kind);
    expect(stamps.slice(-2)).toEqual(['FULL', 'CANCEL_MOVE']); // execution order, even though the cancel's transaction began before the FULL's
    const a6 = (await computeInvariants(db.pool, examId)).checks.find((c) => c.id === 'ALLOC-6')!;
    expect(a6.ok, JSON.stringify(a6.detail)).toBe(true);
    expect((a6.detail as any).skipped).toBe(true); // the cancellation changed seats after the FULL: no digest comparison
  });

  it('ALLOC-7 notices an inconsistent assignment version', async () => {
    const examId = await healthy();
    await corrupt(`update applicants set seat_version = 7 where exam_id = $1 and candidate_id = (select min(candidate_id) from assignments where exam_id = $1)`, [examId]);
    expect((await status(examId))['ALLOC-7']).toBe(false);
  });

  it('ALLOC-8 notices a slot that no longer mirrors its centre', async () => {
    const examId = await healthy();
    await corrupt(`update slots set capacity = capacity + 1 where exam_id = $1 and centre_id = 'C-001' and shift = 2`, [examId]);
    expect((await status(examId))['ALLOC-8']).toBe(false);
  });
});
