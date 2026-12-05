/**
 * Scenario 8 - sheets the machine cannot read go to a review queue for people; the rest of scoring does not wait unless it must.
 *
 * Purpose
 *   "3,000 sheets cannot be read by machine. They go to a review queue for people, and the rest of scoring does not wait for them
 *   unless it must. Decide when it must." The decision (docs/solution.md, D2): raw scoring of every machine-read sheet proceeds at once and
 *   never waits; only FINAL normalisation (shift means and SDs depend on every candidate) and PUBLICATION need the queue to be empty,
 *   i.e. every sheet transcribed or voided. Both gates fail closed and name what blocks them.
 *
 * Injected faults
 *   U sheets whose scan the OMR cannot decode (blur / noise / skew / faint ink, chosen by the generator) and 2 corrupt images, uploaded
 *   with everybody else's sheets by the district hubs. Three reviewers then work the queue in parallel (claim -> look at the image ->
 *   transcribe): claims collide, decisions repeat, one corrupt sheet is voided by a reviewer, the other is rescanned by the hub.
 *
 * Checked (all through public APIs; the independent oracle is the truth for marks)
 *   1. the unreadable sheets (exactly the ones the generator degraded) are in the queue, nothing else is;
 *   2. scoring proceeds while the queue is full: every machine-read sheet is scored, a provisional normalisation over them is accepted
 *      and equals the oracle;
 *   3. a FINAL normalisation is refused (409) with the blocking reason, and so is staging a result revision (publication gate), while
 *      items are unresolved - at the start, halfway through the transcription and while only corrupt images are left;
 *   4. transcription through the review API (claim conflict -> 409, a claim that lapses on the exam clock, a transcription of the wrong length refused
 *      with 422, repeating a decision is idempotent, a different one -> 409) gives the
 *      sheet its score, equal to the oracle's for the transcribed answers, read by HUMAN;
 *   5. once the queue is drained (transcribed, voided, rescanned) the final normalisation is accepted, equals the oracle exactly, excludes the
 *      voided sheet, is withheld from candidates until results publishes it, and the publication gate no longer names scanning.
 *
 * Invariants covered: 4, 5, 6 (a result only when every sheet is scored against the final key; nothing visible before publication).
 * Scale (unreadable sheets / all sheets): tiny 15/150 | small 150/1,500 | medium 600/6,000 | large 3,000/30,000 | full 3,000/300,000.
 */
