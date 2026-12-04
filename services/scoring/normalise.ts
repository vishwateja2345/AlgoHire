import { TransientError, PermanentError, emit, withTx } from '@ph/kernel';
import type { Pool, Tx } from '@ph/kernel';
import { makeNormaliser, resolveStats, statsToJson } from '@ph/domain';
import type { NormSpec, ShiftSums } from '@ph/domain';
import type { MarkItem } from '@ph/contracts';
import { computeCoverage, inputDigestSql, localFinalBlockers } from './coverage';
import { keyCache, loadExam } from './db';
import type { Deps } from './db';
import { faults } from './faults';
import { buildExplain } from './explain';
import type { MarkSide, RunStats } from './explain';

const PAGE = 5_000;
export const MARKS_BATCH = 500;

/**
 * jobs.scoring.normalise — runs in two phases so that no transaction is ever bigger than it must be and a crash
 * at ANY point resumes instead of restarting:
 *
 *  1. COMPUTE (one REPEATABLE READ transaction): one consistent snapshot of the eligible sheets' current scores at
 *     the run's key version -> exact per-shift sums -> statistics (spec applied) -> every norm_mark inserted ->
 *     digest, stats, `computed_at` and `norm.completed`. All or nothing; a kill rolls it back and the redelivered
 *     job starts over from the same inputs.
 *  2. EMIT: `marks.published` in batches of <= 500 sheets, ONE TRANSACTION PER BATCH, each advancing a cursor on the
 *     run row together with its event. A kill between batches resumes at the cursor; no batch is emitted twice.
 *
 * Both phases take the run row `FOR UPDATE SKIP LOCKED`: duplicate or concurrent deliveries do nothing.
 */
export async function runNormalisationJob(pool: Pool, deps: Deps, normRunId: string): Promise<'DONE' | 'BUSY' | 'FAILED'> {
  const phase1 = await computeRun(pool, deps, normRunId);
  if (phase1 === 'BUSY' || phase1 === 'FAILED') return phase1;
  await faults.afterCompute?.();
  for (let batchNo = 0; ; batchNo++) {
    await faults.beforeBatch?.(batchNo);
    if (!(await emitOneBatch(pool, deps, normRunId))) break;
  }
  return 'DONE';
}

type Phase1 = 'COMPUTED' | 'ALREADY' | 'BUSY' | 'FAILED';

