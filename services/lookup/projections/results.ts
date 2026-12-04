import type { Envelope, PayloadOf } from '@ph/contracts';
import { PermanentError, emit } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { publicDocOf } from '../resultdoc';
import { materialiseStatsSafely } from '../stats';
import type { Apply, ApplyOpts, ProjectionDeps } from './common';
import { chunked, lockRebuildShared, ms } from './common';

/**
 * Flips a revision from STAGING to READY when (and only when) its sealed header is known and exactly `count` rows are stored.
 * The conditional UPDATE is atomic: of any number of concurrent or repeated deliveries exactly one sees the revision still STAGING,
 * so exactly one emits lookup.revision_ready, in the very transaction that made the revision READY. The same transaction computes
 * the revision's statistics (once, from the rows it now holds; a replay does the same, so a rebuild reproduces them).
 */
async function markReadyIfComplete(db: Tx, deps: ProjectionDeps, examId: string, revision: number, opts: ApplyOpts): Promise<boolean> {
  const { rows } = await db.query(
    `update result_revisions set status = 'READY', ready_at = now(), updated_at = now()
      where exam_id = $1 and revision = $2 and status = 'STAGING' and count is not null and publish_at is not null and received = count
      returning revision, count, digest`,
    [examId, revision],
  );
  if (rows.length === 0) return false;
  await materialiseStatsSafely(db, examId, revision, deps.log);
  if (opts.live) await emit(db, { type: 'lookup.revision_ready', examId, payload: { revision: rows[0].revision, count: rows[0].count, digest: rows[0].digest ?? '' }, key: `revision:${revision}` });
  return true;
}

async function stage(db: Tx, deps: ProjectionDeps, env: Envelope, opts: ApplyOpts): Promise<void> {
  const p = env.payload as PayloadOf<'result.revision_staged'>;
  const publishAt = ms(p.publishAt, 'result.revision_staged publishAt');
  const { rows } = await db.query(
    `insert into result_revisions (exam_id, revision, kind, publish_at, count, digest, reason, changed_count, key_version, spec_version, norm_run_id, previous_revision)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (exam_id, revision) do update set
       kind = coalesce(result_revisions.kind, excluded.kind),
       publish_at = coalesce(result_revisions.publish_at, excluded.publish_at),
       count = coalesce(result_revisions.count, excluded.count),
       digest = coalesce(result_revisions.digest, excluded.digest),
       reason = coalesce(result_revisions.reason, excluded.reason),
       changed_count = coalesce(result_revisions.changed_count, excluded.changed_count),
       key_version = coalesce(result_revisions.key_version, excluded.key_version),
       spec_version = coalesce(result_revisions.spec_version, excluded.spec_version),
       norm_run_id = coalesce(result_revisions.norm_run_id, excluded.norm_run_id),
       previous_revision = coalesce(result_revisions.previous_revision, excluded.previous_revision),
       updated_at = now()
     returning (publish_at <> $4::timestamptz or count <> $5 or digest <> $6) as conflicting`,
    [env.examId, p.revision, p.kind, new Date(publishAt).toISOString(), p.count, p.digest, p.reason, p.changedCount, p.keyVersion, p.specVersion, p.normRunId, p.previousRevision],
  );
  // a sealed header is never overwritten (the database refuses it too); a different second header is a producer bug worth a log line
  if (rows[0]?.conflicting) throw new PermanentError(`result.revision_staged for revision ${p.revision} disagrees with the sealed header already stored`);
  await markReadyIfComplete(db, deps, env.examId, p.revision, opts);
}

async function addRows(db: Tx, deps: ProjectionDeps, env: Envelope, opts: ApplyOpts): Promise<void> {
  const p = env.payload as PayloadOf<'result.rows'>;
  if (p.items.length === 0) return;
  // rows may arrive before the header: keep a placeholder revision (never READY without its header) so nothing depends on delivery order
  await db.query(`insert into result_revisions (exam_id, revision) values ($1, $2) on conflict do nothing`, [env.examId, p.revision]);
  try {
    for (const part of chunked(p.items, 500)) {
      await db.query(
        `insert into result_rows (exam_id, revision, roll_no, candidate_id, doc)
         select $1, $2, t.roll_no, t.candidate_id, t.doc::jsonb from unnest($3::text[], $4::text[], $5::text[]) as t(roll_no, candidate_id, doc)
         on conflict do nothing`,
        [env.examId, p.revision, part.map((i) => i.rollNo), part.map((i) => i.candidateId), part.map((i) => JSON.stringify(publicDocOf(i)))],
      );
    }
  } catch (e) {
    // more distinct rows than the sealed header announced: the database refuses (READY => received = count); retrying cannot help
    if ((e as { constraint?: string }).constraint === 'result_revisions_ready_is_complete_ck') {
      throw new PermanentError(`result.rows for revision ${p.revision}: more distinct rows than the announced count of an already READY revision`);
    }
    throw e;
  }
  await markReadyIfComplete(db, deps, env.examId, p.revision, opts);
}

/** result.published is informational: it only records when the producer said it went live. Nothing is served because of it. */
async function published(db: Tx, env: Envelope): Promise<void> {
  const p = env.payload as PayloadOf<'result.published'>;
  await db.query(
    `insert into result_revisions (exam_id, revision, published_at) values ($1, $2, $3)
     on conflict (exam_id, revision) do update set published_at = least(result_revisions.published_at, excluded.published_at), updated_at = now()`,
    [env.examId, p.revision, new Date(ms(p.publishedAt, 'result.published publishedAt')).toISOString()],
  );
}

/** WITHDRAWN is absorbing (guard trigger): even a header or rows that arrive later can never make the revision visible. */
async function withdraw(db: Tx, env: Envelope): Promise<void> {
  const p = env.payload as PayloadOf<'result.revision_withdrawn'>;
  await db.query(
    `insert into result_revisions (exam_id, revision, status, withdrawn_reason) values ($1, $2, 'WITHDRAWN', $3)
     on conflict (exam_id, revision) do update set status = 'WITHDRAWN', withdrawn_reason = least(result_revisions.withdrawn_reason, excluded.withdrawn_reason), updated_at = now()`,
    [env.examId, p.revision, p.reason],
  );
}

export const applyResultEvent: Apply = async (db, deps, env, opts) => {
  await lockRebuildShared(db, env.examId, opts);
  switch (env.type) {
    case 'result.revision_staged':
      return stage(db, deps, env, opts);
    case 'result.rows':
      return addRows(db, deps, env, opts);
    case 'result.published':
      return published(db, env);
    case 'result.revision_withdrawn':
      return withdraw(db, env);
    default:
      return;
  }
};
