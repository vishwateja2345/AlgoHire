import { QUEUES } from '@ph/contracts';
import type { Envelope, PayloadOf } from '@ph/contracts';
import { PermanentError, emit, enqueue, notFound, uuidv5 } from '@ph/kernel';
import type { Queryable, Tx } from '@ph/kernel';
import { scoreSheet } from '@ph/domain';
import { CHUNK_SIZE, forgetExam, keyCache, loadExam, lockKeysExclusive } from './db';
import type { Deps } from './db';
import { faults } from './faults';
import { ensureDefaultSpec, startNormRun } from './specs';

export async function onExamCreated(db: Queryable, deps: Deps, env: Envelope<PayloadOf<'exam.created'>>): Promise<void> {
  const p = env.payload;
  await db.query(
    `insert into exams (exam_id, marking, questions_per_shift, options, shifts) values ($1, $2, $3, $4, $5)
     on conflict (exam_id) do update set marking = excluded.marking, questions_per_shift = excluded.questions_per_shift, options = excluded.options, shifts = excluded.shifts`,
    [env.examId, JSON.stringify(p.marking), p.questionsPerShift, p.options, p.shifts.map((s) => s.id)],
  );
  forgetExam(env.examId);
  await ensureDefaultSpec(db, deps, env.examId);
}

/** key.finalised may arrive before the version's content: it is recorded on its own. */
export async function onKeyFinalised(db: Queryable, env: Envelope<PayloadOf<'key.finalised'>>): Promise<void> {
  await db.query(`insert into key_finals (exam_id, version, finalised_at) values ($1, $2, $3) on conflict do nothing`, [env.examId, env.payload.version, env.payload.finalisedAt]);
}

/**
 * key.version_published => store the version and plan the RE-SCORE SAGA, all in one transaction:
 *   key set + entries (the full snapshot of ALL shifts), the run, its chunks covering the whole id space of
 *   the sheets, one job per chunk, and `rescore.started`.
 * Versions may arrive in any order and more than once: a version we already know is a no-op, a late old
 * version is stored and scored too (so every version has complete scores).
 */
