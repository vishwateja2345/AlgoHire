import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, withTx } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { setFaultHook, tuning } from '../../services/allocation/common';
import { runJob } from '../../services/allocation/exec';
import { createRun } from '../../services/allocation/runs';
import { sweepStuckRuns } from '../../services/allocation/sweeper';
import { assignmentsDigest } from '../../services/allocation/store';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, deps, expectInvariants, newExamId, outboxCount, outboxEvents, putApplicants, putCentres, runCancel, runFull, runTopup, seatMap, testDb, withdraw } from './allocation-world';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.drop();
});
afterEach(() => {
  setFaultHook(null);
  tuning.writeChunk = 20_000;
});

/** The same data in two exams: one gets hurt, the other is the control that shows what a clean run produces. */
async function twinExams(n = 300) {
  const ids = [newExamId(), newExamId()] as const;
  const people = applicants(n, 4, mulberry32(4), { groundRate: 0.03, scribeRate: 0.02, skew: 1 });
  for (const examId of ids) {
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, centres(8, 4, 20, 2, 1));
    await putApplicants(db.pool, examId, people);
  }
  return ids;
}

const countRows = async (table: string, examId: string) => (await db.pool.query(`select count(*)::int n from ${table} where exam_id = $1`, [examId])).rows[0].n as number;
const slotCounters = async (examId: string) => (await db.pool.query(`select coalesce(sum(assigned), 0)::int a, coalesce(sum(ground_assigned), 0)::int g, coalesce(sum(scribe_assigned), 0)::int s from slots where exam_id = $1`, [examId])).rows[0];

