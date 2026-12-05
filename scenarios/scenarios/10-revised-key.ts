/**
 * Scenario 10 - the revised key changes 3 answers and drops 1 question: every affected sheet is re-scored, normalisation is recomputed, and each
 * candidate can see why their marks changed.
 *
 * Purpose
 *   "We publish a provisional key, take objections, then publish a revised key. Sometimes a question has two correct answers. Sometimes we drop a
 *   question, and then everyone gets the mark for it." Last year a revised key reached two shifts out of three. Here a key version is ONE global set,
 *   scoring against it is a run over every shift, and every mark names the sheet image, key version and normalisation version that produced it
 *   (invariant 5). "Why did my marks change between the provisional and the final result?" is answered per candidate (`explain`).
 *
 * What is done
 *   The sheets are uploaded and read before any key exists; key v1 starts the first scoring pass (a chunked saga) and the automatic provisional
 *   normalisation. Then key v2 REVISES it: one answer changed and one also-accepted option in shift 1, one answer changed and one question dropped
 *   in shift 2; shift 3's paper is untouched. v2 is announced, every sheet is re-scored, normalisation is recomputed, and v2 is finalised and run
 *   as the FINAL normalisation. (A key version is scored in full: every sheet gets its score at v2, unaffected ones with the very same raw marks, so
 *   "unaffected" shows as a zero raw delta and an explanation without reasons, not as a missing score.) Last, a result is staged for v2 and the board
 *   forces one more correction (v3) over the final key: the staged result is withdrawn by the system and the gate shuts again.
 *
 * Checked against the independent oracle (own scoring, own BigInt normalisation, own explanation), for EVERY sheet
 *   v1 and v2 raw marks (correct / wrong / blank / bonus) and normalised marks equal the oracle exactly (round half up at 2 dp); the statistics per
 *   shift equal the oracle's; the shift whose paper did not change keeps its raw marks but is normalised again with new overall statistics;
 *   unaffected sheets (no changed question moved them) have an explanation with no reasons and a zero raw delta; each affected candidate's explanation
 *   names exactly the changed questions that moved THEIR marks (kind, key before / after, what they answered, the change it caused), the deltas add up
 *   to the raw delta and point at the marks of the earlier run; candidates see the same through GET scoring/marks/me, with a trace to the sheet
 *   image (SHA-256 of the image the hub rendered), key version, spec version and norm run; every sheet was scored once per key version by exactly
 *   as many chunk messages as there are chunks; the FINAL run over v2 equals the oracle and consumed the same input as the provisional one, and its
 *   marks trace to image, key and spec; invariant 6: staging a result is refused (with the reasons) before the key is final, with a provisional run, and
 *   once the key moved on after the final run; it is accepted only for the final key scored everywhere and normalised for good.
 *
 * Invariants covered: 4 (scored once per key version), 5 (every mark traces to image, key version, normalisation version), 6 (the final run
 * is made only over a final key; no result before every sheet is scored against the final key; candidates see no final mark before publication).
 * Scale (sheets): tiny 90 | small 900 | medium 3,000 | large 12,000 | full 300,000 (3 lakh, the brief's number; at the simulator's render rate
 * of ~100 sheets/s the upload alone takes about an hour).
 */
import type { Scenario } from '../lib/runner';
import {
  GATE_CODES_OF_THE_MARKS,
  chooseRevision,
  diffMarks,
  diffStats,
  finaliseKey,
  imageShaOf,
  ledgerEvents,
  listRevisions,
  marksOfRun,
  oracleNormalise,
  oracleRaw,
  oracleSheets,
  candidateTokensOf,
  patient,
  publishRevision,
  rate,
  requestNormRun,
  scoreFirstKey,
  settleGate,
  sheetView,
  stageRevision,
  verifyExplanations,
  waitNormRun,
  waitRescoreRun,
} from '../lib/scanworld';
import type { GateAnswer, PublishedMark } from '../lib/scanworld';
import { until } from '../lib/http';
import { mapPool } from '../lib/world';