async function computeRun(pool: Pool, deps: Deps, normRunId: string): Promise<Phase1> {
  return withTx(
    pool,
    async (tx: Tx): Promise<Phase1> => {
      const run = (await tx.query(`select * from norm_runs where norm_run_id = $1 for update skip locked`, [normRunId])).rows[0];
      if (!run) {
        if ((await tx.query(`select 1 from norm_runs where norm_run_id = $1`, [normRunId])).rowCount === 0) throw new PermanentError(`unknown normalisation run ${normRunId}`);
        return 'BUSY'; // another worker holds it
      }
      if (run.state === 'FAILED') return 'FAILED';
      if (run.computed_at) return 'ALREADY';
      const examId: string = run.exam_id;
      const keyVersion: number = run.key_version;

      // all-or-nothing per key version: every shift must have been scored against it
      const rs = (await tx.query(`select state, chunks_done, chunks_total from rescore_runs where exam_id = $1 and key_version = $2`, [examId, keyVersion])).rows[0];
      if (!rs || (rs.state !== 'SCORED' && rs.state !== 'DONE')) {
        throw new TransientError(`key version ${keyVersion} is not completely scored yet (${rs ? `${rs.chunks_done}/${rs.chunks_total} chunks` : 'no run'})`);
      }
      if (run.final) {
        const blockers = localFinalBlockers(await computeCoverage(tx, deps, examId, { digest: false }), keyVersion);
        if (blockers.length > 0) {
          const reason = `final normalisation refused at execution time: ${blockers.join('; ')}`;
          await tx.query(`update norm_runs set state = 'FAILED', fail_reason = $2, completed_at = $3 where norm_run_id = $1`, [normRunId, reason, deps.clock.iso(examId)]);
          await emit(tx, { type: 'ops.alert', examId, payload: { kind: 'FINAL_NORMALISATION_REFUSED', severity: 'warning', service: 'scoring', subject: normRunId, message: reason, ref: { normRunId, blockers } } });
          return 'FAILED';
        }
      }

      const spec = (await tx.query(`select spec from norm_specs where exam_id = $1 and version = $2`, [examId, run.spec_version])).rows[0].spec as NormSpec;
      const sums = (
        await tx.query(
          `select s.shift, count(*)::int as n, sum(c.raw_x100)::text as sum, sum(c.raw_x100::bigint * c.raw_x100::bigint)::text as sumsq
             from sheets s join scores c on c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = $2 and c.sheet_rev = s.content_rev
            where s.exam_id = $1 and s.scorable group by s.shift`,
          [examId, keyVersion],
        )
      ).rows;
      const byShift: Record<string, ShiftSums> = {};
      for (const r of sums) byShift[String(r.shift)] = { n: r.n, sum: BigInt(r.sum), sumSq: BigInt(r.sumsq) };
      const resolved = resolveStats(byShift, spec);
      const eligible = resolved.overall.n;
      const digest = await inputDigestSql(tx, examId, keyVersion);

      const fns = new Map<number, (raw: number) => number>();
      for (const [shift, st] of Object.entries(resolved.shifts)) fns.set(Number(shift), makeNormaliser(st, resolved.overall, spec.rounding));
      let written = 0;
      let cursor = '';
      for (;;) {
        const { rows } = await tx.query(
          `select s.sheet_id, s.content_rev, s.candidate_id, s.roll_no, s.shift, c.raw_x100, c.correct, c.wrong, c.blank, c.bonus
             from sheets s join scores c on c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = $2 and c.sheet_rev = s.content_rev
            where s.exam_id = $1 and s.scorable and s.sheet_id > $3 order by s.sheet_id limit ${PAGE}`,
          [examId, keyVersion, cursor],
        );
        if (rows.length === 0) break;
        cursor = rows[rows.length - 1].sheet_id;
        const norm = rows.map((r) => fns.get(r.shift)!(r.raw_x100));
        await tx.query(
          `insert into norm_marks (exam_id, norm_run_id, sheet_id, sheet_rev, candidate_id, roll_no, shift, key_version, spec_version, raw_x100, correct, wrong, blank, bonus, normalised_x100)
           select $1, $2, u.id, u.rev, u.cand, u.roll, u.shift, $3, $4, u.raw, u.c, u.w, u.b, u.bo, u.n
             from unnest($5::text[], $6::int[], $7::text[], $8::text[], $9::int[], $10::int[], $11::int[], $12::int[], $13::int[], $14::int[], $15::int[]) as u(id, rev, cand, roll, shift, raw, c, w, b, bo, n)`,
          [
            examId,
            normRunId,
            keyVersion,
            run.spec_version,
            rows.map((r) => r.sheet_id),
            rows.map((r) => r.content_rev),
            rows.map((r) => r.candidate_id),
            rows.map((r) => r.roll_no),
            rows.map((r) => r.shift),
            rows.map((r) => r.raw_x100),
            rows.map((r) => r.correct),
            rows.map((r) => r.wrong),
            rows.map((r) => r.blank),
            rows.map((r) => r.bonus),
            norm,
          ],
        );
        written += rows.length;
        await faults.midCompute?.();
      }
      if (written !== eligible) throw new Error(`normalisation snapshot inconsistent: wrote ${written} marks for ${eligible} eligible sheets`);
      // phase 2 reads these rows right after commit: without fresh statistics the planner treats a just-written table as empty
      // and re-reads the whole run for every batch of 500
      await tx.query('analyze norm_marks');

      const stats: RunStats = { overall: statsToJson(resolved.overall), shifts: Object.fromEntries(Object.entries(resolved.shifts).map(([k, v]) => [k, statsToJson(v)])) };
      const batches = Math.ceil(eligible / MARKS_BATCH);
      await tx.query(`update norm_runs set stats = $2, input_digest = $3, eligible_count = $4, computed_at = $5, batches_total = $6, heartbeat_at = now() where norm_run_id = $1`, [
        normRunId,
        JSON.stringify(stats),
        digest,
        eligible,
        deps.clock.iso(examId),
        batches,
      ]);
      await emit(tx, {
        type: 'norm.completed',
        examId,
        payload: {
          normRunId,
          keyVersion,
          specVersion: run.spec_version,
          final: run.final,
          inputDigest: digest,
          eligible,
          stats: {
            overall: { n: stats.overall.n, mean: stats.overall.mean, sd: stats.overall.sd },
            shifts: Object.fromEntries(Object.entries(stats.shifts).map(([k, v]) => [k, { n: v.n, mean: v.mean, sd: v.sd }])),
          },
        },
      });
      if (batches === 0) await markDone(tx, deps, examId, normRunId, keyVersion);
      return 'COMPUTED';
    },
    { isolation: 'REPEATABLE READ' },
  );
}