import { createHash } from 'node:crypto';
import { decodeSheet } from '@ph/domain';
import type { Scenario } from '../lib/runner';
import { rescanOf } from '../../simulators/scan-hub/generate';
import {
  createWorld,
  diffMarks,
  examNow,
  fetchImage,
  finaliseKey,
  hubBatches,
  imageShaOf,
  markPresent,
  marksOfRun,
  oracleNormalise,
  oracleRaw,
  oracleSheets,
  candidateTokensOf,
  mintToken,
  patient,
  planSheets,
  publishFirstKey,
  randomKey,
  rate,
  requestNormRun,
  reviewItems,
  runHubJobs,
  scanSummary,
  settleScoring,
  sheetView,
  sortedRolls,
  tryReq,
  waitNormRun,
  waitScored,
  waitSheetsProcessed,
} from '../lib/scanworld';
import { advanceExamClock, mapPool } from '../lib/world';
import { until } from '../lib/http';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const scenario08: Scenario = {
  id: 8,
  slug: 'unreadable-review-queue',
  title: 'Sheets the machine cannot read go to a review queue; scoring does not wait unless it must',
  invariants: [4, 5, 6],
  level: 'minimum',
  async run(ctx) {
    const n = ctx.pick({ tiny: 150, small: 1500, medium: 6000, large: 30000, full: 300000 });
    const u = ctx.pick({ tiny: 15, small: 150, medium: 600, large: 3000, full: 3000 });
    const v = 2;
    const w = await createWorld(ctx, { candidates: n });
    const key = randomKey(ctx.rng, w.shifts);
    const exam = `/api/v1/exams/${w.examId}`;

    await ctx.step('publish the provisional key and record attendance', async () => {
      await publishFirstKey(w, key);
      const r = await markPresent(w, w.cands, new Date().toISOString());
      ctx.eq('every seat accepted its attendance entry', r.rejected, 0);
    });

    const plan = planSheets(w, w.cands, { unreadable: u, corrupt: v });
    const unreadable = sortedRolls(plan.rolls.unreadable);
    const corrupt = sortedRolls(plan.rolls.corrupt);
    const readable = plan.rolls.ok;
    const nReadable = n - u - v;
    const specOf = new Map(plan.sheets.map((s) => [s.rollNo, s]));

    /* ------------------------------------------------------------ upload and machine reading */
    const t0 = Date.now();
    await ctx.step(`the hubs upload ${n} sheets (${u} unreadable scans, ${v} corrupt images)`, async () => {
      const reports = await runHubJobs(
        w,
        hubBatches(w, plan.sheets, { prefix: 'night' }).map((b) => ({ ...b, concurrency: 8, chunkBytes: 8192 })),
      );
      ctx.check(
        'every hub stored all its sheets and declared its batches complete',
        reports.every((r) => r.state === 'DONE' && r.errors.length === 0 && r.uploaded === r.sheetsPlanned && r.passes.every((p) => p.completed === true)),
        reports.map((r) => ({ state: r.state, errors: r.errors, uploaded: r.uploaded, planned: r.sheetsPlanned })),
      );
    });
    const s0 = await waitSheetsProcessed(w, n);
    ctx.log(`ingest + OMR reading: ${n} sheets in ${((Date.now() - t0) / 1000).toFixed(1)}s = ${rate(n, Date.now() - t0)} sheets/s`);

    await ctx.step('the machine reads what it can; exactly the rest is in the review queue', async () => {
      ctx.eq('sheets by status (READ / UNREADABLE / CORRUPT)', [s0.sheets.byStatus.READ, s0.sheets.byStatus.UNREADABLE, s0.sheets.byStatus.CORRUPT], [nReadable, u, v]);
      const items = await reviewItems(w, { state: 'UNRESOLVED' });
      ctx.eq('the unreadable items are exactly the scans the generator degraded', sortedRolls(items.filter((i) => i.kind === 'UNREADABLE').map((i) => i.rollNo)), unreadable);
      ctx.eq('the corrupt images are in the queue too, and nothing else is', [sortedRolls(items.filter((i) => i.kind === 'CORRUPT').map((i) => i.rollNo)), items.length], [corrupt, u + v]);
      ctx.check('scanning reports itself incomplete and says why', !s0.coverage.complete && s0.coverage.reasons.some((r) => r.includes('unreadable')), s0.coverage);
    });

    /* ------------------------------------------------------------ scoring does not wait */
    await ctx.step('scoring does not wait for the queue', async () => {
      await waitScored(w, 1, nReadable);
      const sc = await settleScoring(w, (s) => s.keyVersions[0]!.scored === nReadable && s.sheets.known === nReadable && s.pendingScoring === 0);
      ctx.eq('every machine-read sheet is scored, scoring does not know the unreadable ones yet', [sc.keyVersions[0]!.scored, sc.sheets.known, sc.pendingScoring], [nReadable, nReadable, 0]);
      const req = await requestNormRun(w, { keyVersion: 1, final: false });
      ctx.eq('a provisional normalisation is accepted while the queue is full', req.status, 202);
      const run = await waitNormRun(w, 1, { final: false, normRunId: req.body.normRunId });
      ctx.eq('... and covers exactly the machine-read sheets', run.eligible, nReadable);
      const sheets = oracleSheets(w, plan, readable);
      const raw = oracleRaw(sheets, key);
      const { marks, duplicates } = await marksOfRun(w, run.normRunId);
      ctx.eq('one mark per readable sheet, none twice', [marks.length, duplicates], [nReadable, 0]);
      const bad = diffMarks(marks, raw, oracleNormalise(sheets, raw));
      ctx.check('every mark of the provisional run equals the oracle (normalised over the readable sheets)', bad.length === 0, bad.slice(0, 5));
    });

    /* ------------------------------------------------------------ finality and publication wait */
    const publishAt = async () => new Date((await examNow(w)) + 2 * 86_400_000).toISOString();
    const expectRefused = async (label: string, unreadableLeft: number, corruptLeft: number) => {
      const fin = await requestNormRun(w, { keyVersion: 1, final: true });
      const reasons: string[] = fin.body?.reasons ?? [];
      ctx.check(
        `${label}: a FINAL normalisation is refused with the blocking reason`,
        fin.status === 409 &&
          fin.body?.error?.code === 'FINAL_NORMALISATION_REFUSED' &&
          reasons.length === 1 &&
          (unreadableLeft === 0 || reasons[0]!.includes(`${unreadableLeft} unreadable sheets`)) &&
          (corruptLeft === 0 || reasons[0]!.includes(`${corruptLeft} corrupt sheets`)),
        fin,
      );
      const at = await publishAt();
      const pub = await tryReq(() => w.staff.results.post(`${exam}/results/revisions`, { publishAt: at }));
      const blockers: string[] = pub.body?.blockers ?? [];
      const scanning = blockers.find((b) => b.startsWith('SCANNING_INCOMPLETE'));
      ctx.check(
        `${label}: staging a result revision is refused by the publication gate (SCANNING_INCOMPLETE)`,
        pub.status === 409 && pub.body?.error?.code === 'PREFLIGHT_FAILED' && !!scanning && (unreadableLeft === 0 || scanning.includes(`${unreadableLeft} unreadable`)),
        pub,
      );
      const staged = (await patient(() => w.staff.results.get(`${exam}/results/revisions`))).body.revisions as unknown[];
      ctx.eq(`${label}: nothing was staged`, staged.length, 0);
    };
    await ctx.step('finality and publication wait for the queue', async () => {
      await finaliseKey(w, 1);
      await expectRefused('queue full', u, v);
    });

    /* ------------------------------------------------------------ people work the queue */
    const reviewers = await Promise.all([1, 2, 3].map((i) => mintToken(w, { role: 'reviewer', sub: `reviewer-${i}`, name: `Reviewer ${i}` })));
    const claimUrl = (id: string) => `${exam}/review/items/${id}/claim`;
    const resolveUrl = (id: string) => `${exam}/review/items/${id}/resolve`;
    const answersOf = (rollNo: string) => plan.expected[rollNo]!.responses;
    const queue = await reviewItems(w, { kind: 'UNREADABLE', state: 'UNRESOLVED' });
    const half = Math.floor(queue.length / 2);

    await ctx.step('reviewers look at the images and collide on the first item', async () => {
      const inspect = queue.slice(0, Math.min(5, queue.length));
      const looked = await Promise.all(
        inspect.map(async (item) => {
          const img = await fetchImage(w, reviewers[0]!, item.rollNo);
          const view = await sheetView(w, item.rollNo);
          const decoded = img.status === 200 ? decodeSheet(img.bytes) : null;
          const spec = specOf.get(item.rollNo)!;
          return {
            rollNo: item.rollNo,
            status: img.status,
            png: img.bytes.subarray(0, 8).equals(PNG_SIGNATURE),
            servedBytesMatchStoredHash: createHash('sha256').update(img.bytes).digest('hex') === view.imageSha256,
            storedHashIsWhatTheHubRendered: view.imageSha256 === imageShaOf(spec, 'scan-hub'),
            machineCannotRead: decoded !== null && !decoded.ok && decoded.kind === 'UNREADABLE',
          };
        }),
      );
      ctx.check('a reviewer can open the stored image of each unreadable sheet: the PNG the hub rendered, which the OMR cannot decode', looked.every((l) => l.status === 200 && l.png && l.servedBytesMatchStoredHash && l.storedHashIsWhatTheHubRendered && l.machineCannotRead), looked);
      const first = queue[0]!;
      const c1 = await patient(() => reviewers[0]!.post(claimUrl(first.id), {}));
      ctx.eq('the first reviewer holds the item', c1.body.state, 'CLAIMED');
      const c2 = await tryReq(() => reviewers[1]!.post(claimUrl(first.id), {}));
      ctx.check('a second reviewer cannot claim it (409 CLAIMED_BY_OTHER)', c2.status === 409 && c2.body?.error?.code === 'CLAIMED_BY_OTHER', c2);
      const r2 = await tryReq(() => reviewers[1]!.post(resolveUrl(first.id), { answers: answersOf(first.rollNo) }));
      ctx.check('... nor resolve it', r2.status === 409 && r2.body?.error?.code === 'CLAIMED_BY_OTHER', r2);
      const body = { answers: answersOf(first.rollNo), note: 'transcribed from the image' };
      const done = await patient(() => reviewers[0]!.post(resolveUrl(first.id), body));
      ctx.eq('the holder transcribes it', done.body.state, 'RESOLVED');
      const again = await patient(() => reviewers[0]!.post(resolveUrl(first.id), body));
      ctx.check('resolving again with the same decision is a replay (idempotent)', again.status === 200 && again.headers.get('idempotent-replay') === 'true', again.body);
      const other = await tryReq(() => reviewers[2]!.post(resolveUrl(first.id), { answers: answersOf(first.rollNo).replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }));
      ctx.check('a different decision about a resolved item is refused (409 ALREADY_RESOLVED)', other.status === 409 && other.body?.error?.code === 'ALREADY_RESOLVED', other);

      // a human can be wrong or walk away: a bad transcription never reaches scoring, and a claim lapses on the EXAM clock
      const second = queue[1]!;
      await patient(() => reviewers[0]!.post(claimUrl(second.id), {}));
      const short = await tryReq(() => reviewers[0]!.post(resolveUrl(second.id), { answers: answersOf(second.rollNo).slice(1) }));
      ctx.check('a transcription of the wrong length is refused (422 WRONG_ANSWER_COUNT): nothing half-read reaches scoring', short.status === 422 && short.body?.error?.code === 'WRONG_ANSWER_COUNT', short);
      const stillOpen = await sheetView(w, second.rollNo);
      ctx.eq('... the sheet is still unreadable', stillOpen.status, 'UNREADABLE');
      const blocked = await tryReq(() => reviewers[1]!.post(claimUrl(second.id), {}));
      ctx.check('while the first reviewer holds the claim nobody else can take the item', blocked.status === 409 && blocked.body?.error?.code === 'CLAIMED_BY_OTHER', blocked);
      await advanceExamClock(ctx, 11 * 60);
      const taken = await patient(() => reviewers[1]!.post(claimUrl(second.id), {}));
      ctx.eq('ten minutes of the exam clock later the claim has lapsed and a second reviewer holds the item', [taken.body.state, taken.body.claimedBy], ['CLAIMED', 'reviewer-2']);
      const late = await tryReq(() => reviewers[0]!.post(resolveUrl(second.id), { answers: answersOf(second.rollNo) }));
      ctx.check('the first reviewer, back from the break, cannot transcribe it over the second one (409 CLAIMED_BY_OTHER)', late.status === 409 && late.body?.error?.code === 'CLAIMED_BY_OTHER', late);
      const resolved = await patient(() => reviewers[1]!.post(resolveUrl(second.id), { answers: answersOf(second.rollNo) }));
      ctx.eq('the second reviewer transcribes it', resolved.body.state, 'RESOLVED');
    });

    const transcribe = async (item: (typeof queue)[number], k: number) => {
      const rev = reviewers[k % reviewers.length]!;
      await patient(() => rev.post(claimUrl(item.id), {}));
      await patient(() => rev.post(resolveUrl(item.id), { answers: answersOf(item.rollNo) }));
    };
    const tr0 = Date.now();
    await ctx.step(`three reviewers transcribe half of the queue (${half} of ${u})`, async () => {
      await mapPool(queue.slice(2, half), 9, (item, k) => transcribe(item, k));
      const s = await scanSummary(w);
      ctx.eq('the queue shrank by exactly what was resolved', s.coverage.unreadableOpen, u - half);
      await waitScored(w, 1, nReadable + half);
      await expectRefused('queue half drained', u - half, v);
    });

    await ctx.step(`... and the rest (${u - half})`, async () => {
      await mapPool(queue.slice(half), 9, (item, k) => transcribe(item, k));
      const s = await scanSummary(w);
      ctx.eq('no unreadable item is left', [s.coverage.unreadableOpen, s.review.openByKind.UNREADABLE ?? 0], [0, 0]);
      ctx.log(`transcription: ${u} sheets by 3 reviewers in ${((Date.now() - tr0) / 1000).toFixed(1)}s = ${rate(u, Date.now() - tr0)} sheets/s`);
      await waitScored(w, 1, nReadable + u);
      const sc = await settleScoring(w, (s) => s.keyVersions[0]!.scored === nReadable + u && s.sheets.known === nReadable + u && s.pendingScoring === 0);
      ctx.eq('every transcribed sheet is scored exactly once', [sc.keyVersions[0]!.scored, sc.sheets.known, sc.pendingScoring], [nReadable + u, nReadable + u, 0]);
      const sample = unreadable.length > 150 ? unreadable.filter((_, i) => i % Math.ceil(unreadable.length / 150) === 0) : unreadable;
      const views = await mapPool(sample, 12, (r) => sheetView(w, r));
      ctx.check(`the transcribed sheets are READ by a human (${views.length} checked)`, views.every((x) => x.status === 'READ' && x.readBy === 'HUMAN'), views.filter((x) => x.status !== 'READ' || x.readBy !== 'HUMAN').slice(0, 3));
    });

    /* ------------------------------------------------------------ the corrupt images: void one, rescan the other */
    const [corruptVoid, corruptRescan] = corrupt as [string, string];
    await ctx.step('corrupt images: a reviewer voids one, the hub rescans the other', async () => {
      await expectRefused('only the corrupt images are left', 0, v);
      const items = await reviewItems(w, { kind: 'CORRUPT', state: 'UNRESOLVED' });
      const voidItem = items.find((i) => i.rollNo === corruptVoid)!;
      const res = await patient(() => reviewers[0]!.post(resolveUrl(voidItem.id), { decision: 'VOID', note: 'image destroyed, candidate cannot be rescanned' }));
      ctx.eq('the reviewer voided the sheet', res.body.state, 'RESOLVED');
      const rescan = (await runHubJobs(w, [{ hubId: 'HUB-RESCAN', batchId: 'rescan-1', sheets: [rescanOf(specOf.get(corruptRescan)!)], concurrency: 1 }]))[0]!;
      ctx.check('the hub rescanned the other one (the clean image replaced the corrupt one)', rescan.state === 'DONE' && rescan.replaced === 1 && rescan.errors.length === 0, rescan);
      const voided = await sheetView(w, corruptVoid);
      ctx.eq('the voided sheet shows as VOID', voided.status, 'VOID');
    });

    /* ------------------------------------------------------------ the queue is empty: finality and publication may proceed */
    const eligibleRolls = [...readable, ...unreadable, corruptRescan];
    await ctx.step('the queue is drained: final normalisation is accepted and equals the oracle', async () => {
      const cov = await until('scanning coverage complete', async () => {
        const s = await scanSummary(w);
        return s.coverage.complete ? s : undefined;
      }, { timeoutMs: 120_000, everyMs: 500 });
      ctx.eq('scanning reports complete coverage (nothing open, nothing missing)', [cov.coverage.reasons, cov.coverage.voided], [[], 1]);
      await waitScored(w, 1, eligibleRolls.length);
      const req = await requestNormRun(w, { keyVersion: 1, final: true });
      ctx.eq('the FINAL normalisation is accepted', req.status, 202);
      const fin = await waitNormRun(w, 1, { final: true, normRunId: req.body.normRunId });
      ctx.eq('... over every sheet except the voided one', fin.eligible, eligibleRolls.length);
      const sheets = oracleSheets(w, plan, eligibleRolls);
      const raw = oracleRaw(sheets, key);
      const { marks, duplicates } = await marksOfRun(w, fin.normRunId);
      ctx.eq('one mark per eligible sheet, none for the voided one, none twice', [marks.length, duplicates, marks.some((m) => m.rollNo === corruptVoid)], [eligibleRolls.length, 0, false]);
      const bad = diffMarks(marks, raw, oracleNormalise(sheets, raw));
      ctx.check('every mark (including the transcribed and rescanned sheets) equals the oracle', bad.length === 0, bad.slice(0, 5));
    });

    await ctx.step('nobody sees marks of the final run before publication; the publication gate no longer names scanning', async () => {
      const transcribed = w.byRoll.get(unreadable[0]!)!;
      const machine = w.byRoll.get(readable[0]!)!;
      const tokens = await candidateTokensOf(w, [transcribed.candidateId, machine.candidateId]);
      const mineTranscribed = (await patient(() => tokens.get(transcribed.candidateId)!.get(`${exam}/scoring/marks/me`))).body;
      const mineMachine = (await patient(() => tokens.get(machine.candidateId)!.get(`${exam}/scoring/marks/me`))).body;
      ctx.check('the transcribed candidate sees no normalised mark yet (final run not published), only the raw history', mineTranscribed.marks.length === 0 && mineTranscribed.rawHistory.length === 1, mineTranscribed);
      ctx.check('the other candidate sees the provisional mark only, never the final one', mineMachine.marks.length === 1 && mineMachine.marks[0].final === false, mineMachine.marks);
      const at = await publishAt();
      const pub = await tryReq(() => w.staff.results.post(`${exam}/results/revisions`, { publishAt: at }));
      const blockers: string[] = pub.body?.blockers ?? [];
      ctx.check('the publication gate does not list scanning any more', !blockers.some((b) => b.startsWith('SCANNING_INCOMPLETE')), pub.body);
      if (pub.status === 202) {
        // staged for a minute two days away: nothing is visible; withdraw it so the exam is left as it was
        await tryReq(() => w.staff.results.post(`${exam}/results/revisions/${pub.body.revision}/withdraw`, { reason: 'scenario 8 cleanup: nothing to publish' }));
      }
    });
  },
};