export const scenario10: Scenario = {
  id: 10,
  slug: 'revised-key-rescore-explain',
  title: 'The revised key changes 3 answers and drops 1 question: affected sheets are re-scored, normalisation recomputed, every candidate sees why',
  invariants: [4, 5, 6],
  level: 'minimum',
  async run(ctx) {
    const n = ctx.pick({ tiny: 90, small: 900, medium: 3000, large: 12000, full: 300000 });
    const first = await scoreFirstKey(ctx, n);
    const { w, plan, key } = first;
    const exam = `/api/v1/exams/${w.examId}`;
    const sheets = oracleSheets(w, plan, plan.sheets.map((s) => s.rollNo));
    const spec = new Map(plan.sheets.map((s) => [s.rollNo, s]));
    const raw1 = oracleRaw(sheets, key);
    const norm1 = oracleNormalise(sheets, raw1);

    await ctx.step('key v1: every mark and every statistic equals the oracle', async () => {
      const m1 = await marksOfRun(w, first.v1Run.normRunId);
      ctx.eq('one mark per sheet, none twice', [m1.marks.length, m1.duplicates], [n, 0]);
      const bad = diffMarks(m1.marks, raw1, norm1);
      ctx.check('v1 raw and normalised marks equal the oracle for every sheet', bad.length === 0, bad.slice(0, 5));
      const badStats = diffStats(first.v1Run, norm1);
      ctx.check('v1 shift and overall statistics equal the oracle', badStats.length === 0, badStats);
    });

    /* ------------------------------------------------------------ the revised key */
    const rev = chooseRevision(ctx.rng, key, w.shifts);
    const untouchedShift = w.shifts.find((s) => !rev.changes.some((c) => c.shift === s))!;
    const pub = await ctx.step('the key experts publish the revised key: 3 answers changed, 1 question dropped', async () => {
      ctx.log(rev.touched.map((t) => `shift ${t.shift} Q${t.q}: ${t.before} -> ${t.after} (${t.kind})`).join('; '));
      const r = await publishRevision(w, rev.changes, 'Revised after objections: three answers corrected, one question dropped');
      const sortKey = (x: { shift: number; q: number }) => x.shift * 1000 + x.q;
      ctx.eq(
        'the keys service records exactly these four changes (before / after)',
        [...r.changes].sort((a, b) => sortKey(a) - sortKey(b)).map((c) => [c.shift, c.q, c.before, c.after]),
        [...rev.touched].sort((a, b) => sortKey(a) - sortKey(b)).map((c) => [c.shift, c.q, c.before, c.after]),
      );
      const stored = (await w.staff.keyExpert.get(`${exam}/keys/versions/${r.version}`)).body as { shifts: Record<string, string[]> };
      ctx.eq('version 2 holds the complete key of every shift (one global set)', stored.shifts, Object.fromEntries(Object.entries(rev.next).map(([s, v]) => [s, v])));
      return r;
    });
    ctx.eq('the revision is version 2', pub.version, 2);

    const t0 = Date.now();
    const { run: rescore } = await waitRescoreRun(w, 2);
    const rescoreMs = Date.now() - t0;
    const run2 = await waitNormRun(w, 2, { final: false, eligible: n });

    await ctx.step('every sheet was re-scored once, by as many chunk jobs as there are chunks', async () => {
      const runs = (await patient(() => w.staff.results.get(`${exam}/scoring/runs`))).body as { runs: Array<{ keyVersion: number; total: number; chunksTotal: number; chunksDone: number; scoredByChunks: number; state: string }> };
      const r2 = runs.runs.find((r) => r.keyVersion === 2)!;
      ctx.eq('the v2 run covered all sheets and every chunk scored its range exactly once', [r2.total, r2.chunksDone, r2.chunksTotal, r2.scoredByChunks], [n, rescore.chunksTotal, rescore.chunksTotal, n]);
      const sc = (await patient(() => w.staff.results.get(`${exam}/scoring/summary`))).body;
      ctx.eq('scores per key version: n at v1 and n at v2, nothing pending', [sc.keyVersions.map((k: { scored: number }) => k.scored), sc.pendingScoring], [[n, n], 0]);
      const evs = await ledgerEvents<{ keyVersion: number; scored?: number; total?: number; durationMs?: number }>(w, ['rescore.started', 'rescore.completed']);
      const done = evs.filter((e) => e.type === 'rescore.completed' && e.payload.keyVersion === 2);
      const started = evs.filter((e) => e.type === 'rescore.started' && e.payload.keyVersion === 2);
      ctx.eq('the saga announced itself once: started (all sheets), completed (all scored)', [started.length, started[0]?.payload.total, done.length, done[0]?.payload.scored], [1, n, 1, n]);
      ctx.log(`re-scoring: ${n} sheets in ${rescore.chunksTotal} chunk(s): ${done[0]?.payload.durationMs ?? '?'} ms by the platform's clock = ${rate(n, done[0]?.payload.durationMs ?? 0)} sheets/s (seen from the client ${(rescoreMs / 1000).toFixed(1)}s after v2 appeared)`);
    });

    /* ------------------------------------------------------------ marks, normalisation, explanations: every sheet against the oracle */
    const raw2 = oracleRaw(sheets, rev.next);
    const norm2 = oracleNormalise(sheets, raw2);
    const m2 = await marksOfRun(w, run2.normRunId);
    await ctx.step('v2: raw and normalised marks of every sheet equal the oracle; normalisation was recomputed', async () => {
      ctx.eq('one mark per sheet, none twice', [m2.marks.length, m2.duplicates], [n, 0]);
      const bad = diffMarks(m2.marks, raw2, norm2);
      ctx.check('every v2 mark (raw, correct / wrong / blank / bonus, normalised at 2 dp half up) equals the oracle', bad.length === 0, bad.slice(0, 5));
      const badStats = diffStats(run2, norm2);
      ctx.check('v2 statistics per shift and overall equal the oracle (recomputed over the new raw marks)', badStats.length === 0, badStats);
      const moved = (shift: number) => norm1.shiftStats[shift]!.mean !== norm2.shiftStats[shift]!.mean || norm1.shiftStats[shift]!.sd !== norm2.shiftStats[shift]!.sd;
      ctx.eq(
        'the touched shifts have new statistics, the untouched shift keeps its raw statistics but is normalised against the new overall ones',
        [w.shifts.map((s) => run2.statistics!.shifts[String(s)]!.mean !== first.v1Run.statistics!.shifts[String(s)]!.mean || run2.statistics!.shifts[String(s)]!.sd !== first.v1Run.statistics!.shifts[String(s)]!.sd), run2.statistics!.overall.mean !== first.v1Run.statistics!.overall.mean],
        [w.shifts.map(moved), norm1.overall.mean !== norm2.overall.mean],
      );
      const frozen = m2.marks.filter((m) => m.shift === untouchedShift);
      ctx.check(
        `the sheets of the untouched shift ${untouchedShift} (${frozen.length}) keep their raw marks`,
        frozen.every((m) => m.rawX100 === raw1.get(m.rollNo)!.rawX100 && m.explain?.rawDeltaX100 === 0 && m.explain.reasons.length === 0),
        frozen.filter((m) => m.rawX100 !== raw1.get(m.rollNo)!.rawX100).slice(0, 3),
      );
    });

    await ctx.step('why did my marks change: every explanation equals the oracle, deltas add up to the raw change', async () => {
      const v = verifyExplanations({ marks: m2.marks, sheets, prevKey: key, nextKey: rev.next, prevKeyVersion: 1, prevRaw: raw1, nextRaw: raw2, prevNorm: norm1, nextNorm: norm2 });
      ctx.check(`all ${n} explanations are exactly the changed questions that moved each candidate's marks`, v.bad.length === 0, v.bad.slice(0, 4));
      ctx.log(`${v.affected} sheets are affected (raw marks changed), ${v.unaffected} are not; reasons by kind ${JSON.stringify(v.kinds)}`);
      ctx.check('every kind of change was exercised (answer changed, alternate accepted, question dropped) and some sheets were affected and some not', Object.keys(v.kinds).length === 3 && v.affected > 0 && v.unaffected > 0, v);
    });

    await ctx.step('invariant 5: every mark traces to its sheet image, key version and normalisation version', async () => {
      const m1 = await marksOfRun(w, first.v1Run.normRunId);
      const byRoll1 = new Map(m1.marks.map((m) => [m.rollNo, m]));
      const same = m2.marks.every((m) => byRoll1.get(m.rollNo)?.sheetId === m.sheetId && byRoll1.get(m.rollNo)?.imageSha256 === m.imageSha256 && !!m.imageKey);
      ctx.check('v1 and v2 marks of a candidate point at the same sheet and image', same, null);
      const pick = n > 400 ? m2.marks.filter((_, i) => i % Math.ceil(n / 400) === 0) : m2.marks;
      const wrong: string[] = [];
      await mapPool(pick, 12, async (m: PublishedMark) => {
        const view = await sheetView(w, m.rollNo);
        if (view.imageSha256 !== m.imageSha256 || m.imageSha256 !== imageShaOf(spec.get(m.rollNo)!, 'scan-hub') || view.sheetId !== m.sheetId) wrong.push(m.rollNo);
      });
      ctx.check(`the image hash of each mark is the hash of what the hub rendered and the scanning service stores (${pick.length} checked)`, wrong.length === 0, wrong.slice(0, 5));
      ctx.check('the run names its key version and normalisation spec version', run2.keyVersion === 2 && run2.specVersion === 1 && !run2.final, { run2 });
    });

    await ctx.step('candidates see the same through their own marks view, with the trace', async () => {
      const affected = m2.marks.filter((m) => m.explain && m.explain.rawDeltaX100 !== 0);
      const others = m2.marks.filter((m) => m.explain && m.explain.rawDeltaX100 === 0);
      const chosen = [...affected.slice(0, 12), ...others.slice(0, 4)];
      const tokens = await candidateTokensOf(w, chosen.map((m) => m.candidateId));
      const wrong: Array<{ rollNo: string; what: string }> = [];
      for (const m of chosen) {
        const mine = (await patient(() => tokens.get(m.candidateId)!.get(`${exam}/scoring/marks/me`))).body as {
          rawHistory: Array<{ keyVersion: number; rawX100: number; changeFromPrevious: null | { fromKeyVersion: number; rawDeltaX100: number; reasons: Array<{ q: number; deltaX100: number }> } }>;
          marks: Array<{ keyVersion: number; specVersion: number; normRunId: string; final: boolean; normalisedX100: number; trace: Record<string, unknown>; explain: null | { rawDeltaX100: number; reasons: Array<{ q: number; deltaX100: number }> } }>;
        };
        const e = m.explain!;
        const v2 = mine.marks.find((x) => x.keyVersion === 2);
        const h = mine.rawHistory;
        if (h.length !== 2 || h[0]!.rawX100 !== raw1.get(m.rollNo)!.rawX100 || h[1]!.rawX100 !== raw2.get(m.rollNo)!.rawX100) wrong.push({ rollNo: m.rollNo, what: 'raw history' });
        else if (h[1]!.changeFromPrevious?.rawDeltaX100 !== e.rawDeltaX100 || JSON.stringify(h[1]!.changeFromPrevious?.reasons.map((r) => [r.q, r.deltaX100])) !== JSON.stringify(e.reasons.map((r) => [r.q, r.deltaX100]))) wrong.push({ rollNo: m.rollNo, what: 'why the raw marks changed' });
        if (!v2 || v2.normalisedX100 !== m.normalisedX100 || v2.normRunId !== run2.normRunId || v2.specVersion !== 1 || v2.final) wrong.push({ rollNo: m.rollNo, what: 'normalised mark of v2' });
        else {
          if (v2.explain?.rawDeltaX100 !== e.rawDeltaX100 || JSON.stringify(v2.explain?.reasons.map((r) => [r.q, r.deltaX100])) !== JSON.stringify(e.reasons.map((r) => [r.q, r.deltaX100]))) wrong.push({ rollNo: m.rollNo, what: 'explain of v2' });
          const t = v2.trace as { sheetId?: string; imageKey?: string; imageSha256?: string; keyVersion?: number; specVersion?: number; normRunId?: string };
          if (t.sheetId !== m.sheetId || t.imageKey !== m.imageKey || t.imageSha256 !== m.imageSha256 || t.keyVersion !== 2 || t.specVersion !== 1 || t.normRunId !== run2.normRunId) wrong.push({ rollNo: m.rollNo, what: 'trace' });
        }
        if (mine.marks.some((x) => x.final)) wrong.push({ rollNo: m.rollNo, what: 'a final mark is visible before publication' });
      }
      ctx.check(`${chosen.length} candidates (affected and unaffected) see their raw history, the reasons, the normalised mark and its trace`, wrong.length === 0, wrong.slice(0, 5));
    });

    /* ------------------------------------------------------------ invariant 6: the gate stays shut until the FINAL key is scored everywhere */
    await ctx.step('invariant 6: a result cannot be staged before the key is final and every sheet is scored against it', async () => {
      const notFinal = await requestNormRun(w, { keyVersion: 2, final: true });
      ctx.check(
        'a FINAL normalisation of a key that is not final is refused, with the reason',
        notFinal.status === 409 && notFinal.body?.error?.code === 'FINAL_NORMALISATION_REFUSED' && (notFinal.body.reasons as string[]).some((r) => r.includes('finalised')),
        notFinal,
      );
      const superseded = await requestNormRun(w, { keyVersion: 1, final: true });
      ctx.check(
        '... and so is a FINAL normalisation of the superseded version 1 (results are built on the newest key only)',
        superseded.status === 409 && (superseded.body.reasons as string[]).some((r) => r.includes('not the latest')),
        superseded,
      );
      const early = await stageRevision(w);
      ctx.check(
        'staging a result revision is refused by the publication gate: no final key, the normalisation on offer is provisional',
        early.status === 409 && early.body?.error?.code === 'PREFLIGHT_FAILED' && early.codes.includes('NO_FINAL_KEY') && early.codes.includes('NORM_RUN_NOT_FINAL'),
        early,
      );
      ctx.eq('nothing was staged', (await listRevisions(w)).length, 0);
    });

    /* ------------------------------------------------------------ finality */
    await ctx.step('v2 is finalised and the FINAL normalisation equals the oracle and the provisional run', async () => {
      await finaliseKey(w, 2);
      const unnormalised = await stageRevision(w);
      ctx.check(
        'the key is final but there is no FINAL normalisation yet: the gate is still shut (the run on offer is provisional), and it does not claim anything is unscored',
        unnormalised.status === 409 && unnormalised.codes.includes('NORM_RUN_NOT_FINAL') && !unnormalised.codes.includes('NO_FINAL_KEY') && !unnormalised.codes.includes('PENDING_SCORING'),
        unnormalised,
      );
      const req = await requestNormRun(w, { keyVersion: 2, final: true });
      ctx.eq('the FINAL normalisation is accepted (final key, everything scored, scanning complete)', req.status, 202);
      const fin = await waitNormRun(w, 2, { final: true, normRunId: req.body.normRunId });
      ctx.eq('same input as the provisional run (digest) and the same sheets', [fin.inputDigest, fin.eligible], [run2.inputDigest, n]);
      const mf = await marksOfRun(w, fin.normRunId);
      ctx.eq('one final mark per sheet, none twice', [mf.marks.length, mf.duplicates], [n, 0]);
      const bad = diffMarks(mf.marks, raw2, norm2);
      ctx.check('every final mark equals the oracle', bad.length === 0, bad.slice(0, 5));
      // invariant 5 on the marks that will be published: image (key and SHA-256 of what the hub rendered), key version, normalisation spec version and run
      const traced = n > 400 ? mf.marks.filter((_, i) => i % Math.ceil(n / 400) === 0) : mf.marks;
      const wrongTrace = traced.filter((m) => !m.imageKey || m.imageSha256 !== imageShaOf(spec.get(m.rollNo)!, 'scan-hub'));
      ctx.check(`every final mark traces to its sheet image, key v2 and normalisation spec v1 (${traced.length} checked)`, wrongTrace.length === 0 && fin.keyVersion === 2 && fin.specVersion === 1 && fin.final, { run: fin, wrong: wrongTrace.slice(0, 3).map((m) => m.rollNo) });

      // the gate opens when (and only when) the marks are final: whatever else it may still say, it no longer says anything about scoring or scanning
      const settled = (a: GateAnswer) => a.status === 202 || !a.codes.some((c) => GATE_CODES_OF_THE_MARKS.has(c));
      const open = await settleGate(w, settled);
      ctx.check('with the final key scored everywhere and the FINAL normalisation done, no blocker about the marks remains (a revision is staged for a minute nobody can see yet)', settled(open), open);
    });

    /* ------------------------------------------------------------ last year's failure: the key moves again after the final normalisation */
    await ctx.step('a result is staged for key v2, then the board corrects one more answer: the staged result is withdrawn by itself and the gate shuts until v3 is final and scored everywhere', async () => {
      const staged = await until('a revision can be staged for the final key v2', async () => {
        const a = await stageRevision(w);
        return a.status === 202 ? a : a.codes.some((c) => GATE_CODES_OF_THE_MARKS.has(c)) ? undefined : a;
      }, { timeoutMs: 120_000, everyMs: 1500 });
      ctx.check('the gate let the final result through (staged for a minute nobody can see yet)', staged.status === 202 && staged.revision !== undefined, staged);

      // a late correction of one answer in the shift the first revision never touched; v2 is final, so the board has to force it (the finalisation stays on record)
      let q = ctx.rng.int(1, w.questions);
      while (rev.next[untouchedShift]![q - 1]!.length !== 1) q = (q % w.questions) + 1;
      const entry = rev.next[untouchedShift]![q - 1]!;
      const v3 = await publishRevision(w, [{ shift: untouchedShift, q, answers: ['A', 'B', 'C', 'D'].find((o) => o !== entry)! }], 'Late correction of one answer after the final normalisation', { force: true });
      ctx.eq('the correction is version 3 (v2 stays on record as final)', v3.version, 3);

      const withdrawn = await until('the staged revision is withdrawn by the results service', async () => {
        const r = (await listRevisions(w)).find((x) => x.revision === staged.revision);
        return r?.status === 'WITHDRAWN' ? r : undefined;
      }, { timeoutMs: 120_000, everyMs: 1000 });
      const manifest = (await patient(() => w.staff.results.get(`${exam}/results/revisions/${staged.revision}`))).body as { status: string; withdrawReason: string | null; visible: boolean };
      ctx.check('the revision built on v2 is WITHDRAWN, with the reason, and is not visible', withdrawn.status === 'WITHDRAWN' && !manifest.visible && /newer answer-key version \(v3\)/.test(manifest.withdrawReason ?? ''), manifest);
      const shut = await stageRevision(w);
      ctx.check('the gate is shut again: v2 is final but v3 is the newest key, and nothing is scored against v3 for good yet', shut.status === 409 && shut.codes.some((c) => ['FINAL_KEY_NOT_LATEST', 'KEY_STATE_LAGGING', 'NORM_RUN_WRONG_KEY', 'NORM_RUN_STALE', 'PENDING_SCORING', 'RESCORE_RUNNING'].includes(c)), shut);
      ctx.check('no revision is staged or live', (await listRevisions(w)).every((r) => r.status === 'WITHDRAWN'), await listRevisions(w));
      await waitRescoreRun(w, 3);
      await waitNormRun(w, 3, { final: false, eligible: n });
    });
  },
};
