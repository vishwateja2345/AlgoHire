/**
 * Scenario 11 - a scoring worker crashes halfway through re-scoring.
 *
 * Purpose
 *   "A scoring worker crashes halfway through re-scoring 3 lakh sheets." The run must complete with no sheet scored twice and none missed: scores are
 *   unique per (sheet, key version) in the database, a chunk is claimed once (PENDING -> DONE) inside the same transaction as its scores, and a lost
 *   message is re-sent by a watchdog. Marks are numbers a person can appeal: a lost or doubled score is a wrong result.
 *
 * Injected faults (real SIGKILLs of the scoring worker, through the ops API's chaos controls; the supervisor / docker restarts it)
 *   K1  `crash-after` the key announcement, its finalisation and half of the chunks have been handled, AFTER their effects committed but BEFORE the message is
 *       acknowledged: the broker redelivers the last chunk to the next worker (the duplicate delivery must change nothing);
 *   K2  (4+ chunks) `crash-now`, whatever the worker is doing, right after it came back (possibly in the middle of a chunk's transaction: rolled back);
 *   K3  (8+ chunks) `crash-after` BEFORE the handler of the next message (a message taken off the queue and not even started).
 *   D   after every restart the results desk asks for the run to be resumed (POST scoring/rescore): each chunk still pending is sent a SECOND time,
 *       next to the message the queue already holds (two deliveries of one chunk, one of them racing the restarted worker).
 *   The sheets are uploaded and read before key v1 exists; v1 runs the first scoring pass and v2 (answers changed, a question dropped) is the re-score
 *   that is interrupted. v2 is declared FINAL the moment it is published, so the publication gate is asked (stage a revision) while the re-score is
 *   still running, after every kill, and again once it has finished but no FINAL normalisation exists.
 *
 * Checked: the worker really died and came back (a new process instance after every kill); the re-score run of v2 finished all of its chunks and
 *   the chunks together scored exactly n sheets (none twice, none missed); every sheet has its score at v1 and at v2 (summary: scored n / n, nothing
 *   pending); the saga announced started / completed exactly once; nothing was dead-lettered; the provisional normalisation that follows
 *   (possibly also interrupted) published each batch of marks once and every mark, raw and normalised, equals the oracle; every candidate's explanation
 *   equals the oracle's; invariant 6: the results desk refused to stage a revision at every attempt before the FINAL normalisation existed (naming
 *   scoring as the reason), a FINAL normalisation requested during the re-score is refused, and once the interrupted run is complete the FINAL
 *   normalisation is accepted, equals the oracle, and no blocker about the marks is left.
 *
 * Invariants covered: 4 (no sheet scored twice, none lost), 5 (marks still trace to image, key and spec after the crash), 6 (no result before every
 *   sheet is scored against the final key), plus the saga's "clear answer for what happens when a step fails".
 * Scale (sheets / chunks of 1,000): tiny 1,100/2 | small 3,500/4 | medium 12,000/12 | large 60,000/60 | full 300,000/300 (3 lakh as in the brief).
 *   The chunk size is a service setting (RESCORE_CHUNK_SIZE, default 1,000): the scenario reads the chunk count from the first scoring pass.
 */
import type { Scenario } from '../lib/runner';
import {
  GATE_CODES_OF_THE_MARKS,
  KillProbe,
  SCORING_SIDE_CODES,
  chooseRevision,
  diffMarks,
  ledgerEvents,
  listRevisions,
  marksOfRun,
  oracleNormalise,
  oracleRaw,
  oracleSheets,
  patient,
  publishRevision,
  rate,
  requestNormRun,
  scoreFirstKey,
  settleGate,
  settleScoring,
  stageRevision,
  tryReq,
  verifyExplanations,
  waitNormRun,
  waitRescoreRun,
  withdrawRevision,
} from '../lib/scanworld';
import type { GateAnswer } from '../lib/scanworld';
import { until } from '../lib/http';
import { crashAfterMessages } from '../lib/world';

