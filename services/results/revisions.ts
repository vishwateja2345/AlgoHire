import { QUEUES } from '@ph/contracts';
import { AppError, conflict, emit, enqueue, notFound, unprocessable, uuidv5, withTx } from '@ph/kernel';
import type { Queryable, Tx } from '@ph/kernel';
import { REASON_INITIAL } from './env';
import type { ResultsEnv } from './env';
import { runPreflight } from './preflight';
import type { PreflightResult } from './preflight';

export type RevisionStatus = 'STAGING' | 'STAGED' | 'PUBLISHED' | 'WITHDRAWN' | 'SUPERSEDED';

export interface RevisionRow {
  exam_id: string;
  revision: number;
  kind: 'INITIAL' | 'CORRECTION';
  status: RevisionStatus;
  publish_at: Date;
  published_at: Date | null;
  norm_run_id: string;
  key_version: number;
  spec_version: number;
  count: number | null;
  digest: string | null;
  reason: string | null;
  previous_revision: number | null;
  changed_count: number;
  tie_groups: number;
  tie_candidates: number;
  lookup_ready: boolean;
  pages_total: number;
  pages_emitted: number;
  created_by: string;
  created_at: Date;
  staged_at: Date | null;
  withdrawn_at: Date | null;
  withdraw_reason: string | null;
  overdue_alerted_at: Date | null;
  idempotency_key: string | null;
  wall_created_at: Date;
  touched_at: Date;
}

export const isPublishedStatus = (s: RevisionStatus): boolean => s === 'PUBLISHED' || s === 'SUPERSEDED';

/** Visible to readers: recorded as published AND its announced minute has passed (on the exam clock). */
export const isVisible = (r: Pick<RevisionRow, 'status' | 'publish_at'>, now: Date): boolean => isPublishedStatus(r.status) && r.publish_at.getTime() <= now.getTime();

export function manifestOf(r: RevisionRow, now: Date, supersededBy: number | null = null) {
  return {
    examId: r.exam_id,
    revision: r.revision,
    kind: r.kind,
    status: r.status,
    /** the revision readers see right now (published, its minute passed, not replaced) */
    live: r.status === 'PUBLISHED' && r.publish_at.getTime() <= now.getTime(),
    visible: isVisible(r, now),
    supersededBy,
    publishAt: r.publish_at.toISOString(),
    publishedAt: r.published_at?.toISOString() ?? null,
    normRunId: r.norm_run_id,
    keyVersion: r.key_version,
    specVersion: r.spec_version,
    count: r.count,
    digest: r.digest,
    reason: r.reason ?? (r.revision === 1 ? REASON_INITIAL : null),
    previousRevision: r.previous_revision,
    changedCount: r.changed_count,
    // residual ties (same normalised marks, wrong answers and date of birth) share a rank; `position` is strictly ordered
    // by earlier submission then roll number. Reported here so nobody is surprised by it.
    ties: { groups: r.tie_groups, candidates: r.tie_candidates, rule: 'share rank (1,2,2,4); position broken by earlier submittedAt, then rollNo' },
    lookupReady: r.lookup_ready,
    staging: { pagesEmitted: r.pages_emitted, pagesTotal: r.pages_total },
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    stagedAt: r.staged_at?.toISOString() ?? null,
    withdrawnAt: r.withdrawn_at?.toISOString() ?? null,
    withdrawReason: r.withdraw_reason,
  };
}

export async function loadRevision(db: Queryable, examId: string, revision: number, forUpdate = false): Promise<RevisionRow | null> {
  const { rows } = await db.query<RevisionRow>(`select * from revisions where exam_id = $1 and revision = $2${forUpdate ? ' for update' : ''}`, [examId, revision]);
  return rows[0] ?? null;
}

export async function supersededBy(db: Queryable, examId: string, revision: number): Promise<number | null> {
  const { rows } = await db.query(
    `select min(revision)::int as n from revisions where exam_id = $1 and previous_revision = $2 and status in ('PUBLISHED','SUPERSEDED')`,
    [examId, revision],
  );
  return rows[0]?.n ?? null;
}

