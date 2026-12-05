/**
 * Scenario 16 - a corrupt sheet image enters the queue: it does not block anything behind it, and someone is told.
 *
 * Purpose
 *   "A corrupt sheet image enters the queue. It does not block anything behind it, and someone is told." A damaged image must never
 *   crash-loop the OMR workers, be retried forever, dead-letter in silence or hold up the sheets that were uploaded after it.
 *
 * Injected faults
 *   K images are damaged on the way (every kind in turn: truncated, wrong signature, bad CRC, wrong dimensions, garbage) and sit SCATTERED
 *   through a batch of N sheets, so most of the good sheets are queued behind a corrupt one. They are uploaded (the bytes arrive intact:
 *   the hub's checksum is of the damaged file) and only the OMR reader finds out. A warm-up batch of clean sheets gives the baseline pace.
 *
 * Checked
 *   1. nothing behind the corrupt images is held up: every good sheet is READ and scored, at a pace of the same order as the baseline,
 *      nothing is dead-lettered, no hub job fails and every batch can be declared complete;
 *   2. each corrupt sheet lands in the review queue as CORRUPT ("rescan needed", hub and batch named) and is NOT scored;
 *   3. someone is told: one `ops.alert` (CORRUPT_SHEET) per corrupt sheet reaches the operators' alert list, naming the roll, hub and batch,
 *      referencing its review item (and exactly one: no alert storm from retries); the control-room overview counts them as open and
 *      acknowledging one (twice: idempotent) leaves the others open;
 *   4. the damaged bytes are quarantined for staff (byte-identical to what was uploaded) and are never served to the candidate; a candidate
 *      cannot open somebody else's sheet (invariant 10);
 *   5. the way out works: AWAIT_RESCAN keeps the exam from completing until the rescan arrives, a rescan replaces the corrupt image (read,
 *      scored, review item closed by itself), a reviewer can VOID; in the end scanning is complete and every mark equals the oracle.
 *
 * Invariants covered: 4 (nothing lost, nothing scored twice), 10 (nobody sees another candidate's sheet), plus the platform's own checks.
 * Scale (sheets / corrupt): tiny 80/5 | small 400/10 | medium 4,000/40 | large 20,000/100 | full 100,000/300.
 */
