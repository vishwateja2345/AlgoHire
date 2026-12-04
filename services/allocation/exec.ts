import { RETRY } from '@ph/contracts';
import { AppError, counter, errMsg, withTx } from '@ph/kernel';
import type { Logger, Pool } from '@ph/kernel';
import { lockExam } from './common';
import type { LockMode, OpDeps, Tx } from './common';
import { runCancelMove, runFull, runTopup } from './ops';
import type { OpOutcome } from './ops';
import { completeRun, createRun, failRun, getRun, markRunning, toRun } from './runs';
import type { NewRun, RunRecord } from './runs';

const runsTotal = counter('ph_allocation_runs_total', 'Allocation runs finished, by kind and outcome', ['kind', 'outcome']);

export async function runOperation(tx: Tx, deps: OpDeps, run: RunRecord): Promise<OpOutcome> {
  switch (run.kind) {
    case 'FULL':
      return runFull(tx, deps, run);
    case 'TOPUP':
      return runTopup(tx, deps, run);
    case 'CANCEL_MOVE':
      return runCancelMove(tx, deps, run);
  }
}

/**
 * The body of a job, inside one transaction: take the exam lock, re-read the run under it, execute, record the
 * result. A run that is already COMPLETED/FAILED is skipped, which makes every redelivery harmless. A business
 * error (409 "would change seats", 404 "no such centre") is stored on the run - after rolling back whatever the
 * operation had written - and is not retried; anything else rolls the whole transaction back and propagates.
 */
export async function executeInTx(tx: Tx, deps: OpDeps, examId: string, runId: string, lock: LockMode = 'block'): Promise<{ run: RunRecord | null; executed: boolean }> {
  await lockExam(tx, examId, lock);
  const row = (await tx.query(`select * from runs where run_id = $1 and exam_id = $2 for update`, [runId, examId])).rows[0];
  if (!row) return { run: null, executed: false };
  const run = toRun(row);
  if (run.state === 'COMPLETED' || run.state === 'FAILED') return { run, executed: false };

  await tx.query('savepoint allocation_op');
  try {
    const out = await runOperation(tx, deps, run);
    const timings = out.stats.timings as { totalMs?: number } | undefined;
    await completeRun(tx, deps, run, { ...out, durationMs: timings?.totalMs ?? 0 });
  } catch (e) {
    // only business refusals (4xx) are recorded on the run; anything else (bugs, invalid events, DB trouble) rolls back and is retried
    if (!(e instanceof AppError) || e.status >= 500) throw e;
    await tx.query('rollback to savepoint allocation_op');
    await failRun(tx, deps, run, { status: e.status, code: e.code, message: e.message, details: e.details }, e.code === 'ALLOCATION_WOULD_CHANGE' ? 'REJECTED' : null);
  }
  const done = await tx.query(`select * from runs where run_id = $1`, [runId]);
  return { run: toRun(done.rows[0]), executed: true };
}

/**
 * A job waits for the exam lock at most this long (a legitimate 9-lakh run takes about a minute): if the holder
 * is a zombie (a partitioned backend Postgres has not noticed yet) the job fails as transient and the broker
 * retries it with back-off instead of the message hanging unacknowledged forever.
 */
const JOB_LOCK_WAIT_MS = 5 * 60_000;

export interface JobOptions {
  attempt?: number;
  lock?: LockMode;
  log?: Logger;
}

/**
 * What the `jobs.allocation.run` consumer does. RUNNING is committed first on its own (visible progress and an
 * attempt counter); the work itself is one transaction. If the very last delivery attempt fails the run is
 * marked FAILED so it never hangs in RUNNING after the message went to the dead-letter queue.
 */
export async function runJob(pool: Pool, deps: OpDeps, examId: string, runId: string, o: JobOptions = {}): Promise<RunRecord | null> {
  const started = await markRunning(pool, deps, examId, runId);
  if (!started) return getRun(pool, examId, runId);
  try {
    const { run: done, executed } = await withTx(pool, (tx) => executeInTx(tx, deps, examId, runId, o.lock ?? { timeoutMs: JOB_LOCK_WAIT_MS }), { retries: 3 });
    if (done && executed) {
      runsTotal.inc({ kind: done.kind, outcome: done.outcome ?? 'FAILED' });
      o.log?.info({ runId, kind: done.kind, state: done.state, outcome: done.outcome, durationMs: done.durationMs, inputDigest: done.inputDigest, outputDigest: done.outputDigest }, 'allocation run finished');
    }
    return done;
  } catch (e) {
    if ((o.attempt ?? 0) + 1 >= RETRY.maxAttempts) {
      await failRun(pool, deps, { runId, examId }, { status: 500, code: 'RUN_ABANDONED', message: `gave up after ${RETRY.maxAttempts} attempts: ${errMsg(e)}` }, null).catch(() => undefined);
    }
    throw e;
  }
}

/** Queue a run and execute it right here (tests and tooling): returns the finished run. */
export async function runNow(pool: Pool, deps: OpDeps, n: NewRun, o: JobOptions = {}): Promise<RunRecord> {
  const { run } = await createRun(pool, deps, n);
  const done = await runJob(pool, deps, run.examId, run.runId, o);
  return done ?? run;
}
