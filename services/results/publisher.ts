import { buildDepartmentNotices } from '@ph/domain';
import type { PreviousSelection, SelectedCandidate } from '@ph/domain';
import { emit, errMsg, startLoop, withTx } from '@ph/kernel';
import type { Queryable, ServiceContext } from '@ph/kernel';
import { REASON_INITIAL, TUNING } from './env';
import type { ResultsEnv } from './env';
import { emitAlert, enqueueStage, loadRevision, withdrawRevisionTx } from './revisions';
import type { RevisionRow } from './revisions';
import { digestFromRows, loadRevisionPosts } from './store';

/**
 * Publication is two-phase so that the minute never depends on this service being up:
 *   1. staging (stage.ts) sealed the revision and the lookup service holds every row (lookup_ready);
 *   2. at publish_at the lookup service flips BY ITSELF (its gate is the clock, not an event).
 * This loop only RECORDS the fact, exactly once: it marks the revision PUBLISHED (only when lookup acknowledged it),
 * supersedes the previous live revision, and emits result.published plus one selection.revised per department - all in
 * one transaction, so a crash leaves either nothing or everything. If the minute passes without the lookup
 * acknowledgement it raises a critical alert and keeps waiting (lookup never serves a partial revision).
 */

const ALERT_EVERY_MS = 5 * 60_000;
/** a revision that cannot finish staging within this wall-clock time is withdrawn and a human is told */
const GIVE_UP_STAGING_MS = 30 * 60_000;

export interface PublishReport {
  published: Array<{ examId: string; revision: number }>;
  waiting: Array<{ examId: string; revision: number; reason: string }>;
}

export async function publishDue(env: ResultsEnv, only?: { examId: string }): Promise<PublishReport> {
  const report: PublishReport = { published: [], waiting: [] };
  const { rows } = await env.pool.query<RevisionRow>(`select * from revisions where status = 'STAGED' ${only ? 'and exam_id = $1' : ''} order by exam_id, revision`, only ? [only.examId] : []);
  for (const r of rows) {
    const now = env.clock.now(r.exam_id);
    if (r.publish_at.getTime() > now.getTime()) continue; // not yet: nothing to record
    if (!r.lookup_ready) {
      report.waiting.push({ examId: r.exam_id, revision: r.revision, reason: 'lookup has not acknowledged the rows' });
      await alertStuck(env, r, now, 'RESULTS_PUBLISH_OVERDUE', `revision ${r.revision}'s announced minute (${r.publish_at.toISOString()}) has passed but the lookup service has not acknowledged all rows (pages ${r.pages_emitted}/${r.pages_total}); results are NOT live until it does`);
      continue;
    }
    const outcome = await publishOne(env, r.exam_id, r.revision);
    if (outcome === 'published') report.published.push({ examId: r.exam_id, revision: r.revision });
    else if (outcome !== 'skipped') report.waiting.push({ examId: r.exam_id, revision: r.revision, reason: outcome });
  }
  return report;
}

/** Raises (at most every 5 exam-minutes per revision) a critical alert for a revision that is due but cannot be recorded. */
async function alertStuck(env: ResultsEnv, r: RevisionRow, now: Date, kind: string, message: string): Promise<void> {
  await withTx(env.pool, async (tx) => {
    const upd = await tx.query(
      `update revisions set overdue_alerted_at = $3
        where exam_id = $1 and revision = $2 and status = 'STAGED' and (overdue_alerted_at is null or overdue_alerted_at <= $3::timestamptz - ($4 || ' milliseconds')::interval)`,
      [r.exam_id, r.revision, now, String(ALERT_EVERY_MS)],
    );
    if (upd.rowCount === 1) await emitAlert(tx, r.exam_id, { kind, severity: 'critical', subject: `revision ${r.revision}`, message, ref: { revision: r.revision, publishAt: r.publish_at.toISOString() } });
  });
}

