import type { Tx } from '@ph/kernel';
import type { Logger } from '@ph/kernel';
import type { Q } from './checksum';

/**
 * Statistics of one result revision for the public results page (GET /results/stats). Derived from result_rows and nothing else.
 *
 * UNITS. Everything is in hundredths of a mark, like `normalisedX100`: mean / sd / max / min / histogram from-to / the cut-off marks.
 * `mean` and `sd` are fractional hundredths (rounded to 4 decimals); `meanMarks` / `sdMarks` are the same figures in marks, 2 dp.
 *
 * WHICH MARKS.
 *  - top level `mean, sd, max, min` and the `histogram` describe the NORMALISED marks (the marks the merit list is ranked by);
 *  - `shifts[]` and `overall` describe the RAW marks (the inputs of the normalisation formula
 *    (raw - shift.mean) / shift.sd * overall.sd + overall.mean), per shift (`marks.shift` of each row) and over every row;
 *  - sd is the POPULATION standard deviation; the population is the rows of the revision, i.e. the eligible candidates.
 *  - histogram: fixed 5-mark (500 hundredths) buckets, half-open [from, to), aligned to multiples of 500 and contiguous over the
 *    observed range (empty buckets in between are listed with count 0), so the counts always add up to `candidates`.
 *  - cutoffs: per (deptId, postId) of the rows that carry a selection: how many were selected, the largest rank among them and the
 *    smallest normalised marks among them.
 *
 * ASSUMPTION worth knowing: the figures are exact for the normalisation only if scoring normalised over the same rows with a
 * population sd. Nothing is missing from the row docs for the definitions above; if scoring ever uses another convention, the field
 * to add is the normalisation run's own parameters on result.revision_staged (norm.completed.stats: overall and per-shift n/mean/sd).
 */
export const BUCKET_X100 = 500;
const MAX_FILLED_BUCKETS = 2_000;

export interface Moments {
  mean: number | null;
  sd: number | null;
  meanMarks: number | null;
  sdMarks: number | null;
}
export interface StatsDoc extends Moments {
  candidates: number;
  max: number | null;
  min: number | null;
  histogram: Array<{ from: number; to: number; count: number }>;
  shifts: Array<{ shift: number; n: number } & Moments>;
  overall: Moments;
  cutoffs: Array<{ deptId: string; postId: string; postTitle: string; selected: number; lastSelectedRank: number; lastSelectedNormalisedX100: number }>;
}

/** One statement, one pass over the revision's rows (the CTE is materialised once); everything else is assembled in memory. */
const STATS_SQL = `
  with r as (
    select (doc->'marks'->>'normalisedX100')::int as n,
           (doc->'marks'->>'rawX100')::int        as raw,
           (doc->'marks'->>'shift')::int          as shift,
           (doc->>'rank')::int                    as rank,
           doc->'selection'                       as sel
      from result_rows where exam_id = $1 and revision = $2
  )
  select (select count(*)::int from r) as candidates,
         (select row_to_json(t) from (select avg(n)::float8 as mean, stddev_pop(n::float8) as sd, max(n) as max, min(n) as min,
                                             avg(raw)::float8 as raw_mean, stddev_pop(raw::float8) as raw_sd from r) t) as overall,
         (select coalesce(json_agg(row_to_json(t) order by t.shift), '[]'::json)
            from (select shift, count(*)::int as n, avg(raw)::float8 as mean, stddev_pop(raw::float8) as sd from r where shift is not null group by shift) t) as shifts,
         (select coalesce(json_agg(row_to_json(t) order by t.b), '[]'::json)
            from (select floor(n / ${BUCKET_X100}.0)::int as b, count(*)::int as count from r where n is not null group by 1) t) as hist,
         (select coalesce(json_agg(row_to_json(t) order by t.dept_id, t.post_id), '[]'::json)
            from (select sel->>'deptId' as dept_id, sel->>'postId' as post_id, min(sel->>'postTitle') as post_title, count(*)::int as selected,
                         max(rank) as last_rank, min(n) as last_n
                    from r where jsonb_typeof(sel) = 'object' group by 1, 2) t) as cutoffs`;