describe('a crash in the middle of an operation leaves nothing behind', () => {
  it('failing after the 2nd bulk chunk: no assignments, counters untouched, no events; the redelivered job reproduces the clean result', async () => {
    const [hurt, control] = await twinExams();
    tuning.writeChunk = 40;
    setFaultHook((point, n) => {
      if (point === 'insert-chunk' && n === 2) throw new Error('simulated crash after chunk 2');
    });
    const { run } = await createRun(db.pool, deps, { examId: hurt, kind: 'FULL', seed: 'ssrb' });
    await expect(runJob(db.pool, deps, hurt, run.runId)).rejects.toThrow('simulated crash');

    expect(await countRows('assignments', hurt)).toBe(0);
    expect(await slotCounters(hurt)).toEqual({ a: 0, g: 0, s: 0 });
    expect(await countRows('unallocated', hurt)).toBe(0);
    expect(await outboxCount(db.pool, hurt, 'seat.assigned')).toBe(0);
    expect(await outboxCount(db.pool, hurt, 'allocation.run_completed')).toBe(0);
    const mid = (await db.pool.query(`select state, attempts, outcome from runs where run_id = $1`, [run.runId])).rows[0];
    expect(mid).toEqual({ state: 'RUNNING', attempts: 1, outcome: null }); // visible progress, no result

    // the broker redelivers the job: same data, deterministic algorithm => the very same result as the control
    setFaultHook(null);
    const done = await runJob(db.pool, deps, hurt, run.runId);
    expect(done).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED', attempts: 2 });
    const ctl = await runFull(db.pool, control);
    expect(done!.inputDigest).toBe(ctl.inputDigest);
    expect(done!.outputDigest).toBe(ctl.outputDigest);
    expect(await seatMap(db.pool, hurt)).toEqual(await seatMap(db.pool, control));
    await expectInvariants(db.pool, hurt);
  });

  it('failing after the events were emitted but before commit: the events vanish with everything else', async () => {
    const [hurt] = await twinExams(120);
    setFaultHook((point) => {
      if (point === 'events-emitted') throw new Error('simulated crash before commit');
    });
    const { run } = await createRun(db.pool, deps, { examId: hurt, kind: 'FULL', seed: 'ssrb' });
    await expect(runJob(db.pool, deps, hurt, run.runId)).rejects.toThrow('before commit');
    expect(await countRows('assignments', hurt)).toBe(0);
    expect(await outboxCount(db.pool, hurt, 'seat.assigned')).toBe(0);
    expect(await outboxCount(db.pool, hurt, 'ops.alert')).toBe(0);
    setFaultHook(null);
    expect((await runJob(db.pool, deps, hurt, run.runId))!.outcome).toBe('APPLIED');
    expect(await outboxCount(db.pool, hurt, 'seat.assigned')).toBe(1);
  });

  it('a replace run that dies after deleting the old seats leaves the old layout fully intact', async () => {
    const [hurt] = await twinExams(300);
    await runFull(db.pool, hurt, { seed: 'one' });
    const before = await seatMap(db.pool, hurt);
    const digestBefore = await assignmentsDigest(db.pool, hurt);
    tuning.writeChunk = 25;
    setFaultHook((point, n) => {
      if (point === 'insert-chunk' && n === 3) throw new Error('simulated crash mid replace');
    });
    const { run } = await createRun(db.pool, deps, { examId: hurt, kind: 'FULL', seed: 'two', replace: true });
    await expect(runJob(db.pool, deps, hurt, run.runId)).rejects.toThrow('mid replace');
    expect(await seatMap(db.pool, hurt)).toEqual(before);
    expect(await assignmentsDigest(db.pool, hurt)).toEqual(digestBefore);
    await expectInvariants(db.pool, hurt);
  });

  it('kill -9 of a real process in the middle of the bulk write: nothing partial survives and the redelivered job completes identically', async () => {
    const [hurt, control] = await twinExams(300);
    const { run } = await createRun(db.pool, deps, { examId: hurt, kind: 'FULL', seed: 'ssrb' });

    const tsx = path.resolve('node_modules/.bin/tsx');
    const child = spawn(tsx, ['tests/integration/allocation-kill-child.ts', db.url, hurt, run.runId, '2'], { env: { ...process.env, ALLOC_WRITE_CHUNK: '40', LOG_LEVEL: 'error' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    // tsx relays the child's death as exit code 137 (128 + SIGKILL) instead of re-raising the signal
    expect(exit.signal === 'SIGKILL' || exit.code === 137, `child exit code ${exit.code} signal ${exit.signal}: ${out}`).toBe(true);

    // Postgres noticed the dead connection: the transaction is gone
    expect(await countRows('assignments', hurt)).toBe(0);
    expect(await slotCounters(hurt)).toEqual({ a: 0, g: 0, s: 0 });
    expect(await outboxCount(db.pool, hurt, 'seat.assigned')).toBe(0);
    const stuck = (await db.pool.query(`select state, attempts from runs where run_id = $1`, [run.runId])).rows[0];
    expect(stuck).toEqual({ state: 'RUNNING', attempts: 1 });

    const done = await runJob(db.pool, deps, hurt, run.runId);
    expect(done).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED', attempts: 2 });
    const ctl = await runFull(db.pool, control);
    expect(done!.outputDigest).toBe(ctl.outputDigest);
    expect(await seatMap(db.pool, hurt)).toEqual(await seatMap(db.pool, control));
    await expectInvariants(db.pool, hurt);
  }, 60_000);

  it('a duplicate delivery after the commit (lost ack) is a no-op', async () => {
    const [examId] = await twinExams(150);
    const { run } = await createRun(db.pool, deps, { examId, kind: 'FULL', seed: 'ssrb' });
    const first = await runJob(db.pool, deps, examId, run.runId);
    const events = await outboxCount(db.pool, examId);
    const again = await runJob(db.pool, deps, examId, run.runId);
    expect(again).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED', outputDigest: first!.outputDigest });
    expect(await outboxCount(db.pool, examId)).toBe(events);
    expect(await outboxCount(db.pool, examId, 'allocation.run_completed')).toBe(1);
  });
});

describe('lost jobs', () => {
  it('the sweeper re-queues a run whose job message was lost, but never while an operation is executing', async () => {
    const [examId] = await twinExams(80);
    const log = createLogger('sweeper-test', 'test', 'error');
    // earlier tests in this file leave crashed runs open on purpose; the sweeper is exam-agnostic, so isolate this test from them
    await db.pool.query(`update runs set state = 'FAILED' where state in ('QUEUED', 'RUNNING')`);
    const { run } = await createRun(db.pool, deps, { examId, kind: 'FULL', seed: 'ssrb' });
    const jobRows = async () => (await db.pool.query(`select count(*)::int n from outbox where exchange = 'ph.jobs' and body->'payload'->>'runId' = $1`, [run.runId])).rows[0].n as number;
    expect(await jobRows()).toBe(1);

    // fresh runs are left alone
    expect(await sweepStuckRuns({ pool: db.pool, log }, 60_000)).toBe(0);
    // an operation of the same exam is executing (holds the lock): not stuck, nothing is queued
    await withTx(db.pool, async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(7104, hashtext($1))`, [examId]);
      expect(await sweepStuckRuns({ pool: db.pool, log }, 0)).toBe(0);
    });
    // nobody is executing and the run is stale: a fresh job (new message id) is queued, once
    expect(await sweepStuckRuns({ pool: db.pool, log }, 0)).toBe(1);
    expect(await jobRows()).toBe(2);
    const ids = (await db.pool.query(`select id from outbox where exchange = 'ph.jobs' and body->'payload'->>'runId' = $1`, [run.runId])).rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(2);

    // whichever copy arrives first does the work; the other one is a no-op
    const first = await runJob(db.pool, deps, examId, run.runId);
    const second = await runJob(db.pool, deps, examId, run.runId);
    expect(first).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    expect(second!.outputDigest).toBe(first!.outputDigest);
    expect(await outboxCount(db.pool, examId, 'allocation.run_completed')).toBe(1);
    // finished runs are never swept
    expect(await sweepStuckRuns({ pool: db.pool, log }, 0)).toBe(0);
  });
});

describe('concurrency', () => {
  it('the same job delivered to two workers at once is executed exactly once', async () => {
    const [examId] = await twinExams(250);
    const { run } = await createRun(db.pool, deps, { examId, kind: 'FULL', seed: 'ssrb' });
    const [a, b] = await Promise.all([runJob(db.pool, deps, examId, run.runId), runJob(db.pool, deps, examId, run.runId)]);
    expect(a!.outputDigest).toBe(b!.outputDigest);
    expect(await outboxCount(db.pool, examId, 'allocation.run_completed')).toBe(1);
    const items = (await outboxEvents(db.pool, examId, 'seat.assigned')).flatMap((e) => e.payload.items);
    expect(items).toHaveLength(250);
    expect(new Set(items.map((i: any) => i.candidateId)).size).toBe(250);
    await expectInvariants(db.pool, examId);
  });

  it('racing FULL x2, TOPUP, a withdrawal, a cancellation (asked twice) and a capacity change: serialised, every invariant holds', async () => {
    const [examId] = await twinExams(300);
    await runFull(db.pool, examId);
    await putApplicants(db.pool, examId, applicants(40, 4, mulberry32(8), { offset: 9000 }));
    const seats = await seatMap(db.pool, examId);
    const victim = [...seats.keys()].find((k) => !seats.get(k)!.startsWith('C-004'))!;
    const results = await Promise.allSettled([
      runFull(db.pool, examId),
      runTopup(db.pool, examId),
      runCancel(db.pool, examId, 'C-004'),
      runCancel(db.pool, examId, 'C-004'),
      withdraw(db.pool, examId, victim, 'SG26' + victim.slice(-6)),
      putCentres(db.pool, examId, centres(1, 4, 24, 2, 1)),
      runFull(db.pool, examId, { replace: true }),
    ]);
    for (const r of results) expect(r.status, JSON.stringify(r)).toBe('fulfilled');
    await expectInvariants(db.pool, examId);

    // whatever the interleaving: C-004 is cancelled and empty, the withdrawn candidate has no seat, no run is left hanging
    expect(await countRows('assignments', examId)).toBeGreaterThan(0);
    expect((await db.pool.query(`select count(*)::int n from assignments where exam_id = $1 and centre_id = 'C-004'`, [examId])).rows[0].n).toBe(0);
    expect((await db.pool.query(`select count(*)::int n from assignments where exam_id = $1 and candidate_id = $2`, [examId, victim])).rows[0].n).toBe(0);
    expect((await db.pool.query(`select count(*)::int n from runs where exam_id = $1 and state in ('QUEUED','RUNNING')`, [examId])).rows[0].n).toBe(0);
    expect((await db.pool.query(`select count(*)::int n from runs where exam_id = $1 and kind = 'CANCEL_MOVE'`, [examId])).rows[0].n).toBe(1);
    // everybody active is seated once things settle (capacity is ample)
    await runTopup(db.pool, examId);
    expect((await db.pool.query(`select count(*)::int n from applicants p where exam_id = $1 and status = 'ACTIVE' and not exists (select 1 from assignments a where a.exam_id = p.exam_id and a.candidate_id = p.candidate_id)`, [examId])).rows[0].n).toBe(0);
    await expectInvariants(db.pool, examId);
  });

  it('operations of different exams never block each other', async () => {
    const [a, b] = await twinExams(120);
    const t = await withTx(db.pool, async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(7104, hashtext($1))`, [a]); // exam A is "busy"
      const t0 = Date.now();
      await runFull(db.pool, b); // another connection, another exam
      return Date.now() - t0;
    });
    expect(t).toBeLessThan(10_000);
    expect(await countRows('assignments', b)).toBe(120);
  });
});