export async function onKeyVersionPublished(db: Tx, deps: Deps, env: Envelope<PayloadOf<'key.version_published'>>): Promise<{ runId: string | null; chunks: number }> {
  const p = env.payload;
  const examId = env.examId;
  await lockKeysExclusive(db, examId);

  const shiftCol: number[] = [];
  const qCol: number[] = [];
  const ansCol: string[] = [];
  let width = -1;
  for (const [shiftKey, row] of Object.entries(p.shifts)) {
    const shift = Number(shiftKey);
    if (!Number.isInteger(shift) || shift < 1 || shift > 9 || row.length === 0 || (width >= 0 && row.length !== width) || row.some((a) => !/^(!|[A-Z]+)$/.test(a))) {
      throw new PermanentError(`key version ${p.version} is malformed (shift "${shiftKey}")`);
    }
    width = row.length;
    row.forEach((a, i) => {
      shiftCol.push(shift);
      qCol.push(i + 1);
      ansCol.push(a);
    });
  }
  if (shiftCol.length === 0) throw new PermanentError(`key version ${p.version} has no shifts`);

  const known = await db.query(`insert into key_sets (exam_id, version, status, based_on, reason, published_at) values ($1, $2, $3, $4, $5, $6) on conflict (exam_id, version) do nothing returning version`, [
    examId,
    p.version,
    p.status,
    p.basedOn,
    p.reason,
    p.publishedAt,
  ]);
  if (known.rowCount === 0) return { runId: null, chunks: 0 }; // replay
  await db.query(`insert into key_entries (exam_id, version, shift, q, answers) select $1, $2, u.shift, u.q, u.a from unnest($3::int[], $4::int[], $5::text[]) as u(shift, q, a)`, [examId, p.version, shiftCol, qCol, ansCol]);
  await ensureDefaultSpec(db, deps, examId);

  // plan: split the scorable sheets of ALL shifts into id ranges of CHUNK_SIZE; the ranges cover the whole id space,
  // so a sheet that arrives while the run executes falls into some chunk (or has already scored itself inline)
  const size = CHUNK_SIZE();
  const total = (await db.query(`select count(*)::int as n from sheets where exam_id = $1 and scorable`, [examId])).rows[0].n as number;
  const bounds = (
    await db.query(`select sheet_id from (select sheet_id, row_number() over (order by sheet_id) as rn from sheets where exam_id = $1 and scorable) t where (rn - 1) % $2 = 0 order by sheet_id`, [examId, size])
  ).rows.map((r) => r.sheet_id as string);
  const runId = uuidv5(`${examId}:rescore:${p.version}`);
  const reason = p.version === 1 || p.basedOn === null ? `initial scoring against key version ${p.version}` : `key version ${p.version} (${p.status}): ${p.reason}`;
  await db.query(`insert into rescore_runs (run_id, exam_id, key_version, state, total, chunks_total, chunks_done, reason, created_at) values ($1, $2, $3, 'RUNNING', $4, $5, 0, $6, $7)`, [
    runId,
    examId,
    p.version,
    total,
    bounds.length,
    reason,
    deps.clock.iso(examId),
  ]);
  if (bounds.length > 0) {
    await db.query(`insert into rescore_chunks (run_id, chunk_no, state, sheet_lo, sheet_hi) select $1, u.n, 'PENDING', u.lo, u.hi from unnest($2::int[], $3::text[], $4::text[]) as u(n, lo, hi)`, [
      runId,
      bounds.map((_, i) => i),
      bounds.map((b, i) => (i === 0 ? '' : b)),
      bounds.map((_, i) => (i === bounds.length - 1 ? null : bounds[i + 1]!)),
    ]);
    for (let i = 0; i < bounds.length; i++) {
      // deterministic job id: re-planning the same run (it cannot happen, the key set row guards it) could never double-enqueue
      await enqueue(db, { queue: QUEUES.jobsRescore, examId, payload: { runId, chunkNo: i }, id: uuidv5(`${runId}:${i}:0`), key: runId });
    }
  }
  await emit(db, { type: 'rescore.started', examId, payload: { runId, keyVersion: p.version, total, reason } });
  if (bounds.length === 0) await finishRunIfComplete(db, deps, runId);
  return { runId, chunks: bounds.length };
}

export interface ChunkResult {
  /** false when this delivery found the chunk already done (duplicate / redelivery) */
  processed: boolean;
  scored: number;
  completedRun: boolean;
}

/**
 * Scores every scorable sheet of the chunk's id range that has no current score for the run's key version.
 *  - The chunk is CLAIMED by a conditional UPDATE (PENDING -> DONE) as the transaction's first statement: a duplicate
 *    delivery blocks on the row, then finds it DONE and does nothing.
 *  - The scores, the claim and the run counter commit TOGETHER. A worker killed anywhere before the commit leaves
 *    nothing behind (the chunk is PENDING again, no half-written scores); after the commit the redelivered message
 *    is a no-op. So a chunk is neither missed nor scored twice, however often it is delivered or interrupted.
 *  - Scores are written set-based (one INSERT ... SELECT unnest per chunk); the PK makes double scoring impossible.
 */