/** Rows must still be exactly what was sealed before anything is told to departments (a dropped or damaged merit list is rebuilt first). */
async function verifySealedRows(env: ResultsEnv, r: RevisionRow): Promise<string | null> {
  const own = await digestFromRows(env.pool, r.exam_id, r.revision);
  if (own.count !== r.count || own.digest !== r.digest) {
    return `rows of revision ${r.revision} no longer match the sealed digest (${own.count} rows, digest ${own.digest.slice(0, 12)}… vs ${r.count}, ${r.digest?.slice(0, 12)}…): run POST /results/merit/rebuild`;
  }
  if (r.previous_revision) {
    const prev = await loadRevision(env.pool, r.exam_id, r.previous_revision);
    const n = (await env.pool.query(`select count(*)::int as n from merit where exam_id = $1 and revision = $2`, [r.exam_id, r.previous_revision])).rows[0].n as number;
    if (!prev || n !== prev.count) return `rows of the previous revision ${r.previous_revision} are missing (${n} of ${prev?.count}): run POST /results/merit/rebuild`;
  }
  // a department must never be told "your selected list" with a selected candidate silently missing from it
  const nameless = (
    await env.pool.query(
      `select count(*)::int as n from selections s left join candidates c on c.exam_id = s.exam_id and c.candidate_id = s.candidate_id
        where s.exam_id = $1 and s.revision = $2 and c.candidate_id is null`,
      [r.exam_id, r.revision],
    )
  ).rows[0].n as number;
  if (nameless > 0) return `application data (name) is missing for ${nameless} selected candidate(s) of revision ${r.revision}: department notices cannot be built until it is restored`;
  return null;
}

export async function publishOne(env: ResultsEnv, examId: string, revision: number): Promise<'published' | 'skipped' | string> {
  const r0 = await loadRevision(env.pool, examId, revision);
  if (!r0 || r0.status !== 'STAGED' || !r0.lookup_ready) return 'skipped';
  const broken = await verifySealedRows(env, r0);
  if (broken) {
    await alertStuck(env, r0, env.clock.now(examId), 'RESULTS_ROWS_DAMAGED', broken);
    return broken;
  }
  return withTx(env.pool, async (tx) => {
    const r = await loadRevision(tx, examId, revision, true);
    const now = env.clock.now(examId);
    if (!r || r.status !== 'STAGED' || !r.lookup_ready || r.publish_at.getTime() > now.getTime()) return 'skipped';
    // the live revision becomes SUPERSEDED first (one live revision per exam is a unique index), then this one goes live
    await tx.query(`update revisions set status = 'SUPERSEDED', touched_at = now() where exam_id = $1 and status = 'PUBLISHED'`, [examId]);
    const upd = await tx.query(`update revisions set status = 'PUBLISHED', published_at = $3, touched_at = now() where exam_id = $1 and revision = $2 and status = 'STAGED'`, [examId, revision, now]);
    if (upd.rowCount !== 1) return 'skipped';
    const reason = r.reason ?? REASON_INITIAL;
    const publishedAt = now.toISOString();
    await emit(tx, {
      type: 'result.published',
      examId,
      payload: { revision, kind: r.kind, publishAt: r.publish_at.toISOString(), publishedAt, count: r.count!, digest: r.digest!, reason, changedCount: r.changed_count },
    });
    await announceSelections(tx, r, reason, publishedAt);
    return 'published';
  });
}