/** Serialises everything that writes result rows of one exam (staging, drop, rebuild). */
export async function lockExamRows(tx: Queryable, examId: string): Promise<void> {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`results:rows:${examId}`]);
}

export async function emitAlert(
  db: Queryable,
  examId: string,
  a: { kind: string; severity: 'info' | 'warning' | 'critical'; subject: string; message: string; ref?: Record<string, unknown> },
): Promise<void> {
  await emit(db, { type: 'ops.alert', examId, payload: { kind: a.kind, severity: a.severity, service: 'results', subject: a.subject, message: a.message, ref: a.ref ?? {} } });
}

export const stageJobId = (examId: string, revision: number, attempt = 0): string => uuidv5(`results.stage:${examId}:${revision}:${attempt}`);

export async function enqueueStage(db: Queryable, examId: string, revision: number, attempt = 0): Promise<void> {
  await enqueue(db, { queue: QUEUES.jobsResultsStage, examId, payload: { revision }, id: stageJobId(examId, revision, attempt) });
}

/* ------------------------------------------------------------------ requesting a revision */

export interface RequestArgs {
  examId: string;
  normRunId: string | null;
  publishAt: string;
  reason: string | null;
  actor: string;
  idempotencyKey: string | null;
}

export type RequestOutcome = { kind: 'created'; revision: RevisionRow; warnings: string[]; replayed: boolean } | { kind: 'blocked'; preflight: PreflightResult };

/**
 * Asks for a new numbered revision. The gate runs first and fails closed (nothing is written when it blocks).
 * Then, in ONE transaction under the exam's row lock: refuse while another revision is in flight, number the revision,
 * decide INITIAL vs CORRECTION, require a reason for every revision after the first, validate the announced minute,
 * insert it as STAGING and enqueue the staging job (outbox) - a crash cannot leave a revision without its job.
 */
export async function requestRevision(env: ResultsEnv, a: RequestArgs): Promise<RequestOutcome> {
  const publishAtMs = Date.parse(a.publishAt);
  if (Number.isNaN(publishAtMs)) throw unprocessable('publishAt must be an ISO-8601 timestamp', 'INVALID_PUBLISH_AT');
  if (a.idempotencyKey) {
    const { rows } = await env.pool.query<RevisionRow>(`select * from revisions where exam_id = $1 and idempotency_key = $2`, [a.examId, a.idempotencyKey]);
    if (rows[0]) return { kind: 'created', revision: rows[0], warnings: [], replayed: true };
  }

  const preflight = await runPreflight(env, a.examId, a.normRunId);
  if (!preflight.ok) return { kind: 'blocked', preflight };

  return withTx(env.pool, async (tx) => {
    await lockExamRows(tx, a.examId);
    if (a.idempotencyKey) {
      const dup = await tx.query<RevisionRow>(`select * from revisions where exam_id = $1 and idempotency_key = $2`, [a.examId, a.idempotencyKey]);
      if (dup.rows[0]) return { kind: 'created', revision: dup.rows[0], warnings: [], replayed: true } as RequestOutcome;
    }
    const inflight = await tx.query(`select revision, status from revisions where exam_id = $1 and status in ('STAGING','STAGED')`, [a.examId]);
    if (inflight.rows[0]) {
      throw conflict(`revision ${inflight.rows[0].revision} is still ${inflight.rows[0].status}: publish or withdraw it before staging another`, 'REVISION_IN_PROGRESS', {
        revision: inflight.rows[0].revision,
        status: inflight.rows[0].status,
      });
    }
    const live = (await tx.query(`select revision, norm_run_id from revisions where exam_id = $1 and status = 'PUBLISHED'`, [a.examId])).rows[0] as { revision: number; norm_run_id: string } | undefined;
    const next = (await tx.query(`select coalesce(max(revision), 0)::int + 1 as n from revisions where exam_id = $1`, [a.examId])).rows[0].n as number;
    const kind = live ? 'CORRECTION' : 'INITIAL';
    const reason = a.reason?.trim() ? a.reason.trim() : null;
    // (7) every revision after the first says why (also a first-time publication that follows a withdrawn attempt)
    if (next >= 2 && !reason) throw unprocessable('a reason is required for every revision after the first', 'REASON_REQUIRED');
    const now = env.clock.now(a.examId);
    let publishAt = new Date(publishAtMs);
    if (kind === 'INITIAL') {
      if (publishAt.getTime() < now.getTime()) throw unprocessable(`publishAt ${publishAt.toISOString()} is already past (exam clock ${now.toISOString()})`, 'PUBLISH_AT_IN_PAST');
    } else if (publishAt.getTime() < now.getTime()) {
      publishAt = now; // a correction may ask for "now": it goes live as soon as lookup holds it
    }
    const ins = await tx.query<RevisionRow>(
      `insert into revisions (exam_id, revision, kind, status, publish_at, norm_run_id, key_version, spec_version, reason, previous_revision, created_by, created_at, idempotency_key)
       select $1, $2, $3, 'STAGING', $4, $5, n.key_version, n.spec_version, $6, $7, $8, $9, $10
         from norm_runs_seen n where n.exam_id = $1 and n.norm_run_id = $5
       returning *`,
      [a.examId, next, kind, publishAt, preflight.normRunId, reason, live?.revision ?? null, a.actor, now, a.idempotencyKey],
    );
    if (!ins.rows[0]) throw conflict(`normalisation run ${preflight.normRunId} is not known to this service`, 'NORM_RUN_UNKNOWN');
    await enqueueStage(tx, a.examId, next);
    return { kind: 'created', revision: ins.rows[0], warnings: preflight.warnings, replayed: false } as RequestOutcome;
  });
}