export async function processChunk(db: Tx, deps: Deps, p: { runId: string; chunkNo: number }): Promise<ChunkResult> {
  const run = (await db.query(`select exam_id, key_version from rescore_runs where run_id = $1`, [p.runId])).rows[0];
  if (!run) throw new PermanentError(`unknown rescore run ${p.runId}`);
  const examId: string = run.exam_id;
  const version: number = run.key_version;
  const claim = await db.query(`update rescore_chunks set state = 'DONE', done_at = $3 where run_id = $1 and chunk_no = $2 and state = 'PENDING' returning sheet_lo, sheet_hi`, [
    p.runId,
    p.chunkNo,
    deps.clock.iso(examId),
  ]);
  if (claim.rowCount === 0) {
    const exists = await db.query(`select 1 from rescore_chunks where run_id = $1 and chunk_no = $2`, [p.runId, p.chunkNo]);
    if (exists.rowCount === 0) throw new PermanentError(`unknown chunk ${p.runId}/${p.chunkNo}`);
    return { processed: false, scored: 0, completedRun: false };
  }
  const { sheet_lo: lo, sheet_hi: hi } = claim.rows[0];
  const exam = await loadExam(db, examId);
  const key = await keyCache.get(db, examId, version);
  if (!key) throw new PermanentError(`key version ${version} has no entries`);

  // Two bounded range reads and a diff here, not an anti-join in SQL: the cost is O(chunk) whatever the planner
  // believes about the table sizes (freshly bulk-written tables have stale statistics, and a plan that scans a
  // whole key version per chunk makes a 9-lakh re-score quadratic).
  const sheetRows = (
    await db.query(
      `select sheet_id, shift, responses, content_rev from sheets
        where exam_id = $1 and sheet_id >= $2 and ($3::text is null or sheet_id < $3) and scorable and response_error is null order by sheet_id`,
      [examId, lo, hi],
    )
  ).rows;
  const have = new Map<string, number>(
    (
      await db.query(`select sheet_id, sheet_rev from scores where exam_id = $1 and sheet_id >= $2 and ($3::text is null or sheet_id < $3) and key_version = $4`, [examId, lo, hi, version])
    ).rows.map((r) => [r.sheet_id as string, r.sheet_rev as number]),
  );
  const rows = sheetRows.filter((r) => (have.get(r.sheet_id) ?? 0) < r.content_rev);
  const ids: string[] = [];
  const revs: number[] = [];
  const raw: number[] = [];
  const correct: number[] = [];
  const wrong: number[] = [];
  const blank: number[] = [];
  const bonus: number[] = [];
  const outcome: string[] = [];
  for (const r of rows) {
    const answers = key.get(r.shift);
    if (!answers) continue; // no key for that paper in this version: stays pending, coverage reports it
    const s = scoreSheet(r.responses, answers, exam.marking);
    ids.push(r.sheet_id);
    revs.push(r.content_rev);
    raw.push(s.rawX100);
    correct.push(s.correct);
    wrong.push(s.wrong);
    blank.push(s.blank);
    bonus.push(s.bonus);
    outcome.push(s.outcome);
  }
  let scored = 0;
  if (ids.length > 0) {
    const res = await db.query(
      `insert into scores (exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at)
       select $1, u.id, $2, u.raw, u.c, u.w, u.b, u.bo, u.o, u.rev, $3
         from unnest($4::text[], $5::int[], $6::int[], $7::int[], $8::int[], $9::int[], $10::int[], $11::text[]) as u(id, rev, raw, c, w, b, bo, o)
       on conflict (exam_id, sheet_id, key_version) do update set raw_x100 = excluded.raw_x100, correct = excluded.correct, wrong = excluded.wrong,
         blank = excluded.blank, bonus = excluded.bonus, outcome = excluded.outcome, sheet_rev = excluded.sheet_rev, scored_at = excluded.scored_at
         where scores.sheet_rev < excluded.sheet_rev`,
      [examId, version, deps.clock.iso(examId), ids, revs, raw, correct, wrong, blank, bonus, outcome],
    );
    scored = res.rowCount ?? 0;
  }
  await faults.midChunk?.();
  await db.query(`update rescore_chunks set scored = $3 where run_id = $1 and chunk_no = $2`, [p.runId, p.chunkNo, scored]);
  await db.query(`update rescore_runs set chunks_done = chunks_done + 1, heartbeat_at = now() where run_id = $1`, [p.runId]);
  const completedRun = await finishRunIfComplete(db, deps, p.runId);
  return { processed: true, scored, completedRun };
}

