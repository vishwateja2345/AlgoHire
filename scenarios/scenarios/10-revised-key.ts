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
 *   as the FINAL normalisation.
 *
 * Checked against the independent oracle (own scoring, own BigInt normalisation, own explanation), for EVERY sheet
 *   v1 and v2 raw marks (correct / wrong / blank / bonus) and normalised marks equal the oracle exactly (round half up at 2 dp); the statistics per
 *   shift equal the oracle's; the shift whose paper did not change keeps its raw marks but is normalised again with new overall statistics;
 *   unaffected sheets (no changed question moved them) have an explanation with no reasons and a zero raw delta; each affected candidate's explanation
 *   names exactly the changed questions that moved THEIR marks (kind, key before / after, what they answered, the change it caused), the deltas add up
 *   to the raw delta and point at the marks of the earlier run; candidates see the same through GET scoring/marks/me, with a trace to the sheet
 *   image (SHA-256 of the image the hub rendered), key version, spec version and norm run; every sheet was scored once per key version by exactly
 *   as many chunk messages as there are chunks; the FINAL run over v2 equals the oracle and consumed the same input as the provisional one.
 *
 * Invariants covered: 4 (scored once per key version), 5 (every mark traces to image, key version, normalisation version), 6 (the final run
 * is made only over a final key; candidates see no final mark before publication).
 * Scale (sheets): tiny 90 | small 900 | medium 3,000 | large 12,000 | full 300,000 (3 lakh, the brief's number; at the simulator's render rate
 * of ~100 sheets/s the upload alone takes about an hour).
 */
import type { Scenario } from '../lib/runner';
import {
  chooseRevision,
  diffMarks,
  diffStats,
  finaliseKey,
  imageShaOf,
  ledgerEvents,
  marksOfRun,
  oracleNormalise,
  oracleRaw,
  oracleSheets,
  patient,
  publishRevision,
  rate,
  requestNormRun,
  scoreFirstKey,
  sheetView,
  verifyExplanations,
  waitNormRun,
  waitRescoreRun,
} from '../lib/scanworld';
import type { PublishedMark } from '../lib/scanworld';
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
      const tokens = await w.stack.candidateTokens(chosen.map((m) => m.candidateId));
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

    /* ------------------------------------------------------------ finality */
    await ctx.step('v2 is finalised and the FINAL normalisation equals the oracle and the provisional run', async () => {
      await finaliseKey(w, 2);
      const req = await requestNormRun(w, { keyVersion: 2, final: true });
      ctx.eq('the FINAL normalisation is accepted (final key, everything scored, scanning complete)', req.status, 202);
      const fin = await waitNormRun(w, 2, { final: true, normRunId: req.body.normRunId });
      ctx.eq('same input as the provisional run (digest) and the same sheets', [fin.inputDigest, fin.eligible], [run2.inputDigest, n]);
      const mf = await marksOfRun(w, fin.normRunId);
      ctx.eq('one final mark per sheet, none twice', [mf.marks.length, mf.duplicates], [n, 0]);
      const bad = diffMarks(mf.marks, raw2, norm2);
      ctx.check('every final mark equals the oracle', bad.length === 0, bad.slice(0, 5));
    });
  },
};