export const scenario11: Scenario = {
  id: 11,
  slug: 'scoring-worker-crash-mid-rescore',
  title: 'A scoring worker crashes halfway through re-scoring: no sheet scored twice, none missed',
  invariants: [4, 5, 6],
  level: 'strong',
  async run(ctx) {
    const n = ctx.pick({ tiny: 1100, small: 3500, medium: 12000, large: 60000, full: 300000 });
    const first = await scoreFirstKey(ctx, n);
    const { w, plan, key } = first;
    const exam = `/api/v1/exams/${w.examId}`;
    const chunks = first.v1Chunks;
    ctx.log(`the first scoring pass was cut into ${chunks} chunk(s): the re-score of the revised key will be too`);
    const sheets = oracleSheets(w, plan, plan.sheets.map((s) => s.rollNo));
    const raw1 = oracleRaw(sheets, key);
    const norm1 = oracleNormalise(sheets, raw1);

    const worker = 'scoring-worker';
    const rev = chooseRevision(ctx.rng, key, w.shifts);
    const raw2 = oracleRaw(sheets, rev.next);
    const norm2 = oracleNormalise(sheets, raw2);

    /* ------------------------------------------------------------ revise the key while killing the worker */
    const t0 = Date.now();
    const probe = await KillProbe.start(w, worker);
    /** is the re-score of v2 still unfinished? (an unfinished run can only get closer to its end: "incomplete before and after a request" means "incomplete during it") */
    const rescoreIncomplete = async (): Promise<boolean> => {
      const run = ((await patient(() => w.staff.results.get(`${exam}/scoring/runs`))).body as { runs: Array<{ keyVersion: number; state: string; chunksDone: number; chunksTotal: number }> }).runs.find((r) => r.keyVersion === 2);
      return !run || !((run.state === 'SCORED' || run.state === 'DONE') && run.chunksDone === run.chunksTotal);
    };
    const gate: Array<GateAnswer & { mustRefuse: boolean }> = [];
    const attemptGate = async (): Promise<void> => {
      const before = await rescoreIncomplete();
      const a = await stageRevision(w);
      const after = await rescoreIncomplete();
      if (a.revision !== undefined) await withdrawRevision(w, a.revision, 'scenario 11: the gate was only being tested, nothing is to be published');
      gate.push({ ...a, mustRefuse: before && after });
    };
    let finalDuringRun: { status: number; body: any; mustRefuse: boolean } | undefined;
    let resent = 0;
    await ctx.step(`the revised key is published and the scoring worker is killed ${chunks >= 8 ? 3 : chunks >= 4 ? 2 : 1} time(s) while it re-scores ${n} sheets`, async () => {
      const armNext = async (k: number): Promise<void> => {
        // the key announcement, its finalisation and half of the chunks have been handled: the effects of the last one are committed, its message is not acknowledged
        if (k === 0) await crashAfterMessages(ctx, worker, 2 + Math.max(1, Math.ceil(chunks / 2)), 'after-handler');
        else if (k === 1 && chunks >= 4) await w.stack.chaos.call(worker, 'crash-now');
        else if (k === 2 && chunks >= 8) await crashAfterMessages(ctx, worker, 1, 'before-handler');
      };
      await armNext(0);
      const pub = await publishRevision(w, rev.changes, 'Revised key: three answers corrected, one question dropped');
      ctx.eq('the revision is version 2', pub.version, 2);
      // the board declares the revised key final at once: from here on only "every sheet scored against v2, normalised for good" may open the gate
      await patient(() => w.staff.keyExpert.post(`${exam}/keys/versions/2/finalise`, {}));
      // the desk, impatient, asks for the run to be resumed straight away: every chunk still pending is sent a SECOND time, next to the message the queue already holds
      const resumed = await until('scoring has planned the run and the desk can resume it', async () => {
        const r = await tryReq(() => w.staff.results.post(`${exam}/scoring/rescore`, {}));
        return r.status === 200 ? (r.body as { requeuedChunks: number }) : undefined;
      }, { timeoutMs: 90_000, everyMs: 300 });
      resent += resumed.requeuedChunks;
      await attemptGate();
      const before = await rescoreIncomplete();
      const asked = await requestNormRun(w, { keyVersion: 2, final: true });
      finalDuringRun = { ...asked, mustRefuse: before && (await rescoreIncomplete()) };
      await probe.drive({
        done: async () => !(await rescoreIncomplete()),
        onRestart: async (k) => {
          await armNext(k);
          await attemptGate();
          // the desk, impatient, asks for the run to be resumed: every chunk still pending is sent AGAIN, next to the message the queue already holds
          const r = (await patient(() => w.staff.results.post(`${exam}/scoring/rescore`, {}))).body as { requeuedChunks: number };
          resent += r.requeuedChunks;
        },
      });
    });
    const kills = probe.kills;
    ctx.check('the worker really was killed (a new process instance took over) at least once while the run was in progress', kills.length >= 1, { kills });
    const strict = gate.filter((a) => a.mustRefuse);
    ctx.log(`publication gate during the re-score: ${gate.length} attempt(s), ${strict.length} made while the final key was provably not fully scored; reasons seen: ${[...new Set(gate.flatMap((a) => a.codes))].join(', ')}`);
    ctx.check(
      'invariant 6: while the final key was only partly scored (also after every kill) the results desk never staged a revision, and named the marks as the reason',
      gate.length >= 1 && gate.every((a) => a.status === 409 || !a.mustRefuse) && strict.every((a) => a.status === 409 && a.body?.error?.code === 'PREFLIGHT_FAILED' && a.codes.some((c) => SCORING_SIDE_CODES.has(c))),
      gate.map((a) => ({ status: a.status, codes: a.codes, mustRefuse: a.mustRefuse })),
    );
    const dur = finalDuringRun!;
    ctx.check(
      'a FINAL normalisation asked for while the re-score was running (or the worker was down) is refused with its reasons, not queued',
      !dur.mustRefuse || (dur.status === 409 && dur.body?.error?.code === 'FINAL_NORMALISATION_REFUSED' && Array.isArray(dur.body?.reasons) && dur.body.reasons.length > 0),
      dur,
    );
    ctx.check('no revision is staged or published (only tests of the gate, taken back at once)', (await listRevisions(w)).every((r) => r.status === 'WITHDRAWN'), await listRevisions(w));

    /* ------------------------------------------------------------ nothing scored twice, nothing missed */
    await ctx.step('the run completed: every chunk done, every sheet scored exactly once', async () => {
      const { run: rescore } = await waitRescoreRun(w, 2);
      const runs = (await patient(() => w.staff.results.get(`${exam}/scoring/runs`))).body as { runs: Array<{ keyVersion: number; total: number; chunksTotal: number; chunksDone: number; scoredByChunks: number }> };
      const r2 = runs.runs.find((r) => r.keyVersion === 2)!;
      ctx.eq('chunks done = chunks planned = as many as the first pass', [r2.chunksDone, r2.chunksTotal, rescore.chunksDone], [chunks, chunks, chunks]);
      ctx.eq('the chunks together scored exactly n sheets (a redelivered chunk scored nothing again, none was skipped)', [r2.total, r2.scoredByChunks], [n, n]);
      const sc = await settleScoring(w, (s) => s.keyVersions.length === 2 && s.keyVersions[1]!.scored === n && s.pendingScoring === 0);
      ctx.eq('scores per key version: n at v1 (untouched by the crash) and n at v2, nothing pending, n sheets known', [sc.keyVersions.map((k) => k.scored), sc.pendingScoring, sc.sheets.known], [[n, n], 0, n]);
      const evs = await ledgerEvents<{ keyVersion: number; scored?: number; total?: number; durationMs?: number }>(w, ['rescore.started', 'rescore.completed']);
      const started = evs.filter((e) => e.type === 'rescore.started' && e.payload.keyVersion === 2);
      const done = evs.filter((e) => e.type === 'rescore.completed' && e.payload.keyVersion === 2);
      ctx.eq('started and completed were announced exactly once each, with the full count', [started.length, started[0]?.payload.total, done.length, done[0]?.payload.scored], [1, n, 1, n]);
      ctx.log(`re-score of ${n} sheets in ${chunks} chunk(s) with ${kills.length} kill(s): ${done[0]?.payload.durationMs ?? '?'} ms by the platform, ${((Date.now() - t0) / 1000).toFixed(1)}s from the client = ${rate(n, Date.now() - t0)} sheets/s including restarts; ${resent} pending chunk(s) were sent a second time on request`);
      const finished = (await patient(() => w.staff.results.post(`${exam}/scoring/rescore`, {}))).body as { state: string; requeuedChunks: number; repairedScores: number };
      ctx.eq('asking for the finished run to be resumed finds nothing to do: no chunk is sent again, no score needs repairing', [finished.requeuedChunks, finished.repairedScores], [0, 0]);
      for (const queue of ['jobs.scoring.rescore', 'jobs.scoring.normalise', 'q.scoring.keys']) {
        const dlq = (await w.staff.admin.get(`/api/v1/ops/dlq/${queue}`, { query: { limit: 100 } })).body as { messages: unknown[] };
        ctx.eq(`nothing of this exam is in the dead-letter queue of ${queue}`, dlq.messages.filter((m) => JSON.stringify(m).includes(w.examId)).length, 0);
      }
    });

    /* ------------------------------------------------------------ the marks that follow are right */
    await ctx.step('the normalisation after the interrupted re-score is complete and equals the oracle; explanations too', async () => {
      const run2 = await waitNormRun(w, 2, { final: false, eligible: n });
      const m2 = await marksOfRun(w, run2.normRunId);
      ctx.eq('every sheet has one mark, none twice, each batch of marks published once', [m2.marks.length, m2.duplicates, m2.events], [n, 0, Math.ceil(n / 500)]);
      const bad = diffMarks(m2.marks, raw2, norm2);
      ctx.check('every v2 mark (raw and normalised, exact) equals the oracle', bad.length === 0, bad.slice(0, 5));
      const v = verifyExplanations({ marks: m2.marks, sheets, prevKey: key, nextKey: rev.next, prevKeyVersion: 1, prevRaw: raw1, nextRaw: raw2, prevNorm: norm1, nextNorm: norm2 });
      ctx.check(`every candidate's explanation equals the oracle (${v.affected} affected, ${v.unaffected} not)`, v.bad.length === 0, v.bad.slice(0, 4));
      ctx.check('the marks still name the key version, spec version and norm run that produced them', run2.keyVersion === 2 && run2.specVersion === 1 && !run2.final, run2);
    });

    /* ------------------------------------------------------------ invariant 6: now that the final key is scored everywhere, the FINAL normalisation and the gate follow */
    await ctx.step('the final key is scored everywhere after the crash: the FINAL normalisation is accepted, equals the oracle, and the gate no longer names the marks', async () => {
      const req = await requestNormRun(w, { keyVersion: 2, final: true });
      ctx.eq('the FINAL normalisation is accepted (final key, every sheet scored, scanning complete)', req.status, 202);
      const fin = await waitNormRun(w, 2, { final: true, normRunId: req.body.normRunId });
      ctx.eq('it covers every sheet', fin.eligible, n);
      const mf = await marksOfRun(w, fin.normRunId);
      ctx.eq('one final mark per sheet, none twice', [mf.marks.length, mf.duplicates], [n, 0]);
      const bad = diffMarks(mf.marks, raw2, norm2);
      ctx.check('every final mark equals the oracle', bad.length === 0, bad.slice(0, 5));
      const settled = (a: GateAnswer) => a.status === 202 || !a.codes.some((c) => GATE_CODES_OF_THE_MARKS.has(c));
      const open = await settleGate(w, settled);
      ctx.check('no blocker about the marks remains (a revision is staged for a minute nobody can see yet, and taken back)', settled(open), open);
    });
  },
};