/**
 * The last chunk completes the run: `UPDATE ... WHERE state = 'RUNNING' AND chunks_done = chunks_total` moves it
 * to SCORED exactly once (the CHECK constraint forbids SCORED/DONE otherwise); `rescore.completed` and the
 * provisional normalisation are emitted in that same transaction.
 */
export async function finishRunIfComplete(db: Queryable, deps: Deps, runId: string): Promise<boolean> {
  const meta = (await db.query(`select exam_id from rescore_runs where run_id = $1`, [runId])).rows[0];
  if (!meta) return false;
  const done = await db.query(
    `update rescore_runs set state = 'SCORED', completed_at = $2 where run_id = $1 and state = 'RUNNING' and chunks_done = chunks_total
     returning exam_id, key_version, (extract(epoch from (now() - started_real_at)) * 1000)::int as ms`,
    [runId, deps.clock.iso(meta.exam_id)],
  );
  return done.rowCount === 1 ? afterScored(db, deps, runId, done.rows[0]) : false;
}

async function afterScored(db: Queryable, deps: Deps, runId: string, row: { exam_id: string; key_version: number; ms: number }): Promise<boolean> {
  const examId = row.exam_id;
  // the scores were bulk-written moments ago: refresh the planner's statistics before anything reads them in bulk (normalisation, coverage)
  await db.query('analyze scores');
  const scored = (
    await db.query(
      `select count(*)::int as n from sheets s join scores c on c.exam_id = s.exam_id and c.sheet_id = s.sheet_id and c.key_version = $2 and c.sheet_rev = s.content_rev
        where s.exam_id = $1 and s.scorable`,
      [examId, row.key_version],
    )
  ).rows[0].n as number;
  await emit(db, { type: 'rescore.completed', examId, payload: { runId, keyVersion: row.key_version, scored, durationMs: row.ms } });
  const latest = (await db.query(`select max(version)::int as v from key_sets where exam_id = $1`, [examId])).rows[0].v as number;
  if (latest === row.key_version && scored > 0) {
    // provisional normalisation (final=false) of the latest key; the results desk asks for the FINAL one explicitly
    await startNormRun(db, deps, { examId, keyVersion: row.key_version, final: false, trigger: 'RESCORE', createdBy: 'system' });
  } else {
    // superseded by a newer version (or nobody to normalise): nothing more to do for this run
    await db.query(`update rescore_runs set state = 'DONE' where run_id = $1 and state = 'SCORED'`, [runId]);
  }
  return true;
}

export interface ResumeResult {
  runId: string;
  keyVersion: number;
  state: string;
  chunksTotal: number;
  chunksDone: number;
  requeuedChunks: number;
  repairedScores: number;
}

/** Re-enqueue (with fresh message ids) up to `limit` chunks of a run that are still PENDING. Safe: a chunk is claimed once. */
export async function requeuePending(db: Queryable, runId: string, examId: string, limit: number): Promise<number> {
  const { rows } = await db.query(`select chunk_no from rescore_chunks where run_id = $1 and state = 'PENDING' order by chunk_no limit $2`, [runId, limit]);
  for (const r of rows) await enqueue(db, { queue: QUEUES.jobsRescore, examId, payload: { runId, chunkNo: r.chunk_no }, key: runId });
  return rows.length;
}

/**
 * Manual re-trigger / resume of a run (POST /scoring/rescore): a RUNNING run gets its pending chunks re-enqueued;
 * a finished run is audited and any sheet that somehow lacks a current score at that version is scored (repair).
 */
