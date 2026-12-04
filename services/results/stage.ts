import { MeritDigest, meritTuple, rankMerit, resultChanged, selectByMerit } from '@ph/domain';
import type { Ranked } from '@ph/domain';
import { TransientError, emit, withTx } from '@ph/kernel';
import type { Queryable, Tx } from '@ph/kernel';
import { REASON_INITIAL, TUNING } from './env';
import type { ResultsEnv } from './env';
import { runPreflight } from './preflight';
import type { PreflightResult } from './preflight';
import { emitAlert, isPublishedStatus, loadRevision, lockExamRows, withdrawRevisionTx } from './revisions';
import type { RevisionRow } from './revisions';
import { insertMerit, insertPostSnapshot, insertSelections, loadInputs, loadPosts, loadPrevious, refreshInputStatistics } from './store';
import type { MeritInput, PostSnapshot, PreviousResult } from './store';

/**
 * The staging job (jobs.results.stage): turns marks + candidates + posts into a sealed, numbered revision.
 *
 *   phase 1  gate again (fail closed) -> compute in memory -> ONE transaction stores posts snapshot, merit, selections,
 *            seals (count, digest, tie report, changed count) and emits result.revision_staged
 *   phase 2  announces the rows as result.rows pages (<= 500 rows), a few pages per transaction; progress is stored in
 *            the revision (pages_emitted) in the same transaction as the events, so a crash resumes exactly where it stopped
 *
 * Idempotent and resumable by construction: every step is decided by database state, a second runner is excluded by an
 * advisory lock, a redelivered job finds the work done and exits. Nothing is visible to readers until the announced
 * minute no matter how far this got: the lookup service holds staged rows sealed.
 */

export interface Computed {
  rows: Array<Ranked<MeritInput>>;
  selection: Map<string, string>;
  tieGroups: number;
  tieCandidates: number;
  digest: string;
  changedCount: number;
}

/**
 * THE computation, shared verbatim by staging and by the rebuild-from-history (so "same pure functions" is literally true):
 * rank (competition ranks, strict positions) -> select into posts -> digest -> count candidates whose result changed.
 */
export function computeRevision(inputs: readonly MeritInput[], posts: ReadonlyArray<Pick<PostSnapshot, 'postId' | 'vacancies'>>, previous: ReadonlyMap<string, PreviousResult> | null): Computed {
  const ranked = rankMerit(inputs);
  const selection = selectByMerit(
    ranked.rows.map((r) => ({ candidateId: r.candidateId, position: r.position, postPrefs: r.postPrefs })),
    posts,
  );
  const digest = new MeritDigest();
  let changedCount = 0;
  for (const r of ranked.rows) {
    const post = selection.get(r.candidateId) ?? null;
    digest.add(meritTuple(r, post));
    if (previous && resultChanged(previous.get(r.candidateId), { rank: r.rank, normalisedX100: r.normalisedX100, postId: post })) changedCount++;
  }
  return { rows: ranked.rows, selection, tieGroups: ranked.tieGroups, tieCandidates: ranked.tieCandidates, digest: digest.hex(), changedCount };
}

export type StageOutcome = 'staged' | 'announced' | 'withdrawn' | 'nothing-to-do';

export async function runStageJob(env: ResultsEnv, examId: string, revision: number): Promise<StageOutcome> {
  const conn = await env.pool.connect();
  const key = `results:stage:${examId}:${revision}`;
  try {
    const got = (await conn.query(`select pg_try_advisory_lock(hashtextextended($1, 0)) as ok`, [key])).rows[0].ok as boolean;
    if (!got) throw new TransientError(`another worker is staging revision ${revision}`);
    try {
      return await stageLocked(env, examId, revision);
    } finally {
      await conn.query(`select pg_advisory_unlock(hashtextextended($1, 0))`, [key]).catch(() => undefined);
    }
  } finally {
    conn.release();
  }
}

async function stageLocked(env: ResultsEnv, examId: string, revision: number): Promise<StageOutcome> {
  const rev = await loadRevision(env.pool, examId, revision);
  if (!rev || rev.status === 'WITHDRAWN' || isPublishedStatus(rev.status)) return 'nothing-to-do';
  let outcome: StageOutcome = 'announced';
  if (rev.status === 'STAGING') {
    const pre = await runPreflight(env, examId, rev.norm_run_id);
    if (!pre.ok) {
      if (pre.transientOnly) throw new TransientError(`staging revision ${revision} waits for: ${pre.blockers.join(' | ')}`);
      await withdrawStaging(env, examId, revision, `the publication gate failed at staging time: ${pre.blockers.join(' | ')}`, pre);
      return 'withdrawn';
    }
    const stored = await computeAndStore(env, examId, rev);
    if (stored === 'withdrawn') return 'withdrawn';
    outcome = 'staged';
  }
  await emitPages(env, examId, revision);
  return outcome;
}

