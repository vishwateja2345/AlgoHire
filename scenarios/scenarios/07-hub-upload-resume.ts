/**
 * Scenario 7 - a hub's upload breaks halfway and resumes; another hub uploads the same batch twice.
 *
 * Purpose
 *   "30 district hubs upload around 2 lakh sheet images a night, over poor networks. Uploads break halfway. Sometimes a hub
 *   uploads the same batch twice." Invariant 4: no answer sheet is lost, or scored twice, however many times it is uploaded.
 *
 * Injected faults (all through the scan-hub simulator's switches, i.e. over the real resumable-upload protocol)
 *   A1  hub HUB-A uploads its batch with ONE connection (autoResume off) and the connection is cut in the middle of a file after about
 *       half of the batch's bytes; the hub process is gone (the job FAILS), the batch is half stored, one upload session holds a partial file.
 *   A2  HUB-A comes back with the same batch id: it asks the platform what it holds, skips what is stored, continues the half-sent
 *       file from the server's offset, and ALSO loses its connection mid-file on every 5th sheet (resumed each time).
 *   B   at the same time HUB-B uploads the SAME sheets under its own batch, shuffled, racing A2 for every roll (whoever stores a roll
 *       first wins, the other must be told DUPLICATE; the bytes are identical).
 *   C/D/E afterwards HUB-C uploads the same batch again, then again as HUB-D (twice in one job), and HUB-E re-posts it (same hub, same batch).
 *   BG  meanwhile the district hubs HUB-01.. upload their own sheets normally (the platform must not confuse the batches).
 *   K   while A2, B and BG send, the platform's own side breaks too: the OMR reader is SIGKILLed after a dozen reads (the last reading committed, its
 *       message not acknowledged: redelivered), and once it is back the whole scanning service is killed again in the middle of whatever the hubs are
 *       sending (the hubs retry; half-received files, lost answers). Nothing may be lost, stored twice or read twice.
 *   F   afterwards a hub sends a DIFFERENT scan (other bytes) of two sheets that are already stored: kept aside as a second image, never a second
 *       sheet, the sheet is flagged and out of the marks until a person keeps the first scan (marks unchanged) or the second (read again, the score
 *       REPLACED, never doubled).
 *
 * Invariants covered: 4 (no sheet lost or stored/scored twice), 5 (a replaced image replaces its score; every mark names the image that produced it).
 * Checks: exactly one sheet row per roll, read once, scored once at the key
 * version, image hashes equal what the hub rendered, marks equal the independent oracle (raw and exact normalisation) for every sheet,
 * the hubs' own counters add up (stored once), duplicates were reported as duplicates, a half batch cannot be declared complete.
 *
 * Expected outcome: N distinct sheets stored, N `sheet.read` announcements (N + 1 once a second scan was kept), N scores; all duplicate uploads ignored; every service invariant holds.
 *
 * Scale (sheets in the faulty batch + sheets of the other hubs):
 *   tiny 60+40 | small 300+300 | medium 1,500+1,500 | large 6,700+12,000 | full 6,700 + 193,300 (= 2 lakh sheets in a night, one hub's night is 6,700).
 *   Rendering is the limit of the simulator (about 100 sheets/s per process): `full` takes about an hour.
 */
import type { Scenario } from '../lib/runner';
import { renderSheet } from '../../simulators/scan-hub/generate';
import {
  KillProbe,
  awaitHubJob,
  createWorld,
  diffMarks,
  hubBatches,
  hubReport,
  imageShaOf,
  ledgerEvents,
  marksOfRun,
  markPresent,
  oracleNormalise,
  oracleRaw,
  mintToken,
  patient,
  planSheets,
  publishFirstKey,
  randomKey,
  rate,
  reviewItems,
  runHubJobs,
  scanSummary,
  scoringSummary,
  settleScoring,
  sheetView,
  startHubJob,
  tryReq,
  verifyStoredSheets,
  waitNormRun,
  waitScored,
  waitSheetsProcessed,
} from '../lib/scanworld';
import type { HubReport } from '../lib/scanworld';
import { until } from '../lib/http';
import { scoreSheet } from '../lib/oracle';
import { crashAfterMessages, mapPool } from '../lib/world';

// hub ids outside the district hubs (HUB-01..) so that their counters are only about the batch under test
const HUB_A = 'HUB-A';
const HUB_B = 'HUB-B';
const HUB_C = 'HUB-C';
const HUB_D = 'HUB-D';
const HUB_E = 'HUB-E';
const HUB_F = 'HUB-F';