/* ------------------------------------------------------------------ withdrawing */

export type WithdrawOutcome = { ok: true; already: boolean } | { ok: false; code: 'NOT_FOUND' | 'NOT_WITHDRAWABLE' | 'ALREADY_LIVE'; message: string };

/**
 * Withdraws a revision that has not been published. A published revision is never withdrawn (the database refuses it too):
 * it is replaced by a numbered correction. A staged revision whose minute has passed and which lookup holds is live for
 * readers already, so it counts as published and cannot be withdrawn either.
 */
export async function withdrawRevisionTx(tx: Tx, env: ResultsEnv, examId: string, revision: number, reason: string): Promise<WithdrawOutcome> {
  const r = await loadRevision(tx, examId, revision, true);
  if (!r) return { ok: false, code: 'NOT_FOUND', message: `revision ${revision} does not exist` };
  if (r.status === 'WITHDRAWN') return { ok: true, already: true };
  if (r.status !== 'STAGING' && r.status !== 'STAGED') {
    return { ok: false, code: 'NOT_WITHDRAWABLE', message: `revision ${revision} is ${r.status}: a published revision is never withdrawn, stage a numbered correction instead` };
  }
  const now = env.clock.now(examId);
  if (r.status === 'STAGED' && r.lookup_ready && r.publish_at.getTime() <= now.getTime()) {
    return { ok: false, code: 'ALREADY_LIVE', message: `revision ${revision}'s announced minute has passed and lookup serves it: stage a correction instead` };
  }
  await tx.query(`update revisions set status = 'WITHDRAWN', withdrawn_at = $3, withdraw_reason = $4, touched_at = now() where exam_id = $1 and revision = $2`, [examId, revision, now, reason]);
  await emit(tx, { type: 'result.revision_withdrawn', examId, payload: { revision, reason } });
  return { ok: true, already: false };
}

export async function withdrawRevision(env: ResultsEnv, examId: string, revision: number, reason: string): Promise<WithdrawOutcome> {
  return withTx(env.pool, (tx) => withdrawRevisionTx(tx, env, examId, revision, reason));
}

export function withdrawError(o: Extract<WithdrawOutcome, { ok: false }>): AppError {
  if (o.code === 'NOT_FOUND') return notFound(o.message);
  return conflict(o.message, o.code);
}
