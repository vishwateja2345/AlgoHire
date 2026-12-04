import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { faults } from '../../services/scoring/faults';
import { scoringInvariants } from '../../services/scoring/invariants';
import { watchdogTick } from '../../services/scoring/loops';
import { runNormalisationJob } from '../../services/scoring/normalise';
import { EXAM, examCreatedPayload, genWorld, keyPublishedPayload, setupScoring, sheetReadPayload } from './scoring-harness';
import type { ScoringHarness } from './scoring-harness';

const RESCORE = 'jobs.scoring.rescore';
const NORMALISE = 'jobs.scoring.normalise';
const chunkNoOf = (job: { env: { payload: unknown } }) => (job.env.payload as { chunkNo: number }).chunkNo;

describe('scoring: crashes, lost messages and duplicate deliveries (scenario 11 shape)', () => {
  let h: ScoringHarness;
  beforeAll(async () => {
    h = await setupScoring();
  });
  afterAll(async () => {
    await h.stop();
  });
  afterEach(() => {
    for (const k of Object.keys(faults)) delete (faults as Record<string, unknown>)[k];
    delete process.env.RESCORE_CHUNK_SIZE;
  });

  /** an exam with n sheets all read, and the first key published: the run's chunk jobs are pending */
  async function seed(examId: string, n: number, chunk: number, seed = examId) {
    process.env.RESCORE_CHUNK_SIZE = String(chunk);
    const world = genWorld(seed, n);
    await h.deliver('exam.created', examId, examCreatedPayload());
    for (const s of world.sheets) await h.deliver('sheet.read', examId, sheetReadPayload(s));
    await h.deliver('key.version_published', examId, keyPublishedPayload(1, world.key));
    const run = (await h.pool.query(`select * from rescore_runs where exam_id = $1 and key_version = 1`, [examId])).rows[0];
    return { world, run, runId: run.run_id as string };
  }
  const scoresIn = async (examId: string) => (await h.pool.query(`select count(*)::int as n from scores where exam_id = $1`, [examId])).rows[0].n as number;
  const jobsOf = async (examId: string, queue: string) => (await h.pendingJobs(queue)).filter((j) => j.env.examId === examId);

  it('a worker dies in a chunk, a duplicate races another, two messages are lost: the run still completes - every sheet scored once, none missed', async () => {
    const examId = 'crash-a';
    const { world, runId } = await seed(examId, 1000, 100);
    const jobs = (await jobsOf(examId, RESCORE)).sort((a, b) => chunkNoOf(a) - chunkNoOf(b));
    expect(jobs).toHaveLength(10);
    const range = (await h.pool.query(`select sheet_lo, sheet_hi from rescore_chunks where run_id = $1 and chunk_no = 3`, [runId])).rows[0];
    const inChunk3 = world.sheets.filter((s) => s.sheetId >= range.sheet_lo && (range.sheet_hi === null || s.sheetId < range.sheet_hi)).length;
    expect(inChunk3).toBe(100);

    for (const job of jobs) {
      const no = chunkNoOf(job);
      if (no === 3) {
        // the worker dies after writing the scores, before the chunk is marked done: NOTHING survives
        faults.midChunk = () => {
          throw new Error('worker killed mid-chunk');
        };
        await expect(h.deliverJob(job)).rejects.toThrow(/killed mid-chunk/);
        delete faults.midChunk;
        expect((await h.pool.query(`select state from rescore_chunks where run_id = $1 and chunk_no = 3`, [runId])).rows[0].state).toBe('PENDING');
        expect((await h.pool.query(`select count(*)::int as n from scores s join rescore_chunks c on c.run_id = $1 and c.chunk_no = 3 where s.sheet_id >= c.sheet_lo and s.sheet_id < c.sheet_hi`, [runId])).rows[0].n).toBe(0);
        expect((await h.pool.query(`select count(*)::int as n from inbox where message_id = $1`, [job.env.id])).rows[0].n).toBe(0); // the inbox row rolled back too
        await h.deliverJob(job); // the broker redelivers the same message
        await h.markConsumed(job);
      } else if (no === 5) {
        // the same chunk delivered twice at the same time (relay hiccup, watchdog): exactly one does the work
        await Promise.all([h.deliverJob(job), h.deliverJob({ ...job, env: { ...job.env, id: randomUUID() } })]);
        await h.markConsumed(job);
      } else if (no === 7 || no === 8) {
        await h.markConsumed(job); // the message is lost: nobody ever processes it
      } else {
        await h.deliverJob(job);
        await h.markConsumed(job);
      }
    }
    // 8 of 10 chunks done; the run is RUNNING, nothing is pretended
    expect((await h.pool.query(`select state, chunks_done from rescore_runs where run_id = $1`, [runId])).rows[0]).toEqual({ state: 'RUNNING', chunks_done: 8 });
    expect(await scoresIn(examId)).toBe(800);
    expect(await h.events('rescore.completed', examId)).toHaveLength(0);
    expect(await jobsOf(examId, NORMALISE)).toHaveLength(0); // no normalisation over a partly scored key

    // the watchdog notices the lost messages and re-enqueues exactly the pending chunks
    const tick = await watchdogTick(h.pool, h.deps, { stallMs: 0, alertAfterMs: 3_600_000, requeueLimit: 100 });
    expect(tick.requeuedChunks).toBe(2);
    expect((await jobsOf(examId, RESCORE)).map(chunkNoOf).sort()).toEqual([7, 8]);
    await h.pump({ only: RESCORE });
    // and once more for good measure: stale duplicates are no-ops
    await watchdogTick(h.pool, h.deps, { stallMs: 0, alertAfterMs: 3_600_000, requeueLimit: 100 });
    expect(await jobsOf(examId, RESCORE)).toHaveLength(0);

    expect((await h.pool.query(`select state, chunks_done, chunks_total from rescore_runs where run_id = $1`, [runId])).rows[0]).toEqual({ state: 'SCORED', chunks_done: 10, chunks_total: 10 });
    expect(await scoresIn(examId)).toBe(1000);
    expect((await h.pool.query(`select count(*)::int as n from (select sheet_id, key_version from scores where exam_id = $1 group by 1, 2 having count(*) > 1) d`, [examId])).rows[0].n).toBe(0);
    expect((await h.pool.query(`select sum(scored)::int as n from rescore_chunks where run_id = $1`, [runId])).rows[0].n).toBe(1000);
    const done = await h.events('rescore.completed', examId);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ keyVersion: 1, scored: 1000 });
    // exactly one provisional normalisation RUN (the watchdog above re-sent its job as well: harmless, the run row is locked per batch)
    expect((await h.pool.query(`select count(*)::int as n from norm_runs where exam_id = $1`, [examId])).rows[0].n).toBe(1);
    expect(await h.events('rescore.started', examId)).toHaveLength(1);
    const inv = await scoringInvariants(h.pool, examId);
    expect(inv.checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('a run that makes no progress raises ops.alert (once per period) and the manual resume re-enqueues its chunks', async () => {
    const examId = 'crash-b';
    const { runId } = await seed(examId, 200, 100);
    await h.pump({ only: RESCORE, maxJobs: 1 }); // one of two chunks done, then everything stops
    await h.pool.query(`update outbox set published_at = now() where body->>'examId' = $1 and exchange = 'ph.jobs'`, [examId]); // the remaining message is lost
    await h.pool.query(`update rescore_runs set started_real_at = now() - interval '10 minutes' where run_id = $1`, [runId]);
    const first = await watchdogTick(h.pool, h.deps, { stallMs: 0, alertAfterMs: 5 * 60_000, requeueLimit: 10 });
    expect(first.alerts).toBe(1);
    expect(first.requeuedChunks).toBe(1);
    const second = await watchdogTick(h.pool, h.deps, { stallMs: 3_600_000, alertAfterMs: 5 * 60_000, requeueLimit: 10 });
    expect(second.alerts).toBe(0); // not again within the period
    const alerts = (await h.events('ops.alert', examId)).filter((a) => a.kind === 'RESCORE_STUCK');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'critical', service: 'scoring', subject: runId });

    // manual resume (POST /scoring/rescore): re-enqueues what is pending; finishing the run then works
    const { resumeRun } = await import('../../services/scoring/rescore');
    const { withTx } = await import('@ph/kernel');
    const r = await withTx(h.pool, (tx) => resumeRun(tx, h.deps, examId));
    expect(r).toMatchObject({ state: 'RUNNING', chunksTotal: 2, chunksDone: 1, requeuedChunks: 1 });
    await h.pump({ only: RESCORE });
    expect((await h.pool.query(`select state from rescore_runs where run_id = $1`, [runId])).rows[0].state).toBe('SCORED');
    // resuming a finished run audits it: nothing to repair
    expect(await withTx(h.pool, (tx) => resumeRun(tx, h.deps, examId))).toMatchObject({ state: 'SCORED', requeuedChunks: 0, repairedScores: 0 });
  });

  it('REAL kill -9 of a worker process mid-chunk: Postgres rolls the half-done chunk back; the redelivery completes it', async () => {
    const examId = 'crash-c';
    const { runId, world } = await seed(examId, 400, 100);
    const code = await runChild(h.db.url, 'chunk', runId, '2');
    expect(code).toEqual({ code: null, signal: 'SIGKILL' });
    expect((await h.pool.query(`select state from rescore_chunks where run_id = $1 and chunk_no = 2`, [runId])).rows[0].state).toBe('PENDING');
    expect(await scoresIn(examId)).toBe(0); // the child had written 100 scores inside its transaction: all gone
    expect((await h.pool.query(`select chunks_done from rescore_runs where run_id = $1`, [runId])).rows[0].chunks_done).toBe(0);
    await h.pump({ only: RESCORE });
    expect(await scoresIn(examId)).toBe(world.sheets.length);
    expect((await h.pool.query(`select state from rescore_runs where run_id = $1`, [runId])).rows[0].state).toBe('SCORED');
  });

  it('a normalisation job whose message was lost is re-sent by the watchdog and the run finishes exactly once', async () => {
    const examId = 'crash-f';
    await seed(examId, 150, 75);
    await h.pump({ only: RESCORE });
    const job = (await jobsOf(examId, NORMALISE))[0]!;
    const normRunId = (job.env.payload as { normRunId: string }).normRunId;
    await h.markConsumed(job); // lost: nobody will ever process it
    expect((await h.pool.query(`select state from norm_runs where norm_run_id = $1`, [normRunId])).rows[0].state).toBe('RUNNING');
    const tick = await watchdogTick(h.pool, h.deps, { stallMs: 0, alertAfterMs: 3_600_000, requeueLimit: 10 });
    expect(tick.requeuedNormJobs).toBeGreaterThanOrEqual(1); // (the sweep covers every exam in this database)
    const resent = await jobsOf(examId, NORMALISE);
    expect(resent).toHaveLength(1);
    expect(resent[0]!.id).not.toBe(job.id); // a fresh message id: the outbox/inbox would swallow a repeat of the old one
    await h.pump();
    expect((await h.pool.query(`select state, eligible_count from norm_runs where norm_run_id = $1`, [normRunId])).rows[0]).toEqual({ state: 'DONE', eligible_count: 150 });
    expect(await h.events('norm.completed', examId)).toHaveLength(1);
    expect((await h.events('marks.published', examId)).flatMap((e) => e.items)).toHaveLength(150);
  });

  it('REAL kill -9 in the middle of a normalisation run: nothing half-stored; the redelivered job computes it once', async () => {
    const examId = 'crash-d';
    const { runId } = await seed(examId, 300, 150);
    await h.pump({ only: RESCORE });
    const job = (await jobsOf(examId, NORMALISE))[0]!;
    const normRunId = (job.env.payload as { normRunId: string }).normRunId;
    const code = await runChild(h.db.url, 'norm', normRunId);
    expect(code).toEqual({ code: null, signal: 'SIGKILL' });
    expect((await h.pool.query(`select count(*)::int as n from norm_marks where norm_run_id = $1`, [normRunId])).rows[0].n).toBe(0);
    expect((await h.pool.query(`select computed_at, state from norm_runs where norm_run_id = $1`, [normRunId])).rows[0]).toMatchObject({ computed_at: null, state: 'RUNNING' });
    expect(await h.events('norm.completed', examId)).toHaveLength(0);
    await h.deliverJob(job);
    expect((await h.pool.query(`select count(*)::int as n from norm_marks where norm_run_id = $1`, [normRunId])).rows[0].n).toBe(300);
    expect(await h.events('norm.completed', examId)).toHaveLength(1);
    expect(runId).toBeTruthy();
  });

  it('normalisation job: a crash after the marks are stored, or between marks.published batches, resumes where it stopped (each sheet published once)', async () => {
    const examId = 'crash-e';
    const { world } = await seed(examId, 1200, 600);
    await h.pump({ only: RESCORE });
    const job = (await jobsOf(examId, NORMALISE))[0]!;
    const normRunId = (job.env.payload as { normRunId: string }).normRunId;

    // 1) dies right after the snapshot transaction committed
    faults.afterCompute = () => {
      throw new Error('worker died after compute');
    };
    await expect(runNormalisationJob(h.pool, h.deps, normRunId)).rejects.toThrow(/died after compute/);
    delete faults.afterCompute;
    expect((await h.pool.query(`select computed_at is not null as computed, batches_emitted from norm_runs where norm_run_id = $1`, [normRunId])).rows[0]).toEqual({ computed: true, batches_emitted: 0 });
    // 2) dies between batch 0 and batch 1 (1200 sheets = 3 batches of <= 500)
    faults.beforeBatch = (n) => {
      if (n === 1) throw new Error('worker died between batches');
    };
    await expect(runNormalisationJob(h.pool, h.deps, normRunId)).rejects.toThrow(/between batches/);
    delete faults.beforeBatch;
    expect((await h.pool.query(`select batches_emitted, state from norm_runs where norm_run_id = $1`, [normRunId])).rows[0]).toEqual({ batches_emitted: 1, state: 'RUNNING' });
    // 3) two workers get the redelivery at once: one works, the other finds the row locked and leaves
    const results = await Promise.all([runNormalisationJob(h.pool, h.deps, normRunId), runNormalisationJob(h.pool, h.deps, normRunId)]);
    expect(results).toContain('DONE');
    expect((await h.pool.query(`select batches_emitted, batches_total, state from norm_runs where norm_run_id = $1`, [normRunId])).rows[0]).toEqual({ batches_emitted: 3, batches_total: 3, state: 'DONE' });
    expect(await runNormalisationJob(h.pool, h.deps, normRunId)).toBe('DONE'); // a late duplicate: nothing more

    const pub = (await h.events('marks.published', examId)).filter((e) => e.normRunId === normRunId);
    expect(pub.map((e) => e.items.length)).toEqual([500, 500, 200]);
    const ids = pub.flatMap((e) => e.items.map((i: { sheetId: string }) => i.sheetId));
    expect(new Set(ids).size).toBe(1200);
    expect(ids.sort()).toEqual(world.sheets.map((s) => s.sheetId).sort());
    expect(await h.events('norm.completed', examId)).toHaveLength(1);
    const inv = await scoringInvariants(h.pool, examId);
    expect(inv.checks.filter((c) => !c.ok)).toEqual([]);
  });
});

/** Runs the crash child (tsx) and resolves with how it ended. */
function runChild(url: string, mode: 'chunk' | 'norm', ...args: string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    // node itself (not the tsx wrapper, which would relay the kill as exit code 137): the killed process IS the child
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/integration/scoring-crash-child.ts'), url, mode, ...args], { stdio: ['ignore', 'inherit', 'inherit'], cwd: process.cwd() });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
}