async function withdrawStaging(env: ResultsEnv, examId: string, revision: number, reason: string, pre?: PreflightResult): Promise<void> {
  await withTx(env.pool, async (tx) => {
    const w = await withdrawRevisionTx(tx, env, examId, revision, reason.slice(0, 1_000));
    if (w.ok && !w.already) {
      await emitAlert(tx, examId, {
        kind: 'RESULTS_STAGING_WITHDRAWN',
        severity: 'critical',
        subject: `revision ${revision}`,
        message: `revision ${revision} was withdrawn instead of staged: ${reason}`.slice(0, 1_000),
        ref: { revision, blockers: pre?.blockers ?? [] },
      });
    }
  });
}

async function computeAndStore(env: ResultsEnv, examId: string, rev: RevisionRow): Promise<'staged' | 'withdrawn'> {
  const revision = rev.revision;
  await refreshInputStatistics(env.pool);
  // one consistent snapshot of every input
  const snap = await withTx(
    env.pool,
    async (tx) => {
      const run = (await tx.query(`select eligible from norm_runs_seen where exam_id = $1 and norm_run_id = $2`, [examId, rev.norm_run_id])).rows[0] as { eligible: number } | undefined;
      const inputs = await loadInputs(tx, examId, rev.norm_run_id);
      const posts = await loadPosts(tx, examId);
      const previous = rev.previous_revision ? await loadPrevious(tx, examId, rev.previous_revision) : null;
      const prevRow = rev.previous_revision ? await loadRevision(tx, examId, rev.previous_revision) : null;
      return { run, inputs, posts, previous, prevRow };
    },
    { isolation: 'REPEATABLE READ' },
  );
  if (!snap.run || snap.inputs.length !== snap.run.eligible) {
    throw new TransientError(`marks of run ${rev.norm_run_id}: ${snap.inputs.length} loaded, ${snap.run?.eligible ?? '?'} announced`);
  }
  if (rev.previous_revision && (!snap.prevRow || !snap.previous || snap.previous.size !== snap.prevRow.count)) {
    await withdrawStaging(env, examId, rev.revision, `the rows of revision ${rev.previous_revision} are missing (merit list dropped?): run POST /results/merit/rebuild, then request the correction again`);
    return 'withdrawn';
  }

  const c = computeRevision(snap.inputs, snap.posts, snap.previous);
  if (rev.kind === 'CORRECTION' && snap.prevRow && c.digest === snap.prevRow.digest) {
    await withdrawStaging(env, examId, rev.revision, `no change: the recomputed merit list and selections are identical to revision ${rev.previous_revision} (digest ${c.digest.slice(0, 12)}…)`);
    return 'withdrawn';
  }

  const deptOfPost = new Map(snap.posts.map((p) => [p.postId, p.deptId]));
  const now = env.clock.now(examId);
  return withTx(env.pool, async (tx) => {
    await lockExamRows(tx, examId);
    const cur = await loadRevision(tx, examId, revision, true);
    if (!cur || cur.status !== 'STAGING') return 'withdrawn'; // withdrawn while we were computing: store nothing
    await insertPostSnapshot(tx, examId, revision, snap.posts);
    await insertMerit(tx, examId, revision, c.rows);
    await insertSelections(tx, examId, revision, c.rows, c.selection, deptOfPost);
    const pagesTotal = Math.ceil(c.rows.length / TUNING.pageRows);
    await tx.query(
      `update revisions set status = 'STAGED', count = $3, digest = $4, changed_count = $5, tie_groups = $6, tie_candidates = $7,
              pages_total = $8, staged_at = $9, touched_at = now() where exam_id = $1 and revision = $2 and status = 'STAGING'`,
      [examId, revision, c.rows.length, c.digest, c.changedCount, c.tieGroups, c.tieCandidates, pagesTotal, now],
    );
    await emit(tx, {
      type: 'result.revision_staged',
      examId,
      payload: {
        revision,
        previousRevision: cur.previous_revision,
        kind: cur.kind,
        publishAt: cur.publish_at.toISOString(),
        normRunId: cur.norm_run_id,
        keyVersion: cur.key_version,
        specVersion: cur.spec_version,
        count: c.rows.length,
        digest: c.digest,
        reason: cur.reason ?? REASON_INITIAL,
        changedCount: c.changedCount,
      },
    });
    return 'staged';
  });
}

/* ------------------------------------------------------------------ phase 2: result.rows pages */

interface PageRow {
  position: number;
  rank: number;
  candidate_id: string;
  roll_no: string;
  normalised_x100: number;
  raw_x100: number;
  wrong: number;
  shift: number;
  name: string;
  correct: number;
  blank: number;
  sheet_id: string;
  image_key: string;
  key_version: number;
  spec_version: number;
  explain: unknown;
  dept_id: string | null;
  post_id: string | null;
  post_title: string | null;
  had_prev: boolean;
  prev_rank: number | null;
  prev_normalised_x100: number | null;
  prev_dept_id: string | null;
  prev_post_id: string | null;
  prev_post_title: string | null;
}

