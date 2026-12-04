import type { ResultsEnv } from './env';
import { digestFromRows } from './store';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

/** GET /internal/exams/:examId/invariants: every check is computed from this service's own database. */
export async function resultsInvariants(env: ResultsEnv, examId: string): Promise<{ service: 'results'; checks: InvariantCheck[] }> {
  const { pool } = env;
  const now = env.clock.now(examId);
  const revs = (
    await pool.query(`select revision, status, kind, previous_revision, reason, digest, count, publish_at, published_at, lookup_ready from revisions where exam_id = $1 order by revision`, [examId])
  ).rows as Array<{
    revision: number;
    status: string;
    kind: string;
    previous_revision: number | null;
    reason: string | null;
    digest: string | null;
    count: number | null;
    publish_at: Date;
    published_at: Date | null;
    lookup_ready: boolean;
  }>;
  const published = revs.filter((r) => r.status === 'PUBLISHED' || r.status === 'SUPERSEDED');
  const checks: InvariantCheck[] = [];

  /* RES-1: numbering is gap-free, every revision after the first is explained, the live chain is linked */
  const numbers = revs.map((r) => r.revision);
  const gaps = numbers.filter((n, i) => n !== i + 1);
  const unexplained = revs.filter((r) => r.revision >= 2 && (!r.reason || r.reason.trim() === '')).map((r) => r.revision);
  const chainBroken = published.filter((r, i) => r.previous_revision !== (i === 0 ? null : published[i - 1]!.revision)).map((r) => r.revision);
  checks.push({
    id: 'RES-1',
    name: 'revision numbers are contiguous from 1 (withdrawn ones keep their number), every revision >= 2 has a reason, published revisions form one chain',
    ok: gaps.length === 0 && unexplained.length === 0 && chainBroken.length === 0,
    detail: { revisions: revs.map((r) => ({ revision: r.revision, status: r.status })), gaps, unexplained, chainBroken },
  });

  /* RES-2: immutability - recompute the digest of every published revision from its stored rows */
  const res2: Array<{ revision: number; ok: boolean; rows: number; expected: string | null; actual: string }> = [];
  for (const r of published) {
    const d = await digestFromRows(pool, examId, r.revision);
    res2.push({ revision: r.revision, ok: d.digest === r.digest && d.count === r.count, rows: d.count, expected: r.digest, actual: d.digest });
  }
  checks.push({ id: 'RES-2', name: 'every published revision still hashes to its sealed digest (rows were never changed)', ok: res2.every((x) => x.ok), detail: res2 });

  /* RES-3: merit order follows the tie-break rules, checked pairwise in SQL (independent of the domain code) */
  const res3: Array<{ revision: number; violations: number }> = [];
  for (const r of published) {
    const { rows } = await pool.query(
      `select count(*)::int as bad from (
         select m.position, m.rank, m.normalised_x100 as n, m.wrong as w, m.dob as d, m.roll_no as r, t.ts,
                lag(m.position) over o as ppos, lag(m.rank) over o as prank, lag(m.normalised_x100) over o as pn,
                lag(m.wrong) over o as pw, lag(m.dob) over o as pd, lag(m.roll_no) over o as pr, lag(t.ts) over o as pts
           from merit m
           join (select candidate_id, case when submitted_at ~ '^\\d{4}-\\d{2}-\\d{2}T' then submitted_at::timestamptz end as ts from candidates where exam_id = $1) t using (candidate_id)
          where m.exam_id = $1 and m.revision = $2
         window o as (order by m.position)
       ) x
       where (ppos is null and (position <> 1 or rank <> 1))
          or (ppos is not null and (
                position <> ppos + 1
             or pn < n
             or (pn = n and (pw > w or (pw = w and (pd > d or (pd = d and (pts > ts or (pts = ts and pr >= r)))))))
             or (not (pn = n and pw = w and pd = d) and rank <> position)
             or ((pn = n and pw = w and pd = d) and rank <> prank)))`,
      [examId, r.revision],
    );
    res3.push({ revision: r.revision, violations: rows[0].bad });
  }
  checks.push({ id: 'RES-3', name: 'merit order: normalised desc, fewer wrong, earlier dob; ties share a rank; positions strictly 1..n by submittedAt then rollNo', ok: res3.every((x) => x.violations === 0), detail: res3 });

  /* RES-4: selections respect vacancies, one post per candidate, and only posts the candidate asked for */
  const over = await pool.query(
    `select s.revision, s.post_id, count(*)::int as selected, max(p.vacancies)::int as vacancies
       from selections s join revision_posts p on p.exam_id = s.exam_id and p.revision = s.revision and p.post_id = s.post_id
      where s.exam_id = $1 group by s.revision, s.post_id having count(*) > max(p.vacancies)`,
    [examId],
  );
  const twice = await pool.query(`select revision, candidate_id from selections where exam_id = $1 group by revision, candidate_id having count(*) > 1`, [examId]);
  const unwanted = await pool.query(
    `select count(*)::int as n from selections s join candidates c on c.exam_id = s.exam_id and c.candidate_id = s.candidate_id where s.exam_id = $1 and not (s.post_id = any(c.post_prefs))`,
    [examId],
  );
  checks.push({
    id: 'RES-4',
    name: 'selected <= vacancies per post, each candidate selected at most once per revision, only into a preferred post',
    ok: over.rowCount === 0 && twice.rowCount === 0 && unwanted.rows[0].n === 0,
    detail: { overFilledPosts: over.rows, candidatesSelectedTwice: twice.rowCount, selectionsOutsidePreferences: unwanted.rows[0].n },
  });

  /* RES-5: nothing is recorded as published before its minute (and a recorded publication is never earlier than the minute) */
  const early = published.filter((r) => r.publish_at.getTime() > now.getTime() || !r.published_at || r.published_at.getTime() < r.publish_at.getTime()).map((r) => r.revision);
  const sealedFuture = revs.filter((r) => r.status === 'STAGED' && r.publish_at.getTime() > now.getTime()).map((r) => r.revision);
  checks.push({
    id: 'RES-5',
    name: 'no revision is PUBLISHED before its announced minute; staged revisions with a future minute stay sealed (reads refuse them)',
    ok: early.length === 0,
    detail: { now: now.toISOString(), publishedBeforeMinute: early, sealedUntilMinute: sealedFuture },
  });

  /* RES-6: at most one live revision, and everything recorded as published was acknowledged by lookup */
  const live = revs.filter((r) => r.status === 'PUBLISHED').map((r) => r.revision);
  const unacked = published.filter((r) => !r.lookup_ready).map((r) => r.revision);
  checks.push({ id: 'RES-6', name: 'exactly one live revision at most; every published revision was acknowledged by lookup before it was recorded', ok: live.length <= 1 && unacked.length === 0, detail: { live, unacknowledged: unacked } });

  return { service: 'results', checks };
}
