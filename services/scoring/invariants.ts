import type { Queryable } from '@ph/kernel';
import { makeNormaliser, resolveStats, scoreSheet, sumsFromJson } from '@ph/domain';
import type { NormSpec, ShiftSums } from '@ph/domain';
import { keyCache, loadExam } from './db';
import type { RunStats } from './explain';

export interface InvariantCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

const SAMPLE = 200;
const PUBLISHED_ITEMS = 10_000;

/** Self-check of the scoring database, asserted by the scenario runner (ids are stable). */
export async function scoringInvariants(db: Queryable, examId: string, sample = SAMPLE): Promise<{ service: 'scoring'; checks: InvariantCheck[] }> {
  const q = async (text: string, params: unknown[] = [examId]) => (await db.query(text, params)).rows;
  const checks: InvariantCheck[] = [];

  // SCORE-1 a sheet is never scored twice: no (sheet, key version) twice, and never more scores than sheets x versions
  const [dup] = await q(`select count(*)::int as n from (select sheet_id, key_version from scores where exam_id = $1 group by 1, 2 having count(*) > 1) d`);
  const [vol] = await q(
    `select (select count(*) from scores where exam_id = $1)::int as scores,
            (select count(*) from sheets where exam_id = $1 and content_rev > 0)::int as sheets,
            (select count(*) from key_sets where exam_id = $1)::int as versions`,
  );
  checks.push({
    id: 'SCORE-1',
    name: 'no sheet is scored twice for a key version (PK) and scores <= sheets x key versions',
    ok: dup.n === 0 && vol.scores <= vol.sheets * vol.versions,
    detail: { duplicates: dup.n, scores: vol.scores, sheets: vol.sheets, keyVersions: vol.versions },
  });

  // SCORE-2 every mark traces to its sheet image (key + sha256), key version, spec version and norm run
  const [traceNorm] = await q(
    `select count(*)::int as bad from norm_marks m
       left join sheet_revisions r on r.exam_id = m.exam_id and r.sheet_id = m.sheet_id and r.rev = m.sheet_rev
       left join key_sets k on k.exam_id = m.exam_id and k.version = m.key_version
       left join norm_specs sp on sp.exam_id = m.exam_id and sp.version = m.spec_version
       left join norm_runs nr on nr.norm_run_id = m.norm_run_id
      where m.exam_id = $1 and (coalesce(r.image_key, '') = '' or coalesce(r.image_sha256, '') = '' or k.version is null or sp.version is null or nr.norm_run_id is null
                                or nr.key_version <> m.key_version or nr.spec_version <> m.spec_version)`,
  );
  const [traceScore] = await q(
    `select count(*)::int as bad from scores c
       left join sheet_revisions r on r.exam_id = c.exam_id and r.sheet_id = c.sheet_id and r.rev = c.sheet_rev
      where c.exam_id = $1 and (coalesce(r.image_key, '') = '' or coalesce(r.image_sha256, '') = '')`,
  );
  checks.push({
    id: 'SCORE-2',
    name: 'every score and normalised mark names its sheet image (key + sha256), key version, spec version and norm run',
    ok: traceNorm.bad === 0 && traceScore.bad === 0,
    detail: { untracedNormMarks: traceNorm.bad, untracedScores: traceScore.bad },
  });

  // SCORE-3 for every finished re-score run, every eligible sheet has a current score at that key version
  const missing = await q(
    `select r.key_version, count(*)::int as missing
       from rescore_runs r join sheets s on s.exam_id = r.exam_id and s.scorable and s.response_error is null
      where r.exam_id = $1 and r.state in ('SCORED', 'DONE')
        and not exists (select 1 from scores c where c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = r.key_version and c.sheet_rev = s.content_rev)
      group by r.key_version order by r.key_version`,
  );
  const [runs] = await q(`select count(*) filter (where state in ('SCORED', 'DONE'))::int as finished, count(*) filter (where state = 'RUNNING')::int as running from rescore_runs where exam_id = $1`);
  checks.push({
    id: 'SCORE-3',
    name: 'for each finished re-score run every eligible sheet has a score at that key version',
    ok: missing.length === 0,
    detail: { finishedRuns: runs.finished, runningRuns: runs.running, versionsWithMissingScores: missing },
  });

  // SCORE-4 recompute marks from the stored inputs with the domain functions: raw from responses + key, normalised from raw + stats + spec
  const [cnt] = await q(`select count(*)::int as n from norm_marks where exam_id = $1`);
  const pct = cnt.n <= 4 * sample ? 100 : Math.min(100, Math.max(0.01, (sample * 4 * 100) / cnt.n));
  const sampled = await q(
    `select m.*, r.stats, r.spec_version as run_spec, sp.spec, rev.responses
       from norm_marks m tablesample bernoulli (${pct})
       join norm_runs r on r.norm_run_id = m.norm_run_id
       join norm_specs sp on sp.exam_id = r.exam_id and sp.version = r.spec_version
       join sheet_revisions rev on rev.exam_id = m.exam_id and rev.sheet_id = m.sheet_id and rev.rev = m.sheet_rev
      where m.exam_id = $1 and r.computed_at is not null order by random() limit ${sample}`,
  );
  const exam = await loadExam(db, examId);
  const fnCache = new Map<string, (raw: number) => number>();
  let rawBad = 0;
  let normBad = 0;
  const examples: unknown[] = [];
  for (const m of sampled) {
    const key = (await keyCache.get(db, examId, m.key_version))?.get(m.shift);
    const raw = key ? scoreSheet(m.responses, key, exam.marking).rawX100 : null;
    if (raw !== m.raw_x100) {
      rawBad++;
      if (examples.length < 3) examples.push({ sheetId: m.sheet_id, normRunId: m.norm_run_id, stored: m.raw_x100, recomputed: raw });
    }
    const ck = `${m.norm_run_id}:${m.shift}`;
    let fn = fnCache.get(ck);
    if (!fn) {
      const st = m.stats as RunStats;
      const byShift: Record<string, ShiftSums> = Object.fromEntries(Object.entries(st.shifts).map(([k, v]) => [k, sumsFromJson(v)]));
      const spec = m.spec as NormSpec;
      const resolved = resolveStats(byShift, spec);
      fn = makeNormaliser(resolved.shifts[String(m.shift)]!, resolved.overall, spec.rounding);
      fnCache.set(ck, fn);
    }
    if (fn(m.raw_x100) !== m.normalised_x100) {
      normBad++;
      if (examples.length < 3) examples.push({ sheetId: m.sheet_id, normRunId: m.norm_run_id, stored: m.normalised_x100, recomputed: fn(m.raw_x100) });
    }
  }
  // and the stored statistics of recent runs equal what the stored marks add up to
  const statRuns = await q(`select norm_run_id, stats from norm_runs where exam_id = $1 and computed_at is not null order by run_seq desc limit 3`);
  let statsBad = 0;
  for (const r of statRuns) {
    const agg = await db.query(`select shift, count(*)::int as n, sum(raw_x100)::text as sum, sum(raw_x100::bigint * raw_x100::bigint)::text as sumsq from norm_marks where norm_run_id = $1 group by shift`, [r.norm_run_id]);
    const st = r.stats as RunStats;
    const same = agg.rows.length === Object.keys(st.shifts).length && agg.rows.every((a) => st.shifts[String(a.shift)]?.n === a.n && st.shifts[String(a.shift)]?.sum === a.sum && st.shifts[String(a.shift)]?.sumSq === a.sumsq);
    if (!same) statsBad++;
  }
  checks.push({
    id: 'SCORE-4',
    name: `recomputing ${sampled.length} sampled norm marks (raw from responses + key; normalised from stored statistics + spec) reproduces them, and stored statistics equal their marks`,
    ok: rawBad === 0 && normBad === 0 && statsBad === 0,
    detail: { sampled: sampled.length, totalMarks: cnt.n, rawMismatches: rawBad, normalisedMismatches: normBad, runsWithWrongStats: statsBad, examples },
  });

  // SCORE-5 every marks.published item is a stored norm mark with the same values and trace, and appears once.
  // The event bodies are big (<= 500 sheets each): the routing key (not the body) selects them and each body is unpacked ONCE
  // (materialised CTEs; unpacking it for every item took minutes and made this endpoint time out). The newest items are compared.
  const [pub] = await q(
    `with ev as materialized (
       select body->'payload'->>'normRunId' as norm_run_id, body->'payload'->'items' as items
         from (select body from outbox where routing_key like 'marks.published.v%' and body->>'examId' = $1 order by seq desc limit 400) ob
     ), it as materialized (
       select ev.norm_run_id, i from ev cross join lateral jsonb_array_elements(ev.items) i limit ${PUBLISHED_ITEMS}
     )
     select count(*)::int as items, (select count(*)::int from ev) as events,
            count(*) filter (where nm.sheet_id is null)::int as missing,
            count(*) filter (where nm.sheet_id is not null and (nm.raw_x100 <> (it.i->>'rawX100')::int or nm.normalised_x100 <> (it.i->>'normalisedX100')::int
                                                              or r.image_key <> it.i->>'imageKey' or r.image_sha256 <> it.i->>'imageSha256'))::int as differing,
            count(distinct it.norm_run_id || ':' || (it.i->>'sheetId'))::int as distinct_items
       from it
       left join norm_marks nm on nm.norm_run_id = it.norm_run_id and nm.sheet_id = it.i->>'sheetId'
       left join sheet_revisions r on r.exam_id = nm.exam_id and r.sheet_id = nm.sheet_id and r.rev = nm.sheet_rev`,
  );
  checks.push({
    id: 'SCORE-5',
    name: 'every marks.published item is a stored norm mark (same marks and trace) and is published once',
    ok: pub.missing === 0 && pub.differing === 0 && pub.items === pub.distinct_items,
    detail: { events: pub.events, items: pub.items, itemCap: PUBLISHED_ITEMS, notInNormMarks: pub.missing, differing: pub.differing, duplicates: pub.items - pub.distinct_items },
  });

  // SCORE-6 saga bookkeeping: chunk counters match, finished runs have no pending chunk, ranges tile the id space
  const books = await q(
    `select r.run_id, r.key_version, r.state, r.chunks_total, r.chunks_done,
            count(c.*) filter (where c.state = 'DONE')::int as done_chunks, count(c.*)::int as chunks, count(c.*) filter (where c.state = 'PENDING')::int as pending
       from rescore_runs r left join rescore_chunks c on c.run_id = r.run_id where r.exam_id = $1 group by r.run_id`,
  );
  const badBooks = books.filter((b) => b.chunks !== b.chunks_total || b.done_chunks !== b.chunks_done || (['SCORED', 'DONE'].includes(b.state) && b.pending > 0));
  const gaps = await q(
    `select count(*)::int as n from (
       select c.run_id, c.chunk_no, c.sheet_lo, c.sheet_hi, lead(c.sheet_lo) over (partition by c.run_id order by c.chunk_no) as next_lo, first_value(c.sheet_lo) over (partition by c.run_id order by c.chunk_no) as first_lo
         from rescore_chunks c join rescore_runs r on r.run_id = c.run_id where r.exam_id = $1) t
      where (next_lo is not null and sheet_hi is distinct from next_lo) or (next_lo is null and sheet_hi is not null) or chunk_no = 0 and sheet_lo <> ''`,
  );
  checks.push({
    id: 'SCORE-6',
    name: 'every re-score run is bookkept consistently: chunk counters match, finished runs have no pending chunk, chunk ranges tile the sheet id space',
    ok: badBooks.length === 0 && gaps[0].n === 0,
    detail: { runs: books.length, inconsistentRuns: badBooks.map((b) => ({ runId: b.run_id, keyVersion: b.key_version, state: b.state, chunksTotal: b.chunks_total, chunksDone: b.chunks_done, doneChunks: b.done_chunks, pending: b.pending })), rangeGaps: gaps[0].n },
  });

  // SCORE-7 finished normalisation runs are complete; a FINAL run is for a final key version and consumed every eligible sheet it saw
  const nruns = await q(
    `select r.norm_run_id, r.state, r.final, r.key_version, r.eligible_count, r.batches_total, r.batches_emitted,
            (select count(*) from norm_marks m where m.norm_run_id = r.norm_run_id)::int as marks,
            exists (select 1 from key_finals f where f.exam_id = r.exam_id and f.version = r.key_version) as key_is_final
       from norm_runs r where r.exam_id = $1`,
  );
  const badRuns = nruns.filter((r) => (r.state === 'DONE' && (r.marks !== r.eligible_count || r.batches_emitted !== r.batches_total)) || (r.final && r.state === 'DONE' && !r.key_is_final));
  checks.push({
    id: 'SCORE-7',
    name: 'finished normalisation runs hold one mark per eligible sheet and emitted every batch; FINAL runs are for a final key version',
    ok: badRuns.length === 0,
    detail: { runs: nruns.length, inconsistent: badRuns.map((r) => ({ normRunId: r.norm_run_id, state: r.state, final: r.final, marks: r.marks, eligible: r.eligible_count, emitted: r.batches_emitted, batches: r.batches_total, keyIsFinal: r.key_is_final })) },
  });

  return { service: 'scoring', checks };
}