export async function resumeRun(db: Tx, deps: Deps, examId: string, keyVersion?: number): Promise<ResumeResult> {
  const run = (
    await db.query(`select * from rescore_runs where exam_id = $1 and ($2::int is null or key_version = $2) order by key_version desc limit 1`, [examId, keyVersion ?? null])
  ).rows[0];
  if (!run) throw notFound('no rescore run for that key version', 'NO_SUCH_RUN');
  let requeued = 0;
  let repaired = 0;
  if (run.state === 'RUNNING') {
    requeued = await requeuePending(db, run.run_id, examId, 10_000);
    await db.query(`update rescore_runs set heartbeat_at = now() where run_id = $1`, [run.run_id]);
  } else {
    repaired = await repairMissingScores(db, deps, examId, run.key_version);
  }
  const cur = (await db.query(`select state, chunks_total, chunks_done from rescore_runs where run_id = $1`, [run.run_id])).rows[0];
  return { runId: run.run_id, keyVersion: run.key_version, state: cur.state, chunksTotal: cur.chunks_total, chunksDone: cur.chunks_done, requeuedChunks: requeued, repairedScores: repaired };
}

/** Scores every scorable sheet that has no current score at `version` (should be none; the audit says so). */
export async function repairMissingScores(db: Queryable, deps: Deps, examId: string, version: number): Promise<number> {
  const exam = await loadExam(db, examId);
  const key = await keyCache.get(db, examId, version);
  if (!key) return 0;
  let cursor = '';
  let repaired = 0;
  for (;;) {
    const page = (
      await db.query(`select sheet_id, shift, responses, content_rev from sheets where exam_id = $1 and sheet_id > $2 and scorable and response_error is null order by sheet_id limit 2000`, [examId, cursor])
    ).rows;
    const have = new Map<string, number>();
    if (page.length > 0) {
      const scored = await db.query(`select sheet_id, sheet_rev from scores where exam_id = $1 and sheet_id >= $2 and sheet_id <= $3 and key_version = $4`, [examId, page[0].sheet_id, page[page.length - 1].sheet_id, version]);
      for (const r of scored.rows) have.set(r.sheet_id as string, r.sheet_rev as number);
    }
    const rows = page.filter((r) => (have.get(r.sheet_id) ?? 0) < r.content_rev);
    if (page.length === 0) return repaired;
    cursor = page[page.length - 1].sheet_id;
    const ids: string[] = [];
    const revs: number[] = [];
    const out = { raw: [] as number[], c: [] as number[], w: [] as number[], b: [] as number[], bo: [] as number[], o: [] as string[] };
    for (const r of rows) {
      const answers = key.get(r.shift);
      if (!answers) continue;
      const s = scoreSheet(r.responses, answers, exam.marking);
      ids.push(r.sheet_id);
      revs.push(r.content_rev);
      out.raw.push(s.rawX100);
      out.c.push(s.correct);
      out.w.push(s.wrong);
      out.b.push(s.blank);
      out.bo.push(s.bonus);
      out.o.push(s.outcome);
    }
    if (ids.length === 0) continue;
    const res = await db.query(
      `insert into scores (exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at)
       select $1, u.id, $2, u.raw, u.c, u.w, u.b, u.bo, u.o, u.rev, $3
         from unnest($4::text[], $5::int[], $6::int[], $7::int[], $8::int[], $9::int[], $10::int[], $11::text[]) as u(id, rev, raw, c, w, b, bo, o)
       on conflict (exam_id, sheet_id, key_version) do update set raw_x100 = excluded.raw_x100, correct = excluded.correct, wrong = excluded.wrong,
         blank = excluded.blank, bonus = excluded.bonus, outcome = excluded.outcome, sheet_rev = excluded.sheet_rev, scored_at = excluded.scored_at
         where scores.sheet_rev < excluded.sheet_rev`,
      [examId, version, deps.clock.iso(examId), ids, revs, out.raw, out.c, out.w, out.b, out.bo, out.o],
    );
    repaired += res.rowCount ?? 0;
  }
}