/** One page of a staged revision as contract rows. `change` is non-null exactly for candidates whose result differs from the previous revision. */
export async function loadPage(db: Queryable, rev: RevisionRow, page: number): Promise<unknown[]> {
  const lo = (page - 1) * TUNING.pageRows;
  const hi = page * TUNING.pageRows;
  const { rows } = await db.query<PageRow>(
    `select m.position, m.rank, m.candidate_id, m.roll_no, m.normalised_x100, m.raw_x100, m.wrong, m.shift, c.name,
            mi.correct, mi.blank, mi.sheet_id, mi.image_key, mi.key_version, mi.spec_version, mi.explain,
            s.dept_id, s.post_id, rp.title as post_title,
            (pm.candidate_id is not null) as had_prev, pm.rank as prev_rank, pm.normalised_x100 as prev_normalised_x100,
            ps.dept_id as prev_dept_id, ps.post_id as prev_post_id, rpp.title as prev_post_title
       from merit m
       join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
       join marks_in mi on mi.exam_id = m.exam_id and mi.norm_run_id = $3 and mi.candidate_id = m.candidate_id
       left join selections s on s.exam_id = m.exam_id and s.revision = m.revision and s.candidate_id = m.candidate_id
       left join revision_posts rp on rp.exam_id = s.exam_id and rp.revision = s.revision and rp.post_id = s.post_id
       left join merit pm on pm.exam_id = m.exam_id and pm.revision = $4::int and pm.candidate_id = m.candidate_id
       left join selections ps on ps.exam_id = pm.exam_id and ps.revision = pm.revision and ps.candidate_id = pm.candidate_id
       left join revision_posts rpp on rpp.exam_id = ps.exam_id and rpp.revision = ps.revision and rpp.post_id = ps.post_id
      where m.exam_id = $1 and m.revision = $2 and m.position > $5 and m.position <= $6
      order by m.position`,
    [rev.exam_id, rev.revision, rev.norm_run_id, rev.previous_revision, lo, hi],
  );
  const expected = Math.min(hi, rev.count ?? 0) - lo;
  if (rows.length !== expected) throw new Error(`page ${page} of revision ${rev.revision} has ${rows.length} rows, expected ${expected} (rows or marks missing)`);
  return rows.map((r) => {
    const postId = r.post_id;
    const changed = rev.previous_revision !== null && (!r.had_prev || r.prev_rank !== r.rank || r.prev_normalised_x100 !== r.normalised_x100 || r.prev_post_id !== postId);
    return {
      candidateId: r.candidate_id,
      rollNo: r.roll_no,
      name: r.name,
      shift: r.shift,
      rank: r.rank,
      position: r.position,
      normalisedX100: r.normalised_x100,
      rawX100: r.raw_x100,
      correct: r.correct,
      wrong: r.wrong,
      blank: r.blank,
      sheetId: r.sheet_id,
      imageKey: r.image_key,
      keyVersion: r.key_version,
      specVersion: r.spec_version,
      selection: postId ? { deptId: r.dept_id!, postId, postTitle: r.post_title ?? '' } : null,
      change: changed
        ? {
            prevRevision: rev.previous_revision!,
            prevRank: r.had_prev ? r.prev_rank : null,
            prevNormalisedX100: r.had_prev ? r.prev_normalised_x100 : null,
            prevSelection: r.prev_post_id ? { deptId: r.prev_dept_id!, postId: r.prev_post_id, postTitle: r.prev_post_title ?? '' } : null,
          }
        : null,
      explain: r.explain ?? null,
    };
  });
}

/** Emits the pages not yet announced, a few per transaction; progress and events commit together. */
export async function emitPages(env: ResultsEnv, examId: string, revision: number): Promise<number> {
  let emitted = 0;
  for (;;) {
    const more = await withTx(env.pool, async (tx: Tx) => {
      const r = await loadRevision(tx, examId, revision, true);
      if (!r || r.status !== 'STAGED' || r.pages_emitted >= r.pages_total) return false;
      const from = r.pages_emitted + 1;
      const to = Math.min(r.pages_total, r.pages_emitted + TUNING.pagesPerTx);
      for (let page = from; page <= to; page++) {
        const items = await loadPage(tx, r, page);
        await emit(tx, { type: 'result.rows', examId, payload: { revision, page, items: items as never } });
      }
      await tx.query(`update revisions set pages_emitted = $3, touched_at = now() where exam_id = $1 and revision = $2`, [examId, revision, to]);
      emitted += to - from + 1;
      return to < r.pages_total;
    });
    if (!more) return emitted;
  }
}
