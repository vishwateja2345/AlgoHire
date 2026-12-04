import { randomUUID } from 'node:crypto';
import { QUEUES } from '@ph/contracts';
import { enqueue, withTx } from '@ph/kernel';
import type { Pool } from '@ph/kernel';
import type { OpDeps, Queryable, RunKind, Tx } from './common';

export interface RunRecord {
  runId: string;
  examId: string;
  kind: RunKind;
  seed: string;
  replace: boolean;
  state: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  outcome: 'APPLIED' | 'UNCHANGED' | 'REJECTED' | null;
  centreId: string | null;
  reason: string | null;
  requestedBy: string | null;
  inputDigest: string | null;
  outputDigest: string | null;
  stats: Record<string, any> | null;
  error: { status: number; code: string; message: string; details?: unknown } | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function toRun(r: any): RunRecord {
  return {
    runId: r.run_id,
    examId: r.exam_id,
    kind: r.kind,
    seed: r.seed,
    replace: r.replace,
    state: r.state,
    outcome: r.outcome,
    centreId: r.centre_id,
    reason: r.reason,
    requestedBy: r.requested_by,
    inputDigest: r.input_digest,
    outputDigest: r.output_digest,
    stats: r.stats,
    error: r.error,
    attempts: r.attempts,
    createdAt: (r.created_at as Date).toISOString(),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    durationMs: r.duration_ms,
  };
}

export interface NewRun {
  examId: string;
  kind: RunKind;
  seed: string;
  replace?: boolean;
  centreId?: string;
  reason?: string;
  requestedBy?: string;
  /** deterministic id (tests / idempotent callers); a uuid by default */
  runId?: string;
}

/**
 * Records the run and queues its job in ONE transaction (the job id is the run id, so a duplicate enqueue is
 * dropped by the outbox and a duplicate delivery by the inbox). A centre can be cancelled once: asking again
 * returns the original operation.
 */
export async function createRun(pool: Pool, deps: OpDeps, n: NewRun): Promise<{ run: RunRecord; created: boolean }> {
  return withTx(pool, async (tx) => {
    const runId = n.runId ?? randomUUID();
    const ins = await tx.query(
      `insert into runs (run_id, exam_id, kind, seed, replace, state, centre_id, reason, requested_by, created_at)
       values ($1, $2, $3, $4, $5, 'QUEUED', $6, $7, $8, $9)
       on conflict do nothing
       returning *`,
      [runId, n.examId, n.kind, n.seed, n.replace ?? false, n.centreId ?? null, n.reason ?? null, n.requestedBy ?? null, deps.clock.iso(n.examId)],
    );
    if (ins.rowCount === 0) {
      const old = await tx.query(`select * from runs where exam_id = $1 and (run_id = $2 or (kind = 'CANCEL_MOVE' and centre_id = $3))`, [n.examId, runId, n.centreId ?? null]);
      return { run: toRun(old.rows[0]), created: false };
    }
    await enqueue(tx, { queue: QUEUES.jobsAllocation, examId: n.examId, payload: { runId, kind: n.kind }, id: runId, key: runId });
    return { run: toRun(ins.rows[0]), created: true };
  });
}

export async function getRun(db: Queryable, examId: string, runId: string): Promise<RunRecord | null> {
  const { rows } = await db.query(`select * from runs where exam_id = $1 and run_id = $2`, [examId, runId]);
  return rows[0] ? toRun(rows[0]) : null;
}

export async function listRuns(db: Queryable, examId: string, limit: number, kind?: RunKind): Promise<RunRecord[]> {
  const { rows } = await db.query(`select * from runs where exam_id = $1 and ($2::text is null or kind = $2) order by created_at desc, run_id limit $3`, [examId, kind ?? null, limit]);
  return rows.map(toRun);
}

/** First step of a job: visible RUNNING state (committed on its own connection) and an attempt counter. */
export async function markRunning(db: Queryable, deps: OpDeps, examId: string, runId: string): Promise<RunRecord | null> {
  const { rows } = await db.query(
    `update runs set state = 'RUNNING', attempts = attempts + 1, started_at = coalesce(started_at, $3), touched_at = clock_timestamp()
      where run_id = $1 and exam_id = $2 and state in ('QUEUED', 'RUNNING') returning *`,
    [runId, examId, deps.clock.iso(examId)],
  );
  return rows[0] ? toRun(rows[0]) : null;
}

export interface Completion {
  outcome: 'APPLIED' | 'UNCHANGED';
  inputDigest: string;
  outputDigest: string;
  stats: Record<string, unknown>;
  durationMs: number;
}

/*
 * touched_at is REAL wall-clock time taken when the statement runs (clock_timestamp), never now(): now() is the start
 * of the transaction, and two jobs that begin in one order may take the exam lock in the other. The invariants
 * (ALLOC-2/ALLOC-6) and the stuck-run sweeper order operations by touched_at, i.e. by when they really ran.
 */
export async function completeRun(tx: Tx, deps: OpDeps, run: RunRecord, c: Completion): Promise<void> {
  await tx.query(
    `update runs set state = 'COMPLETED', outcome = $2, input_digest = $3, output_digest = $4, stats = $5::jsonb, error = null,
            finished_at = $6, duration_ms = $7, touched_at = clock_timestamp()
      where run_id = $1`,
    [run.runId, c.outcome, c.inputDigest, c.outputDigest, JSON.stringify(c.stats), deps.clock.iso(run.examId), c.durationMs],
  );
}

export async function failRun(db: Queryable, deps: OpDeps, run: Pick<RunRecord, 'runId' | 'examId'>, err: { status: number; code: string; message: string; details?: unknown }, outcome: 'REJECTED' | null, durationMs?: number): Promise<void> {
  await db.query(
    `update runs set state = 'FAILED', outcome = $2, error = $3::jsonb, finished_at = $4, duration_ms = coalesce($5, duration_ms), touched_at = clock_timestamp()
      where run_id = $1 and state <> 'COMPLETED'`,
    [run.runId, outcome, JSON.stringify(err), deps.clock.iso(run.examId), durationMs ?? null],
  );
}

/** Runs that are neither finished nor recently touched (candidates for the stuck-run sweeper). */
export async function runsOpen(db: Queryable, staleMs: number): Promise<Array<{ runId: string; examId: string; kind: RunKind }>> {
  const { rows } = await db.query(
    `select run_id, exam_id, kind from runs where state in ('QUEUED', 'RUNNING') and touched_at < now() - ($1 || ' milliseconds')::interval order by touched_at limit 10`,
    [String(staleMs)],
  );
  return rows.map((r) => ({ runId: r.run_id as string, examId: r.exam_id as string, kind: r.kind as RunKind }));
}