/** One selection.revised per department that owns a post: its selected candidates in merit order and the delta against the previous live revision. */
export async function announceSelections(tx: Queryable, r: RevisionRow, reason: string, publishedAt: string): Promise<number> {
  const posts = await loadRevisionPosts(tx, r.exam_id, r.revision);
  const selected = (
    await tx.query(
      `select s.post_id, m.candidate_id, m.roll_no, c.name, m.rank, m.position, m.normalised_x100
         from selections s
         join merit m on m.exam_id = s.exam_id and m.revision = s.revision and m.candidate_id = s.candidate_id
         join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
        where s.exam_id = $1 and s.revision = $2`,
      [r.exam_id, r.revision],
    )
  ).rows.map(
    (x): SelectedCandidate => ({ candidateId: x.candidate_id, rollNo: x.roll_no, name: x.name, rank: x.rank, position: x.position, normalisedX100: x.normalised_x100, postId: x.post_id }),
  );
  const previous = r.previous_revision
    ? (
        await tx.query(
          `select s.post_id, m.candidate_id, m.roll_no from selections s join merit m on m.exam_id = s.exam_id and m.revision = s.revision and m.candidate_id = s.candidate_id
            where s.exam_id = $1 and s.revision = $2`,
          [r.exam_id, r.previous_revision],
        )
      ).rows.map((x): PreviousSelection => ({ candidateId: x.candidate_id, rollNo: x.roll_no, postId: x.post_id }))
    : null;
  const notices = buildDepartmentNotices(posts, selected, previous);
  for (const n of notices) {
    await emit(tx, {
      type: 'selection.revised',
      examId: r.exam_id,
      key: n.deptId,
      payload: { revision: r.revision, deptId: n.deptId, kind: r.kind === 'INITIAL' ? 'INITIAL' : 'REVISION', reason, digest: n.digest, publishedAt, posts: n.posts },
    });
  }
  return notices.length;
}

/**
 * Watchdog for lost or crashed staging jobs (wall-clock, because broker trouble is not exam time): a revision that makes no
 * progress gets its job re-enqueued (the job resumes where it stopped); one that cannot finish staging for 30 minutes is
 * withdrawn and a human is told.
 */
export async function restartStalled(env: ResultsEnv): Promise<number> {
  const { rows } = await env.pool.query<RevisionRow & { stalled_ms: number; age_ms: number }>(
    `select *, extract(epoch from (now() - touched_at)) * 1000 as stalled_ms, extract(epoch from (now() - wall_created_at)) * 1000 as age_ms
       from revisions
      where (status = 'STAGING' or (status = 'STAGED' and pages_emitted < pages_total)) and touched_at < now() - ($1 || ' seconds')::interval`,
    [String(TUNING.watchdogStallSec)],
  );
  let n = 0;
  for (const r of rows) {
    if (r.status === 'STAGING' && Number(r.age_ms) > GIVE_UP_STAGING_MS) {
      await withTx(env.pool, async (tx) => {
        const w = await withdrawRevisionTx(tx, env, r.exam_id, r.revision, 'staging did not complete within 30 minutes (the publication gate or its inputs never became ready)');
        if (w.ok && !w.already) {
          await emitAlert(tx, r.exam_id, { kind: 'RESULTS_STAGING_WITHDRAWN', severity: 'critical', subject: `revision ${r.revision}`, message: `revision ${r.revision} was withdrawn: staging did not complete within 30 minutes`, ref: { revision: r.revision } });
        }
      });
      continue;
    }
    await withTx(env.pool, async (tx) => {
      // bucket the job id by stall period so a lost job is re-sent at most once per period, never flooded
      const bucket = Math.floor(Date.now() / (TUNING.watchdogStallSec * 1000));
      const upd = await tx.query(`update revisions set touched_at = now() where exam_id = $1 and revision = $2 and status in ('STAGING','STAGED')`, [r.exam_id, r.revision]);
      if (upd.rowCount === 1) await enqueueStage(tx, r.exam_id, r.revision, bucket);
    });
    n++;
  }
  return n;
}

export async function publisherTick(env: ResultsEnv): Promise<void> {
  await publishDue(env);
  await restartStalled(env);
}

export function startPublisher(ctx: ServiceContext, env: ResultsEnv): { stop: () => void } {
  return startLoop(
    ctx,
    'results-publisher',
    1_000,
    async () => {
      try {
        await publisherTick(env);
      } catch (e) {
        ctx.log.warn({ err: errMsg(e) }, 'publisher tick failed');
      }
    },
    { exclusive: true },
  );
}