import { createHash } from 'node:crypto';
import { CORRUPT_KINDS } from '@ph/domain';
import type { Scenario } from '../lib/runner';
import { rescanOf } from '../../simulators/scan-hub/generate';
import {
  alerts,
  createWorld,
  diffMarks,
  fetchImage,
  hubBatches,
  imageShaOf,
  ledgerEvents,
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
import type { HubJobBody, HubReport } from '../lib/scanworld';
import { mapPool } from '../lib/world';
import { until } from '../lib/http';

export const scenario16: Scenario = {
  id: 16,
  slug: 'corrupt-sheet-does-not-block',
  title: 'A corrupt sheet image enters the queue: it does not block anything behind it, and someone is told',
  invariants: [4, 10],
  level: 'strong',
  async run(ctx) {
    const n = ctx.pick({ tiny: 80, small: 400, medium: 4000, large: 20000, full: 100000 });
    const k = ctx.pick({ tiny: 5, small: 10, medium: 40, large: 100, full: 300 });
    const warm = Math.max(10, Math.round(n * 0.2));
    const w = await createWorld(ctx, { candidates: n });
    const key = randomKey(ctx.rng, w.shifts);
    const exam = `/api/v1/exams/${w.examId}`;

    await ctx.step('publish the provisional key and record attendance', async () => {
      await publishFirstKey(w, key);
      const r = await markPresent(w, w.cands, new Date().toISOString());
      ctx.eq('every seat accepted its attendance entry', r.rejected, 0);
    });

    // the corrupt sheets are chosen by the generator; the order of the main batch scatters them evenly so most good sheets are behind one
    const plan = planSheets(w, w.cands, { corrupt: k });
    // every way an image can arrive damaged is exercised (truncated, wrong signature, bad CRC, wrong dimensions, garbage), not just whatever the generator drew
    const KINDS = CORRUPT_KINDS.filter((x) => x !== 'empty'); // an empty file cannot even be declared (size >= 1)
    plan.sheets.filter((s) => s.corrupt).forEach((s, i) => void (s.corrupt = KINDS[i % KINDS.length]!));
    const corrupt = sortedRolls(plan.rolls.corrupt);
    const clean = plan.sheets.filter((s) => !s.corrupt);
    const damaged = plan.sheets.filter((s) => s.corrupt);
    const warmSheets = clean.slice(0, warm);
    const rest = clean.slice(warm);
    const main = [] as typeof plan.sheets;
    {
      const gap = Math.max(1, Math.floor(rest.length / damaged.length));
      let d = 0;
      rest.forEach((s, i) => {
        if (d < damaged.length && i === (d + 1) * gap - 1) main.push(damaged[d++]!);
        main.push(s);
      });
      while (d < damaged.length) main.push(damaged[d++]!);
    }
    const spec = new Map(plan.sheets.map((s) => [s.rollNo, s]));
    const upload = (sheets: typeof main, prefix: string): Promise<HubReport[]> => runHubJobs(w, hubBatches(w, sheets, { prefix }).map((b): HubJobBody => ({ ...b, concurrency: 8, chunkBytes: 8192 })));

    /* ------------------------------------------------------------ baseline pace on clean sheets */
    const tw = Date.now();
    await ctx.step(`warm-up: ${warm} clean sheets give the baseline pace`, async () => {
      await upload(warmSheets, 'warm');
      await waitSheetsProcessed(w, warm);
    });
    const warmMs = Date.now() - tw;
    ctx.log(`baseline: ${warm} sheets uploaded and read in ${(warmMs / 1000).toFixed(1)}s = ${rate(warm, warmMs)} sheets/s`);

    /* ------------------------------------------------------------ the batch with the corrupt images scattered through it */
    const t1 = Date.now();
    const reports = await ctx.step(`${rest.length + k} sheets upload, ${k} of them corrupt and scattered through the batch`, () => upload(main, 'night'));
    ctx.check(
      'the hubs stored every sheet (damaged ones included: the bytes arrived as sent) and declared their batches complete',
      reports.every((r) => r.state === 'DONE' && r.errors.length === 0 && r.uploaded === r.sheetsPlanned && r.passes.every((p) => p.completed === true)),
      reports.map((r) => ({ state: r.state, errors: r.errors, uploaded: r.uploaded, planned: r.sheetsPlanned })),
    );
    const s1 = await waitSheetsProcessed(w, n);
    const goodMs = Date.now() - t1;
    const goodRate = rate(rest.length, goodMs);
    ctx.log(`behind the corrupt images: ${rest.length} good sheets uploaded and read in ${(goodMs / 1000).toFixed(1)}s = ${goodRate} sheets/s (baseline ${rate(warm, warmMs)}/s)`);
    ctx.check(
      'nothing was held up: the good sheets behind the corrupt ones were processed at a pace of the same order as the baseline',
      warmMs < 2000 || goodRate * 4 >= rate(warm, warmMs),
      { baselineRate: rate(warm, warmMs), rateBehindCorrupt: goodRate },
    );
    ctx.eq('every good sheet is READ, every corrupt one is CORRUPT (nothing stuck RECEIVED)', [s1.sheets.byStatus.READ, s1.sheets.byStatus.CORRUPT, s1.sheets.byStatus.RECEIVED ?? 0], [n - k, k, 0]);

    await ctx.step('the good sheets are scored; the corrupt ones are not', async () => {
      await waitScored(w, 1, n - k);
      const sc = await settleScoring(w, (s) => s.keyVersions[0]!.scored === n - k && s.sheets.known === n - k && s.pendingScoring === 0);
      ctx.eq('scored = good sheets, scoring knows nothing of the corrupt ones', [sc.keyVersions[0]!.scored, sc.sheets.known, sc.pendingScoring], [n - k, n - k, 0]);
      const dlq = (await w.staff.admin.get('/api/v1/ops/dlq/jobs.scan.read', { query: { limit: 100 } })).body as { messages: Array<{ body?: { examId?: string }; payload?: { examId?: string } }> };
      const mine = dlq.messages.filter((m) => JSON.stringify(m).includes(w.examId));
      ctx.eq('nothing of this exam was dead-lettered by the OMR workers', mine.length, 0);
    });

    /* ------------------------------------------------------------ the corrupt sheets are in the review queue */
    const items = await ctx.step('the corrupt sheets are in the review queue, named and explained', async () => {
      const all = await reviewItems(w, { state: 'UNRESOLVED' });
      const c = all.filter((i) => i.kind === 'CORRUPT');
      ctx.eq('exactly the damaged sheets are CORRUPT review items, nothing else is in the queue', [sortedRolls(c.map((i) => i.rollNo)), all.length], [corrupt, k]);
      const views = await mapPool(corrupt.slice(0, 40), 12, (r) => sheetView(w, r));
      ctx.check(
        'each has status CORRUPT with a reason, and knows its hub and batch',
        views.every((v) => v.status === 'CORRUPT' && !!v.reason && !!v.hubId && !!v.batchId),
        views.filter((v) => v.status !== 'CORRUPT' || !v.reason || !v.hubId).slice(0, 3),
      );
      ctx.check('the review items say what is wrong and what to do ("rescan needed", reason, hub, batch)', c.every((i) => typeof i.detail.reason === 'string' && i.detail.note === 'rescan needed' && !!i.detail.hubId && !!i.detail.batchId), c.slice(0, 2));
      return c;
    });

    /* ------------------------------------------------------------ someone is told */
    await ctx.step('someone is told: one operator alert per corrupt sheet', async () => {
      const found = await until(`${k} CORRUPT_SHEET alerts`, async () => {
        const a = (await alerts(w)).filter((x) => x.kind === 'CORRUPT_SHEET');
        return a.length >= k ? a : undefined;
      }, { timeoutMs: 120_000, everyMs: 700 });
      ctx.eq('exactly one alert per corrupt sheet (no alert storm, no silence)', [found.length, sortedRolls(found.map((a) => a.subject))], [k, corrupt]);
      const byRoll = new Map(items.map((i) => [i.rollNo, i]));
      const views = new Map((await mapPool(corrupt.slice(0, 40), 12, (r) => sheetView(w, r))).map((v) => [v.rollNo, v]));
      const wellFormed = found.filter((a) => {
        const v = views.get(a.subject);
        const it = byRoll.get(a.subject)!;
        return a.severity === 'warning' && a.service === 'scanning' && a.ref.reviewId === it.id && (!v || (a.message.includes(a.subject) && a.message.includes(v.hubId!) && a.message.includes(v.batchId!)));
      });
      ctx.eq('each alert names the roll, the hub and batch it came from and points at its review item', wellFormed.length, k);
      const history = await ledgerEvents(w, ['ops.alert']);
      ctx.eq('the history holds exactly one alert event per corrupt sheet', history.filter((e) => (e.payload as { kind: string }).kind === 'CORRUPT_SHEET').length, k);

      // visible through the ops API, to the people whose job it is: the control room's overview counts them, the scanning desk lists and acknowledges them
      const overview = (await patient(() => w.staff.admin.get('/api/v1/ops/overview', { query: { examId: w.examId } }))).body as { notifications?: { alerts?: { open: number } } };
      ctx.check('the control room (ops overview) counts the open alerts', (overview.notifications?.alerts?.open ?? 0) >= k, overview.notifications);
      const desk = (await patient(() => w.staff.scanningOps.get(`${exam}/notifications/alerts`, { query: { state: 'open', limit: 500 } }))).body as { alerts: Array<{ id: string; kind: string }> };
      ctx.eq('the scanning desk sees the same open alerts', desk.alerts.filter((a) => a.kind === 'CORRUPT_SHEET').length, k);
      const mine = found[0]!;
      const ack = await patient(() => w.staff.scanningOps.post(`${exam}/notifications/alerts/${mine.id}/ack`, {}));
      const again = await patient(() => w.staff.scanningOps.post(`${exam}/notifications/alerts/${mine.id}/ack`, {}));
      ctx.check('an operator acknowledges one (and acknowledging it again changes nothing)', ack.body.acked === true && ack.body.alreadyAcked === false && again.body.alreadyAcked === true && again.body.ackedBy === ack.body.ackedBy, [ack.body, again.body]);
      const open = (await patient(() => w.staff.scanningOps.get(`${exam}/notifications/alerts`, { query: { state: 'open', limit: 500 } }))).body as { alerts: Array<{ kind: string }> };
      ctx.eq('... and the others are still open', open.alerts.filter((a) => a.kind === 'CORRUPT_SHEET').length, k - 1);
    });

    /* ------------------------------------------------------------ quarantine and privacy */
    await ctx.step('the damaged bytes are kept for staff and never served to candidates; nobody sees another candidate\'s sheet', async () => {
      const bad = corrupt[0]!;
      const badC = w.byRoll.get(bad)!;
      const good = clean[0]!.rollNo;
      const goodC = w.byRoll.get(good)!;
      const tokens = await candidateTokensOf(w, [badC.candidateId, goodC.candidateId]);
      const staffImg = await fetchImage(w, w.staff.reviewer, bad);
      ctx.check('staff get the quarantined bytes, identical to what was uploaded', staffImg.status === 200 && createHash('sha256').update(staffImg.bytes).digest('hex') === imageShaOf(spec.get(bad)!, 'scan-hub'), { status: staffImg.status });
      const own = await fetchImage(w, tokens.get(goodC.candidateId)!, good);
      ctx.check('a candidate can open their own (good) sheet', own.status === 200 && own.bytes.subarray(1, 4).toString() === 'PNG', { status: own.status });
      const quarantined = await fetchImage(w, tokens.get(badC.candidateId)!, bad);
      ctx.eq('a candidate is not served their own quarantined (damaged) upload', quarantined.status, 404);
      const other = await fetchImage(w, tokens.get(goodC.candidateId)!, bad);
      const otherStatus = await tryReq(() => tokens.get(goodC.candidateId)!.get(`${exam}/sheets/${bad}`));
      ctx.check("a candidate cannot see another candidate's sheet or its status (404, not 403)", other.status === 404 && otherStatus.status === 404, { image: other.status, status: otherStatus.status });
    });

    /* ------------------------------------------------------------ the way out: rescan, await, void */
    const group = (i: number) => (i % 3 === 0 ? 'await+rescan' : i % 3 === 1 ? 'void' : 'rescan');
    const toVoid = corrupt.filter((_, i) => group(i) === 'void');
    const toAwait = corrupt.filter((_, i) => group(i) === 'await+rescan');
    const toRescan = corrupt.filter((_, i) => group(i) !== 'void');
    await ctx.step('reviewers decide: await a rescan / void; then the hub rescans', async () => {
      const reviewer = await mintToken(w, { role: 'reviewer', sub: 'reviewer-16', name: 'Reviewer 16' });
      const byRoll = new Map(items.map((i) => [i.rollNo, i]));
      await mapPool(toVoid, 8, (r) => patient(() => reviewer.post(`${exam}/review/items/${byRoll.get(r)!.id}/resolve`, { decision: 'VOID', note: 'image destroyed' })));
      await mapPool(toAwait, 8, (r) => patient(() => reviewer.post(`${exam}/review/items/${byRoll.get(r)!.id}/resolve`, { decision: 'AWAIT_RESCAN', note: 'hub asked to rescan' })));
      const cov = (await scanSummary(w)).coverage;
      ctx.check(
        'a sheet awaiting its rescan keeps scanning incomplete (the exam cannot complete over it)',
        !cov.complete && cov.presentAwaitingRescan === toAwait.length && cov.voided === toVoid.length && cov.corruptOpen === toRescan.length - toAwait.length,
        cov,
      );
      const rescans = (await runHubJobs(w, [{ hubId: 'HUB-RESCAN', batchId: 'rescan-1', sheets: toRescan.map((r) => rescanOf(spec.get(r)!)), concurrency: 4, chunkBytes: 8192 }]))[0]!;
      ctx.check('the rescans replaced the corrupt images', rescans.state === 'DONE' && rescans.replaced === toRescan.length && rescans.errors.length === 0, rescans);
    });

    await ctx.step('after the rescans scanning is complete and every mark equals the oracle', async () => {
      const cov = await until('scanning complete', async () => {
        const s = await scanSummary(w);
        return s.coverage.complete ? s : undefined;
      }, { timeoutMs: 180_000, everyMs: 700 });
      ctx.eq('no open item, no sheet awaiting a rescan, the voided ones counted', [Object.values(cov.review.openByKind).reduce((a, b) => a + b, 0), cov.coverage.presentAwaitingRescan, cov.coverage.voided], [0, 0, toVoid.length]);
      const eligible = n - toVoid.length;
      await waitScored(w, 1, eligible);
      const sc = await settleScoring(w, (s) => s.keyVersions[0]!.scored === eligible && s.pendingScoring === 0);
      ctx.eq('every sheet except the voided ones is scored exactly once', [sc.keyVersions[0]!.scored, sc.sheets.eligible, sc.pendingScoring], [eligible, eligible, 0]);
      const req = await requestNormRun(w, { keyVersion: 1, final: false });
      const run = await waitNormRun(w, 1, { final: false, normRunId: req.body.normRunId });
      const rolls = plan.sheets.map((s) => s.rollNo).filter((r) => !toVoid.includes(r));
      const sheets = oracleSheets(w, plan, rolls);
      const raw = oracleRaw(sheets, key);
      const { marks, duplicates } = await marksOfRun(w, run.normRunId);
      ctx.eq('one mark per eligible sheet, none twice', [marks.length, duplicates], [eligible, 0]);
      const bad = diffMarks(marks, raw, oracleNormalise(sheets, raw));
      ctx.check('every mark (rescanned sheets included) equals the oracle', bad.length === 0, bad.slice(0, 5));
    });
  },
};