/** What a second, different scan of the same sheet shows: other answers, so other bytes (every one of the first answers is replaced by a different one). */
const rescanned = (responses: string): string => [...responses].map((c) => ({ A: 'B', B: 'C', C: 'D', D: 'A' })[c as 'A'] ?? 'A').join('');

export const scenario07: Scenario = {
  id: 7,
  slug: 'hub-upload-resume-duplicate',
  title: 'A hub upload breaks halfway and resumes; another hub uploads the same batch twice',
  invariants: [4],
  level: 'minimum',
  async run(ctx) {
    const batchN = ctx.pick({ tiny: 60, small: 300, medium: 1500, large: 6700, full: 6700 });
    const otherN = ctx.pick({ tiny: 40, small: 300, medium: 1500, large: 12000, full: 193300 });
    const n = batchN + otherN;
    const w = await createWorld(ctx, { candidates: n });
    const key = randomKey(ctx.rng, w.shifts);
    const hub = (id: string) => mintToken(w, { role: 'hub', hubId: id, sub: `hub-${id}` });

    await ctx.step('publish the provisional key and record attendance', async () => {
      await publishFirstKey(w, key);
      const r = await markPresent(w, w.cands, new Date().toISOString());
      ctx.eq('every seat accepted its attendance entry', r.rejected, 0);
    });

    const plan = planSheets(w, w.cands);
    const sheetsA = plan.sheets.slice(0, batchN);
    const background = plan.sheets.slice(batchN);
    const aRolls = new Set(sheetsA.map((s) => s.rollNo));
    const reports: HubReport[] = [];
    const BATCH = 'night-1';

    /* ------------------------------------------------------------ A1: the connection breaks halfway through the batch */
    const sample = sheetsA.slice(0, Math.min(8, sheetsA.length));
    const avgBytes = Math.round(sample.reduce((s, x) => s + renderSheet(x).length, 0) / sample.length);
    const a1 = await ctx.step('hub A uploads its batch; the connection is cut mid-file halfway through and the hub dies', async () => {
      const id = await startHubJob(w, { hubId: HUB_A, batchId: BATCH, sheets: sheetsA, concurrency: 1, chunkBytes: 1024, autoResume: false, breakAfterBytes: Math.floor((avgBytes * batchN) / 2) });
      return awaitHubJob(w, id);
    });
    reports.push(a1);
    ctx.check('the hub lost its connection and stopped (fault really injected)', a1.drops === 1 && a1.state === 'FAILED', { drops: a1.drops, state: a1.state, errors: a1.errors });

    const hubA = await hub(HUB_A);
    const batchView = async () => (await patient(() => hubA.get(`/api/v1/hubs/${HUB_A}/batches/${BATCH}`, { query: { examId: w.examId } }))).body as { state: string; expected: number; stored: number; missing: number; storedRolls: string[] };
    const mid = await batchView();
    ctx.check('the batch is half stored: some sheets, not all', mid.stored > 0 && mid.stored < batchN, { stored: mid.stored, expected: batchN });
    ctx.eq('the platform tells the hub exactly which rolls it holds', [mid.storedRolls.length, mid.storedRolls.every((r) => aRolls.has(r)), mid.missing], [mid.stored, true, batchN - mid.stored]);
    ctx.eq('what the hub reports as stored is what the platform holds', a1.uploaded, mid.stored);
    const early = await tryReq(() => hubA.post(`/api/v1/hubs/${HUB_A}/batches/${BATCH}/complete`, { examId: w.examId }));
    ctx.check('a half batch cannot be declared complete (409 BATCH_INCOMPLETE with the missing count)', early.status === 409 && early.body?.error?.code === 'BATCH_INCOMPLETE' && early.body?.missing === batchN - mid.stored, early);

    /* ------------------------------------------------------------ A2 resumes, B races it, BG uploads normally, and the platform's reader dies meanwhile */
    const t0 = Date.now();
    const probe = await KillProbe.start(w, 'scan-worker');
    const [a2, c, ...bg] = await ctx.step("hub A resumes (more cuts), hub B uploads the same sheets at the same time, the others upload normally, and the platform's reader is killed while they send", async () => {
      // the hubs are patient: a platform that is being restarted is a bad network like any other
      const bodies = [
        { hubId: HUB_A, batchId: BATCH, sheets: sheetsA, concurrency: 4, chunkBytes: 1024, autoResume: true, breakEverySheets: 5, maxRetries: 80 },
        { hubId: HUB_B, batchId: 'night-1-copy', sheets: sheetsA, concurrency: 4, chunkBytes: 2048, shuffle: true, seed: 'race', maxRetries: 80 },
        ...hubBatches(w, background, { prefix: 'bg' }).map((b) => ({ ...b, concurrency: 6, chunkBytes: 8192, maxRetries: 80 })),
      ];
      const ids = await mapPool(bodies, 8, (b) => startHubJob(w, b));
      // the reader is SIGKILLed after it has read a dozen sheets: the reading of the last one committed but its message was not acknowledged
      // (it is redelivered and must change nothing); once it is back the whole service is killed again, in the middle of whatever the hubs are sending
      await crashAfterMessages(ctx, 'scan-worker', Math.min(12, Math.max(1, Math.floor(n / 4))), 'after-handler');
      await probe.drive({
        done: async () => (await Promise.all(ids.map((id) => hubReport(w, id)))).every((r) => r.done),
        onRestart: async (k) => {
          if (k === 1) await w.stack.chaos.call('scanning', 'crash-now');
        },
        timeoutMs: 30 * 60_000,
      });
      return Promise.all(ids.map((id) => awaitHubJob(w, id)));
    });
    reports.push(a2!, c!, ...bg);
    ctx.check("the platform's reader really was killed while the hubs were uploading, and came back as a new process", probe.kills.length >= 1, { kills: probe.kills });
    ctx.check('the resumed hub finished its batch and declared it complete', a2!.state === 'DONE' && a2!.errors.length === 0 && a2!.passes[0]?.completed === true, { state: a2!.state, errors: a2!.errors, pass: a2!.passes[0] });
    ctx.check('the resumed hub skipped what was stored and lost its connection again, continuing files from the server offset', a2!.passes[0]!.skippedAlreadyStored === mid.stored && a2!.drops >= 1 && a2!.resumed >= 1, {
      skipped: a2!.passes[0]!.skippedAlreadyStored,
      stored: mid.stored,
      drops: a2!.drops,
      resumed: a2!.resumed,
      restarts: a2!.restarts,
    });
    ctx.check('the other hub racing for the same rolls finished too', c!.state === 'DONE' && c!.errors.length === 0 && c!.passes[0]?.completed === true && c!.uploaded + c!.duplicates === batchN, {
      state: c!.state,
      errors: c!.errors,
      uploaded: c!.uploaded,
      duplicates: c!.duplicates,
    });
    ctx.check(
      'normal traffic of the other hubs was not disturbed',
      bg.every((r) => r.state === 'DONE' && r.errors.length === 0 && r.duplicates === 0 && r.conflicts === 0),
      bg.map((r) => ({ state: r.state, errors: r.errors, duplicates: r.duplicates, conflicts: r.conflicts })),
    );

    /* ------------------------------------------------------------ D / E: the same batch again, by other hubs and by the same hub */
    const [d, e] = await ctx.step('another hub uploads the same batch twice (again as a third hub, and re-posted by the same hub)', async () => {
      return runHubJobs(w, [
        { hubId: HUB_C, batchId: 'night-1-dup', sheets: sheetsA, duplicateBatch: true, asHubId: HUB_D, concurrency: 4 },
        { hubId: HUB_E, batchId: 'night-1-again', sheets: sheetsA, duplicateBatch: true, concurrency: 4 },
      ]);
    });
    reports.push(d!, e!);
    ctx.check('both duplicate uploads completed and every sheet was reported as a duplicate, none stored again', [d!, e!].every((r) => r.state === 'DONE' && r.errors.length === 0 && r.uploaded === 0 && r.duplicates === 2 * batchN), [d!, e!].map((r) => ({ state: r.state, errors: r.errors, uploaded: r.uploaded, duplicates: r.duplicates })));

    /* ------------------------------------------------------------ the platform's view */
    await waitSheetsProcessed(w, n);
    await waitScored(w, 1, n);
    const stored = reports.reduce((s, r) => s + r.uploaded, 0);
    ctx.eq('across every hub every sheet was stored exactly once (sum of "stored" answers = number of sheets)', stored, n);
    const t1 = Date.now();
    ctx.log(`ingest: ${n} sheets (+${batchN * 5} duplicate uploads and ${a1.drops + a2!.drops} cut connections) in ${((t1 - t0) / 1000).toFixed(1)}s = ${rate(n, t1 - t0)} sheets/s`);

    await ctx.step('no sheet lost or duplicated: scanning, scoring and the history agree', async () => {
      const s = await scanSummary(w);
      ctx.eq('one stored sheet per roll, all read', [s.sheets.total, s.sheets.byStatus.READ], [n, n]);
      ctx.eq('no review item, no flag, nothing left to read', [s.coverage.readPending, Object.values(s.review.openByKind).reduce((a, b) => a + b, 0)], [0, 0]);
      ctx.eq('hub counters add up to the sheets (a sheet belongs to the hub that stored it first)', s.hubs.reduce((x, h) => x + h.sheetsStored, 0), n);
      const dups = s.hubs.filter((h) => [HUB_C, HUB_D, HUB_E].includes(h.hubId));
      ctx.check('the duplicate hubs stored nothing and had every sheet ignored', dups.length === 3 && dups.every((h) => h.sheetsStored === 0 && h.duplicatesIgnored >= batchN), dups);
      ctx.eq('scanning knows the batch of the resumed hub as complete', (await batchView()).state, 'COMPLETE');

      const sc = await scoringSummary(w);
      ctx.eq('scoring holds one sheet per roll and scored each once against v1', [sc.sheets.known, sc.keyVersions[0]!.scored, sc.pendingScoring], [n, n, 0]);
      const reads = await ledgerEvents<{ sheetId: string }>(w, ['sheet.read']);
      ctx.eq('each sheet was announced as read exactly once', [reads.length, new Set(reads.map((r) => r.payload.sheetId)).size], [n, n]);

      const v = await verifyStoredSheets(w, sheetsA, { max: 300 });
      ctx.check(`the stored images are exactly what the hub rendered (${v.checked} checked)`, v.missing.length === 0 && v.wrongImage.length === 0, v);
      const vb = await verifyStoredSheets(w, background, { max: 150 });
      ctx.check(`... and for the other hubs (${vb.checked} checked)`, vb.missing.length === 0 && vb.wrongImage.length === 0, vb);
    });

    /* ------------------------------------------------------------ a DIFFERENT scan of a stored sheet is not a second sheet either */
    const [spec1, spec2] = [sheetsA[0]!, sheetsA[1]!];
    const second1 = { ...spec1, responses: rescanned(spec1.responses) };
    const second2 = { ...spec2, responses: rescanned(spec2.responses) };
    await ctx.step('a hub sends a different scan of two stored sheets: kept aside and flagged, never a second sheet; a person keeps the first, a person keeps the second', async () => {
      const rep = (await runHubJobs(w, [{ hubId: HUB_F, batchId: 'rescan-conflict', sheets: [second1, second2], concurrency: 1, chunkBytes: 4096 }]))[0]!;
      ctx.check('both scans were accepted as second images (CONFLICT): none became a second sheet, none replaced the sheet', rep.state === 'DONE' && rep.errors.length === 0 && rep.conflicts === 2 && rep.uploaded === 0, rep);
      const items = await until('both sheets have a conflicting-upload item', async () => {
        const list = await reviewItems(w, { kind: 'CONFLICTING_UPLOAD', state: 'UNRESOLVED' });
        return list.length >= 2 ? list : undefined;
      }, { timeoutMs: 120_000, everyMs: 700 });
      ctx.eq('exactly these two rolls are in the review queue', items.map((i) => i.rollNo).sort(), [spec1.rollNo, spec2.rollNo].sort());
      const s = await scanSummary(w);
      ctx.check('still one sheet per roll, and scanning says it is not complete because of the conflicts', s.sheets.total === n && !s.coverage.complete && s.coverage.conflictOpen === 2, { total: s.sheets.total, coverage: s.coverage });
      const flagged = await settleScoring(w, (x) => x.sheets.flagged === 2 && x.sheets.eligible === n - 2, 240_000);
      ctx.eq('scoring takes the two sheets out of the marks while a person decides (flagged, not scored again)', [flagged.sheets.flagged, flagged.sheets.eligible], [2, n - 2]);

      const reviewer = await mintToken(w, { role: 'reviewer', sub: 'reviewer-7', name: 'Reviewer 7' });
      const resolve = (roll: string, body: Record<string, unknown>) => patient(() => reviewer.post(`/api/v1/exams/${w.examId}/review/items/${items.find((i) => i.rollNo === roll)!.id}/resolve`, body));
      const first = await resolve(spec1.rollNo, { keep: 'FIRST', note: 'the first scan is the sheet' });
      const secondKept = await resolve(spec2.rollNo, { keep: 'SECOND', note: 'the second scan is the sheet' });
      ctx.eq('both decisions are recorded', [first.body.state, secondKept.body.state], ['RESOLVED', 'RESOLVED']);
      const flip = await tryReq(() => reviewer.post(`/api/v1/exams/${w.examId}/review/items/${items.find((i) => i.rollNo === spec2.rollNo)!.id}/resolve`, { keep: 'FIRST' }));
      ctx.check('the opposite decision about a resolved item is refused (409 ALREADY_RESOLVED)', flip.status === 409 && flip.body?.error?.code === 'ALREADY_RESOLVED', flip);

      await waitSheetsProcessed(w, n);
      const done = await settleScoring(w, (x) => x.sheets.flagged === 0 && x.sheets.eligible === n && x.pendingScoring === 0 && x.keyVersions[0]!.scored === n, 240_000);
      ctx.eq('every sheet is eligible and scored exactly once again (the replaced image replaced its score, it did not add one)', [done.sheets.flagged, done.sheets.eligible, done.keyVersions[0]!.scored, done.pendingScoring], [0, n, n, 0]);
      const [v1, v2] = await Promise.all([sheetView(w, spec1.rollNo), sheetView(w, spec2.rollNo)]);
      ctx.check(
        'the first sheet still shows the first scan, the second sheet shows the scan the person kept (read again, by the machine)',
        v1.imageSha256 === imageShaOf(spec1, 'scan-hub') && v2.imageSha256 === imageShaOf(second2, 'scan-hub') && v1.status === 'READ' && v2.status === 'READ',
        { v1, v2 },
      );
      const mine = (await patient(() => w.staff.results.get(`/api/v1/exams/${w.examId}/scoring/marks/${spec2.rollNo}`))).body as { rawHistory: Array<{ keyVersion: number; rawX100: number }> };
      ctx.eq('the swapped sheet has ONE score at v1 and it is the score of the scan that was kept', mine.rawHistory.map((h) => [h.keyVersion, h.rawX100]), [[1, scoreSheet(second2.responses, key[second2.shift]!).rawX100]]);
      const reads = await ledgerEvents<{ rollNo: string }>(w, ['sheet.read']);
      const perRoll = new Map<string, number>();
      for (const e of reads) perRoll.set(e.payload.rollNo, (perRoll.get(e.payload.rollNo) ?? 0) + 1);
      ctx.eq('history: the swapped sheet was announced as read twice (two images), every other sheet exactly once', [reads.length, perRoll.get(spec2.rollNo), [...perRoll.values()].filter((v) => v !== 1).length], [n + 1, 2, 1]);
    });

    await ctx.step('marks of every sheet equal the independent oracle (raw and exact normalisation)', async () => {
      const r = await patient(() => w.staff.results.post(`/api/v1/exams/${w.examId}/scoring/normalisation/runs`, { keyVersion: 1, final: false }));
      const run = await waitNormRun(w, 1, { final: false, normRunId: (r.body as { normRunId: string }).normRunId });
      const sheets = plan.sheets.map((s) => ({ rollNo: s.rollNo, shift: s.shift, responses: s.rollNo === spec2.rollNo ? second2.responses : plan.expected[s.rollNo]!.responses }));
      const raw = oracleRaw(sheets, key);
      const norm = oracleNormalise(sheets, raw);
      const { marks, duplicates } = await marksOfRun(w, run.normRunId);
      ctx.eq('one mark per sheet, none twice', [marks.length, duplicates], [n, 0]);
      const bad = diffMarks(marks, raw, norm);
      ctx.check('every mark equals the oracle', bad.length === 0, bad.slice(0, 5));
      const trace = (roll: string) => marks.find((m) => m.rollNo === roll)?.imageSha256;
      ctx.check('every mark traces to the image that produced it (invariant 5): the swapped sheet to the second scan, the others to the first', trace(spec2.rollNo) === imageShaOf(second2, 'scan-hub') && trace(spec1.rollNo) === imageShaOf(spec1, 'scan-hub'), { first: trace(spec1.rollNo), second: trace(spec2.rollNo) });
    });
  },
};