async function markDone(tx: Tx, deps: Deps, examId: string, normRunId: string, keyVersion: number): Promise<void> {
  await tx.query(`update norm_runs set state = 'DONE', completed_at = $2, heartbeat_at = now() where norm_run_id = $1`, [normRunId, deps.clock.iso(examId)]);
  await tx.query(`update rescore_runs set state = 'DONE' where exam_id = $1 and key_version = $2 and state = 'SCORED'`, [examId, keyVersion]);
}

/** One batch of marks.published (<= 500 sheets) in its own transaction. Returns false when there is nothing more to emit. */
async function emitOneBatch(pool: Pool, deps: Deps, normRunId: string): Promise<boolean> {
  return withTx(pool, async (tx) => {
    const run = (await tx.query(`select * from norm_runs where norm_run_id = $1 for update skip locked`, [normRunId])).rows[0];
    if (!run || run.state !== 'RUNNING' || !run.computed_at) return false;
    if (run.batches_emitted >= run.batches_total) {
      await markDone(tx, deps, run.exam_id, normRunId, run.key_version);
      return false;
    }
    const examId: string = run.exam_id;
    const { rows } = await tx.query(
      `select m.sheet_id, m.sheet_rev, m.candidate_id, m.roll_no, m.shift, m.raw_x100, m.correct, m.wrong, m.blank, m.bonus, m.normalised_x100, r.image_key, r.image_sha256, r.responses
         from norm_marks m join sheet_revisions r on r.exam_id = m.exam_id and r.sheet_id = m.sheet_id and r.rev = m.sheet_rev
        where m.norm_run_id = $1 and m.sheet_id > $2 order by m.sheet_id limit ${MARKS_BATCH}`,
      [normRunId, run.emit_cursor ?? ''],
    );
    if (rows.length === 0) throw new Error(`normalisation run ${normRunId}: batch ${run.batches_emitted + 1} of ${run.batches_total} has no marks left`);

    const prevRows = (
      await tx.query(
        `select distinct on (m.sheet_id) m.sheet_id, m.key_version, m.spec_version, m.raw_x100, m.normalised_x100, m.sheet_rev, r.stats
           from norm_marks m join norm_runs r on r.norm_run_id = m.norm_run_id
          where m.exam_id = $1 and m.sheet_id = any($2::text[]) and r.run_seq < $3 and r.computed_at is not null
            and not (r.key_version = $4 and r.spec_version = $5 and r.input_digest = $6)
          order by m.sheet_id, r.run_seq desc`,
        [examId, rows.map((r) => r.sheet_id), run.run_seq, run.key_version, run.spec_version, run.input_digest],
      )
    ).rows;
    const prevBy = new Map(prevRows.map((r) => [r.sheet_id as string, r]));
    const versions = new Set<number>([run.key_version, ...prevRows.map((r) => r.key_version as number)]);
    const keys = new Map<number, Map<number, string[]>>();
    for (const v of versions) {
      const k = await keyCache.get(tx, examId, v);
      if (k) keys.set(v, k);
    }
    const exam = await loadExam(tx, examId);
    const curStats = run.stats as RunStats;

    const items: MarkItem[] = rows.map((r) => {
      const p = prevBy.get(r.sheet_id);
      const prev: MarkSide | null = p
        ? { keyVersion: p.key_version, specVersion: p.spec_version, rawX100: p.raw_x100, normalisedX100: p.normalised_x100, sheetRev: p.sheet_rev, stats: p.stats as RunStats }
        : null;
      return {
        candidateId: r.candidate_id,
        rollNo: r.roll_no,
        shift: r.shift,
        sheetId: r.sheet_id,
        imageKey: r.image_key,
        imageSha256: r.image_sha256,
        rawX100: r.raw_x100,
        correct: r.correct,
        wrong: r.wrong,
        blank: r.blank,
        bonus: r.bonus,
        normalisedX100: r.normalised_x100,
        explain: buildExplain({
          shift: r.shift,
          responses: r.responses,
          marking: exam.marking,
          cur: { keyVersion: run.key_version, specVersion: run.spec_version, rawX100: r.raw_x100, normalisedX100: r.normalised_x100, sheetRev: r.sheet_rev, stats: curStats },
          prev,
          keyAt: (v) => keys.get(v)?.get(r.shift),
        }),
      };
    });
    await emit(tx, { type: 'marks.published', examId, payload: { normRunId, keyVersion: run.key_version, specVersion: run.spec_version, final: run.final, items } });
    const emitted = run.batches_emitted + 1;
    await tx.query(`update norm_runs set batches_emitted = $2, emit_cursor = $3, heartbeat_at = now() where norm_run_id = $1`, [normRunId, emitted, rows[rows.length - 1].sheet_id]);
    if (emitted >= run.batches_total) {
      await markDone(tx, deps, examId, normRunId, run.key_version);
      return false;
    }
    return true;
  });
}
