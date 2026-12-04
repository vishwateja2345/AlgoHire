import { conflict, errMsg, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import type { Ranked } from '@ph/domain';
import { TUNING } from './env';
import type { LedgerEvent, ResultsEnv } from './env';
import { emitAlert, loadRevision, lockExamRows } from './revisions';
import type { RevisionRow } from './revisions';
import { computeRevision } from './stage';
import { digestFromRows, insertMerit, insertPostSnapshot, insertSelections, loadRevisionPosts } from './store';
import type { MeritInput, PostSnapshot, PreviousResult } from './store';

/**
 * Scenario 18: "the merit list is deleted => rebuilt from the system's own history => matches the published one exactly".
 *
 * drop    (chaos tool, admin): deletes the merit and selection rows of the exam. The write-once triggers refuse every
 *         delete except one made by this tool, which names the exam through a transaction-local setting.
 * rebuild (admin): re-derives candidates, posts and marks FROM THE LEDGER (not from this service's own input tables),
 *         streaming the history in order. When it reaches the result.revision_staged event of a revision it computes that
 *         revision with the very same pure function staging uses (computeRevision) from exactly the inputs the history
 *         held at that point, compares the digest with the one sealed at staging time, and only if it matches restores
 *         the rows. A revision that does not match is reported and left alone: nothing wrong is ever written back.
 */

export async function dropMerit(env: ResultsEnv, examId: string, actor: string): Promise<{ examId: string; deletedMerit: number; deletedSelections: number; revisions: number[] }> {
  return withTx(env.pool, async (tx) => {
    await lockExamRows(tx, examId);
    const busy = await tx.query(`select revision, status from revisions where exam_id = $1 and (status = 'STAGING' or (status = 'STAGED' and pages_emitted < pages_total))`, [examId]);
    if (busy.rows[0]) throw conflict(`revision ${busy.rows[0].revision} is still being staged; its rows are in use`, 'STAGING_IN_PROGRESS');
    await tx.query(`select set_config('ph.row_admin', $1, true)`, [examId]);
    const s = await tx.query(`delete from selections where exam_id = $1`, [examId]);
    const m = await tx.query(`delete from merit where exam_id = $1`, [examId]);
    const revs = await tx.query(`select revision from revisions where exam_id = $1 and status in ('STAGED','PUBLISHED','SUPERSEDED') order by revision`, [examId]);
    await emitAlert(tx, examId, {
      kind: 'RESULTS_MERIT_DROPPED',
      severity: 'warning',
      subject: examId,
      message: `merit and selection rows were deleted by ${actor} (${m.rowCount} merit rows); they must be rebuilt from history before the next publication`,
      ref: { actor },
    });
    return { examId, deletedMerit: m.rowCount ?? 0, deletedSelections: s.rowCount ?? 0, revisions: revs.rows.map((r) => r.revision as number) };
  });
}

export interface RebuildItem {
  revision: number;
  status: string;
  expectedDigest: string | null;
  rebuiltDigest: string | null;
  /** the digest the ledger holds in the revision's result.revision_staged event */
  ledgerDigest: string | null;
  match: boolean;
  /** rows were (re)written */
  restored: boolean;
  rows: number | null;
  note?: string;
}
export interface RebuildReport {
  examId: string;
  revisions: RebuildItem[];
  allMatch: boolean;
  replayedEvents: number;
  ledgerPages: number;
}

interface HistCandidate {
  candidateId: string;
  rollNo: string;
  name: string;
  dob: string;
  postPrefs: string[];
  submittedAt: string;
  at: number;
}
interface HistMark {
  rollNo: string;
  shift: number;
  rawX100: number;
  normalisedX100: number;
  wrong: number;
}
interface History {
  candidates: Map<string, HistCandidate>;
  posts: Map<string, PostSnapshot & { at: number }>;
  marks: Map<string, Map<string, HistMark>>;
  previousOf: Map<number, Map<string, PreviousResult>>;
}

const TYPES = ['application.completed', 'post.defined', 'marks.published', 'result.revision_staged'];

/** Streams the ledger in order, page by page (never the whole history at once). */
async function* ledgerStream(env: ResultsEnv, examId: string, types: string[]): AsyncGenerator<{ event: LedgerEvent; page: number }> {
  let after = 0;
  let page = 0;
  for (;;) {
    const res = await env.remotes.ledgerEvents(examId, types, after, TUNING.ledgerPageEvents);
    page++;
    for (const event of res.events) yield { event, page };
    if (res.events.length < TUNING.ledgerPageEvents || res.nextAfterSeq <= after) return;
    after = res.nextAfterSeq;
  }
}

export async function rebuildMerit(env: ResultsEnv, examId: string): Promise<RebuildReport> {
  const conn = await env.pool.connect();
  const key = `results:rebuild:${examId}`;
  try {
    const got = (await conn.query(`select pg_try_advisory_lock(hashtextextended($1, 0)) as ok`, [key])).rows[0].ok as boolean;
    if (!got) throw conflict('a rebuild of this exam is already running', 'REBUILD_IN_PROGRESS');
    try {
      return await rebuildLocked(env, examId);
    } finally {
      await conn.query(`select pg_advisory_unlock(hashtextextended($1, 0))`, [key]).catch(() => undefined);
    }
  } finally {
    conn.release();
  }
}

async function rebuildLocked(env: ResultsEnv, examId: string): Promise<RebuildReport> {
  const { rows: targets } = await env.pool.query<RevisionRow>(`select * from revisions where exam_id = $1 and status in ('STAGED','PUBLISHED','SUPERSEDED') order by revision`, [examId]);
  const items = new Map<number, RebuildItem>(
    targets.map((t) => [t.revision, { revision: t.revision, status: t.status, expectedDigest: t.digest, rebuiltDigest: null, ledgerDigest: null, match: false, restored: false, rows: t.count }]),
  );
  const report: RebuildReport = { examId, revisions: [], allMatch: false, replayedEvents: 0, ledgerPages: 0 };
  if (targets.length === 0) return { ...report, allMatch: true };

  const hist: History = {
    candidates: new Map(),
    posts: new Map(),
    marks: new Map([...new Set(targets.map((t) => t.norm_run_id))].map((r) => [r, new Map()])),
    previousOf: new Map(),
  };
  const byNumber = new Map(targets.map((t) => [t.revision, t]));

  for await (const { event, page } of ledgerStream(env, examId, TYPES)) {
    report.ledgerPages = page;
    report.replayedEvents++;
    const at = Date.parse(event.occurredAt);
    switch (event.type) {
      case 'application.completed':
        // same rule as the live consumer: last write wins by event time
        for (const c of event.payload.items as Array<Omit<HistCandidate, 'at'>>) {
          const cur = hist.candidates.get(c.candidateId);
          if (!cur || cur.at <= at) hist.candidates.set(c.candidateId, { candidateId: c.candidateId, rollNo: c.rollNo, name: c.name, dob: c.dob, postPrefs: c.postPrefs, submittedAt: c.submittedAt, at });
        }
        break;
      case 'post.defined':
        for (const p of event.payload.items as PostSnapshot[]) {
          const cur = hist.posts.get(p.postId);
          if (!cur || cur.at <= at) hist.posts.set(p.postId, { postId: p.postId, deptId: p.deptId, deptName: p.deptName, title: p.title, vacancies: Math.max(0, p.vacancies), at });
        }
        break;
      case 'marks.published': {
        const run = hist.marks.get(event.payload.normRunId);
        if (!run) break; // a run no revision uses
        for (const m of event.payload.items as Array<HistMark & { candidateId: string }>) {
          run.set(m.candidateId, { rollNo: m.rollNo, shift: m.shift, rawX100: m.rawX100, normalisedX100: m.normalisedX100, wrong: m.wrong });
        }
        break;
      }
      case 'result.revision_staged': {
        const rev = byNumber.get(event.payload.revision as number);
        const item = rev && items.get(rev.revision);
        if (!rev || !item) break;
        item.ledgerDigest = event.payload.digest as string;
        await rebuildOne(env, examId, rev, item, hist);
        break;
      }
    }
  }

  for (const item of items.values()) {
    if (item.rebuiltDigest === null && !item.note) item.note = 'no result.revision_staged event for this revision was found in the ledger history (is the ledger caught up?)';
  }
  report.revisions = [...items.values()].sort((a, b) => a.revision - b.revision);
  report.allMatch = report.revisions.every((r) => r.match);
  return report;
}

async function rebuildOne(env: ResultsEnv, examId: string, rev: RevisionRow, item: RebuildItem, hist: History): Promise<void> {
  try {
    const run = hist.marks.get(rev.norm_run_id)!;
    const inputs: MeritInput[] = [];
    const missing: string[] = [];
    for (const [candidateId, m] of run) {
      const c = hist.candidates.get(candidateId);
      if (!c) {
        missing.push(candidateId);
        continue;
      }
      inputs.push({ candidateId, rollNo: c.rollNo, normalisedX100: m.normalisedX100, rawX100: m.rawX100, wrong: m.wrong, shift: m.shift, dob: c.dob, submittedAt: c.submittedAt, postPrefs: c.postPrefs });
    }
    if (missing.length) {
      item.note = `history has no application.completed for ${missing.length} marked candidate(s), e.g. ${missing.slice(0, 3).join(', ')}`;
      return;
    }
    const previous = rev.previous_revision ? (hist.previousOf.get(rev.previous_revision) ?? null) : null;
    if (rev.previous_revision && !previous) {
      item.note = `revision ${rev.previous_revision} (the one this correction replaced) could not be rebuilt first`;
      return;
    }
    const posts: PostSnapshot[] = [...hist.posts.values()].map(({ at: _at, ...p }) => p);
    const c = computeRevision(inputs, posts, previous);
    item.rebuiltDigest = c.digest;
    item.rows = c.rows.length;
    item.match = c.digest === rev.digest && c.rows.length === rev.count && (item.ledgerDigest === null || item.ledgerDigest === rev.digest);
    if (!item.match) {
      item.note = c.digest !== rev.digest ? 'recomputed digest differs from the sealed digest' : 'the ledger records a different digest for this revision than this service sealed';
      return;
    }
    // remember this revision's results so the next correction is diffed against what the history says
    const prevMap = new Map<string, PreviousResult>();
    for (const r of c.rows) prevMap.set(r.candidateId, { rank: r.rank, normalisedX100: r.normalisedX100, postId: c.selection.get(r.candidateId) ?? null });
    hist.previousOf.set(rev.revision, prevMap);
    item.restored = await restoreRows(env, examId, rev, c.rows, c.selection, posts);
  } catch (e) {
    item.match = false;
    item.note = `rebuild failed: ${errMsg(e)}`;
  }
}

/** Writes the rebuilt rows if the stored ones are missing or damaged. Returns whether anything was written. */
async function restoreRows(env: ResultsEnv, examId: string, rev: RevisionRow, rows: Array<Ranked<MeritInput>>, selection: Map<string, string>, postDefs: PostSnapshot[]): Promise<boolean> {
  const stored = await digestFromRows(env.pool, examId, rev.revision);
  if (stored.count === rev.count && stored.digest === rev.digest) return false;
  return withTx(env.pool, async (tx: Tx) => {
    await lockExamRows(tx, examId);
    const cur = await loadRevision(tx, examId, rev.revision, true);
    if (!cur || cur.digest !== rev.digest) return false;
    await tx.query(`select set_config('ph.row_admin', $1, true)`, [examId]);
    await tx.query(`delete from selections where exam_id = $1 and revision = $2`, [examId, rev.revision]);
    await tx.query(`delete from merit where exam_id = $1 and revision = $2`, [examId, rev.revision]);
    const have = (await tx.query(`select count(*)::int as n from revision_posts where exam_id = $1 and revision = $2`, [examId, rev.revision])).rows[0].n as number;
    if (have === 0) await insertPostSnapshot(tx, examId, rev.revision, postDefs);
    const sealed = await loadRevisionPosts(tx, examId, rev.revision);
    await insertMerit(tx, examId, rev.revision, rows);
    await insertSelections(tx, examId, rev.revision, rows, selection, new Map(sealed.map((p) => [p.postId, p.deptId])));
    const check = await digestFromRows(tx, examId, rev.revision);
    if (check.digest !== rev.digest || check.count !== rev.count) throw new Error('restored rows do not reproduce the sealed digest; rolled back');
    return true;
  });
}