const round4 = (v: number | null | undefined): number | null => (v === null || v === undefined ? null : Math.round(v * 1e4) / 1e4);
const moments = (mean: number | null | undefined, sd: number | null | undefined): Moments => ({
  mean: round4(mean),
  sd: round4(sd),
  meanMarks: mean === null || mean === undefined ? null : Math.round(mean) / 100,
  sdMarks: sd === null || sd === undefined ? null : Math.round(sd) / 100,
});

/** Contiguous [from, to) buckets over the observed range, empty ones included (unless the range is absurdly wide). */
export function fillHistogram(buckets: ReadonlyArray<{ b: number; count: number }>): StatsDoc['histogram'] {
  if (buckets.length === 0) return [];
  const sorted = [...buckets].sort((x, y) => x.b - y.b);
  const lo = sorted[0]!.b;
  const hi = sorted[sorted.length - 1]!.b;
  const out: StatsDoc['histogram'] = [];
  if (hi - lo > MAX_FILLED_BUCKETS) {
    for (const x of sorted) out.push({ from: x.b * BUCKET_X100, to: (x.b + 1) * BUCKET_X100, count: x.count });
    return out;
  }
  const byBucket = new Map(sorted.map((x) => [x.b, x.count]));
  for (let b = lo; b <= hi; b++) out.push({ from: b * BUCKET_X100, to: (b + 1) * BUCKET_X100, count: byBucket.get(b) ?? 0 });
  return out;
}

/** Pure: raw SQL row -> the stored / served document. */
export function assembleStats(row: any): StatsDoc {
  const o = row.overall ?? {};
  return {
    candidates: row.candidates,
    ...moments(o.mean, o.sd),
    max: o.max ?? null,
    min: o.min ?? null,
    histogram: fillHistogram(row.hist),
    shifts: (row.shifts as any[]).map((s) => ({ shift: s.shift, n: s.n, ...moments(s.mean, s.sd) })),
    overall: moments(o.raw_mean, o.raw_sd),
    cutoffs: (row.cutoffs as any[]).map((c) => ({
      deptId: c.dept_id,
      postId: c.post_id,
      postTitle: c.post_title ?? '',
      selected: c.selected,
      lastSelectedRank: c.last_rank,
      lastSelectedNormalisedX100: c.last_n,
    })),
  };
}

export async function computeStats(db: Q, examId: string, revision: number): Promise<StatsDoc> {
  return assembleStats((await db.query(STATS_SQL, [examId, revision])).rows[0]);
}

/** Computes and stores the statistics of a READY revision. Idempotent: the same rows always give the same document. */
export async function materialiseStats(db: Q, examId: string, revision: number): Promise<StatsDoc> {
  const doc = await computeStats(db, examId, revision);
  await db.query(
    `insert into result_revision_stats (exam_id, revision, candidates, stats) values ($1, $2, $3, $4::jsonb)
     on conflict (exam_id, revision) do update set candidates = excluded.candidates, stats = excluded.stats, computed_at = now()`,
    [examId, revision, doc.candidates, JSON.stringify(doc)],
  );
  return doc;
}

/**
 * Called in the transaction that makes a revision READY. The statistics are a nicety, publication is not: a failure here is rolled
 * back to a savepoint, so the revision still becomes READY (and announces itself), and the statistics are built on first request.
 */
export async function materialiseStatsSafely(db: Tx, examId: string, revision: number, log: Logger | null): Promise<void> {
  await db.query('savepoint lookup_revision_stats');
  try {
    await materialiseStats(db, examId, revision);
    await db.query('release savepoint lookup_revision_stats');
  } catch (e) {
    await db.query('rollback to savepoint lookup_revision_stats');
    log?.warn({ examId, revision, err: (e as Error).message }, 'revision statistics not materialised; they will be built on first request');
  }
}
