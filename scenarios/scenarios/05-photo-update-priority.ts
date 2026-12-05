/**
 * Scenario 5 - A candidate updates their photo after their card was generated, in the middle of a bulk run.
 *
 * Purpose
 *   "Only their card is regenerated, and it jumps ahead of the bulk run." Last year thousands of admit cards carried an old
 *   photo; the fix must replace exactly the cards whose photo changed, make the old QR invalid at once (invariant 8) and must not
 *   queue behind a bulk backlog (priority lane: urgent work does not wait for bulk work).
 *
 * Setup
 *   A candidates are allocated and get their cards (run 1, finished). Then M late applicants are seeded and topped up into the
 *   remaining seats; their release is the BULK run that is still in progress when candidate X uploads a new photo
 *   (as soon as its first chunk is rendered: 5% of the run, at least one chunk). Candidate Y uploads two photos in quick succession
 *   (v2 then v3) and X re-sends identical bytes.
 *
 * Faults injected
 *   Concurrency of the nastiest kind for this feature: a photo update arriving while ~90% of a bulk run is still queued, a
 *   second update superseding a card that has not even been rendered yet, and an idempotent re-upload.
 *
 * What is checked
 *   - the OLD token of X answers invalid (SUPERSEDED, reason PHOTO_UPDATED) within seconds - before the new card exists - and
 *     stays invalid; the NEW token is VALID once issued; the new card carries photo version 2 and its PDF differs from the old one;
 *   - priority: from the ledger's total order, X's new card was issued ahead of at least half of the bulk cards that were still
 *     waiting when the photo arrived, and at most a few chunks (the two in flight) completed in between;
 *   - only the affected candidates changed: nobody but X and Y holds a card of version >= 2, exactly X v1 and the older cards of Y were
 *     invalidated, every other card is untouched (summary: ISSUED = A + M, nothing queued afterwards);
 *   - Y ends with exactly one live card made from photo version 3 (the latest); all older tokens are invalid; identical bytes change
 *     nothing. Two uploads 50 ms apart may be answered with two new cards (v2, then v3) or - when the card service sees both before it
 *     has acted on the first - with ONE new card (v2, already carrying photo 3): both are correct, a card with the old photo is not;
 *   - the bulk run is unaffected: planned = done = M, nothing failed; the lookup read model shows one VALID token per candidate.
 *   Afterwards the runner checks every service invariant (CARD-1..CARD-8: one live card per candidate, photo/seat snapshots equal
 *   the candidate's current ones, every invalidated card has a timestamp, ...).
 *
 * Scale (A early + M bulk): tiny 200 + 1,000, small 500 + 5,000, medium 2,000 + 30,000, large 5,000 + 150,000,
 *   full 50,000 + 850,000 (the brief's 9 lakh).
 */
import type { Scenario } from '../lib/runner';
import { until } from '../lib/http';
import { sha256 } from '@ph/kernel';
import {
  buildSeatedWorld,
  cardHistory,
  cardRun,
  cardSummary,
  forEachHistoryEvent,
  makePhoto,
  mintCandidates,
  readModelStatus,
  releaseCards,
  runAllocation,
  sampleSpread,
  seedApplicants,
  verifyToken,
  waitForCardInputs,
  waitForCards,
  mapPool,
} from '../lib/world';

export const scenario05: Scenario = {
  id: 5,
  slug: 'photo-update-priority',
  title: 'A photo update regenerates only that card, ahead of the bulk run, and the old QR turns invalid',
  invariants: [8, 10],
  level: 'strong',
  async run(ctx) {
    const A = ctx.pick({ tiny: 200, small: 500, medium: 2000, large: 5000, full: 50_000 });
    const M = ctx.pick({ tiny: 1000, small: 5000, medium: 30_000, large: 150_000, full: 850_000 });
    const chunk = 100;

    /* ------------------------------------------------------------------ run 1: the early candidates get their cards */
    const world = await ctx.step(`early candidates: ${A} allocated and their cards generated`, async () => {
      const w = await buildSeatedWorld(ctx, A, { forCards: true, centres: { targetCandidates: A + M } });
      const { runId } = await releaseCards(ctx);
      await waitForCards(ctx, { runId, expected: A });
      return w;
    });
    const earlyIds = world.pop.ids();
    const X = earlyIds[Math.floor(A / 3)]!;
    const Y = earlyIds[Math.floor((2 * A) / 3)]!;
    const [cx, cy] = [(await mintCandidates(ctx, [X], { ipOffset: 1 })).get(X)!, (await mintCandidates(ctx, [Y], { ipOffset: 2 })).get(Y)!];
    const xBefore = await cardHistory(ctx, X);
    const oldToken = xBefore.versions[0]!.token;
    const pdfBefore = await cx.getBytes(`/api/v1/exams/${ctx.examId}/cards/me/download`);
    // the QR check is served by the lookup read model, which projects card.issued a moment after the card service issued it
    const qrBefore = await until("the lookup service projects X's v1 card", async () => {
      const r = await verifyToken(ctx, oldToken);
      return r.status === 'VALID' ? r : false;
    }, { everyMs: 200, timeoutMs: 60_000 }).catch(() => undefined);
    ctx.check('before the update X holds a valid v1 card and the QR check says VALID', xBefore.liveVersion === 1 && qrBefore?.status === 'VALID', xBefore.versions);

    /* ------------------------------------------------------------------ the late applicants and their bulk run */
    await ctx.step(`late applicants: ${M} more seeded and topped up into the remaining seats`, async () => {
      await seedApplicants(ctx, M);
      const run = await runAllocation(ctx, { kind: 'TOPUP', expectApplicants: A + M });
      ctx.eq('the top-up seated every late applicant and moved nobody', [run.stats.assigned, run.stats.written?.moved ?? 0], [M, 0]);
      await waitForCardInputs(ctx, { expectSeated: A + M });
    });
    const bulk = await ctx.step('release the bulk run for the late applicants', () => releaseCards(ctx));
    // as soon as the bulk run is really rendering (not at a fixed share: a fast machine finishes a small run while the harness is still polling)
    const threshold = Math.max(chunk, Math.floor(M * 0.05));
    await ctx.step('bulk run in progress: X uploads a new photo (as soon as the first chunk is rendered), Y uploads two, X re-sends the same bytes', async () => {
      await until('bulk run has rendered its first chunk', async () => (await cardRun(ctx, bulk.runId)).done >= threshold, { everyMs: 50, timeoutMs: Math.max(120_000, M * 40) });
      const newPhotoX = makePhoto(`${ctx.examId}:X:new`);
      const t0 = Date.now();
      const up = await cx.put(`/api/v1/exams/${ctx.examId}/applications/me/photo`, undefined, { raw: newPhotoX, headers: { 'content-type': 'image/png' } });
      ctx.check('the photo update was accepted as version 2', up.body.photo?.version === 2 && up.body.unchanged === false, up.body);
      const invalidAfterMs = await until('old token of X turns invalid', async () => ((await verifyToken(ctx, oldToken)).valid === false ? Date.now() - t0 : false), { everyMs: 50, timeoutMs: 30_000 });
      ctx.log(`old QR of X invalid ${invalidAfterMs} ms after the upload`);
      ctx.check('the old QR was invalid within 10 s (before any new card could exist)', invalidAfterMs < 10_000, invalidAfterMs);
      const y2 = await cy.put(`/api/v1/exams/${ctx.examId}/applications/me/photo`, undefined, { raw: makePhoto(`${ctx.examId}:Y:2`), headers: { 'content-type': 'image/png' } });
      const y3 = await cy.put(`/api/v1/exams/${ctx.examId}/applications/me/photo`, undefined, { raw: makePhoto(`${ctx.examId}:Y:3`), headers: { 'content-type': 'image/png' } });
      ctx.eq('Y uploaded photo versions 2 then 3', [y2.body.photo.version, y3.body.photo.version], [2, 3]);
      const same = await cx.put(`/api/v1/exams/${ctx.examId}/applications/me/photo`, undefined, { raw: newPhotoX, headers: { 'content-type': 'image/png' } });
      ctx.check('re-sending identical bytes is a no-op (unchanged, still version 2)', same.body.unchanged === true && same.body.photo.version === 2, same.body);
    });

    /* ------------------------------------------------------------------ X's new card */
    const xNow = await ctx.step("wait for X's regenerated card", () =>
      until(
        'X has an ISSUED v2',
        async () => {
          const h = await cardHistory(ctx, X);
          return h.liveVersion === 2 && h.versions.find((v) => v.version === 2)?.status === 'ISSUED' ? h : false;
        },
        { everyMs: 100, timeoutMs: 300_000 },
      ),
    );
    const progressWhenXDone = await cardRun(ctx, bulk.runId);
    ctx.log(`X's new card issued while the bulk run was at ${progressWhenXDone.done}/${M} (${progressWhenXDone.state})`);
    const [v1, v2] = [xNow.versions.find((v) => v.version === 1)!, xNow.versions.find((v) => v.version === 2)!];
    ctx.check('X: v1 SUPERSEDED (PHOTO_UPDATED), v2 ISSUED with photo version 2, live version 2', v1.status === 'SUPERSEDED' && v1.reason === 'PHOTO_UPDATED' && v2.photoVersion === 2 && xNow.liveVersion === 2, xNow.versions);
    const oldV = await verifyToken(ctx, oldToken);
    // the QR check is served by the lookup read model, which projects card.issued a moment after the card service issued it
    const newV = await until('the new token verifies as VALID', async () => {
      const r = await verifyToken(ctx, v2.token);
      return r.valid ? r : false;
    }, { everyMs: 100, timeoutMs: 30_000 });
    ctx.check('X: the old token verifies as invalid (SUPERSEDED) and the new token as VALID', oldV.valid === false && oldV.status === 'SUPERSEDED' && newV.valid === true && newV.status === 'VALID' && newV.cardVersion === 2, { oldV, newV });
    const pdfAfter = await cx.getBytes(`/api/v1/exams/${ctx.examId}/cards/me/download`);
    ctx.check('X now downloads the NEW card (different bytes, ETag = new token)', pdfAfter.status === 200 && sha256(pdfAfter.bytes) !== sha256(pdfBefore.bytes) && pdfAfter.headers.get('etag') === `"${v2.token}"`, { before: pdfBefore.headers.get('etag'), after: pdfAfter.headers.get('etag') });

    /* ------------------------------------------------------------------ Y, who changed it twice */
    const yNow = await until(
      'Y ends with one ISSUED card made from the latest photo (version 3)',
      async () => {
        const h = await cardHistory(ctx, Y);
        const live = h.versions.find((v) => v.version === h.liveVersion);
        return live?.status === 'ISSUED' && live.photoVersion === 3 && h.versions.every((v) => v.status !== 'QUEUED') ? h : false;
      },
      { everyMs: 100, timeoutMs: 300_000 },
    );
    const yLive = yNow.versions.find((v) => v.version === yNow.liveVersion)!;
    const yOld = yNow.versions.filter((v) => v.version !== yNow.liveVersion);
    ctx.log(`Y's two uploads were answered with ${yOld.length} new card${yOld.length === 1 ? '' : 's'}: live v${yLive.version} (${yLive.version === 2 ? 'both uploads were seen together and coalesced into one card' : 'one card per upload'})`);
    ctx.check(
      'Y: exactly one live card, made from photo version 3; every older version is SUPERSEDED (PHOTO_UPDATED); versions are 1..k with k = 2 or 3',
      yNow.versions.filter((v) => v.status === 'ISSUED' || v.status === 'QUEUED').length === 1 &&
        yLive.photoVersion === 3 &&
        yOld.every((v) => v.status === 'SUPERSEDED' && v.reason === 'PHOTO_UPDATED') &&
        [2, 3].includes(yNow.versions.length) &&
        yNow.versions.map((v) => v.version).sort((a, b) => a - b).every((v, i) => v === i + 1),
      yNow.versions,
    );
    const yTokens = await Promise.all(
      yNow.versions.map((v) =>
        v.version === yLive.version
          ? until('the live token of Y verifies as VALID', async () => {
              const r = await verifyToken(ctx, v.token);
              return r.valid ? r : false;
            }, { everyMs: 100, timeoutMs: 30_000 })
          : verifyToken(ctx, v.token),
      ),
    );
    ctx.check(
      "Y: the QR of every older card is invalid, the QR of the live card is VALID",
      yNow.versions.every((v, i) => (v.version === yLive.version ? yTokens[i]!.valid === true : !yTokens[i]!.valid)),
      yTokens,
    );

    /* ------------------------------------------------------------------ the bulk run finishes unaffected */
    const bulkRun = await ctx.step('the bulk run finishes', async () => (await waitForCards(ctx, { runId: bulk.runId, expected: A + M }))!);
    ctx.eq('bulk run: planned = done = M, nothing failed', [bulkRun.planned, bulkRun.done, bulkRun.failed, bulkRun.state], [M, M, 0, 'COMPLETED']);
    const sum = await cardSummary(ctx);
    const replaced = 1 + yOld.length;
    ctx.eq(`summary: A + M ISSUED (one per candidate), exactly ${replaced} superseded (X v1 and Y's older cards), nothing queued or withdrawn`, [sum.cards.ISSUED, sum.cards.SUPERSEDED, sum.cards.QUEUED, sum.cards.WITHDRAWN], [A + M, replaced, 0, 0]);

    /* ------------------------------------------------------------------ order of completion, from the ledger */
    const led = await ctx.step('ledger: order of completion', () =>
      until(
        'ledger shows the whole story',
        async () => {
          const photoEvents: Array<{ seq: number; candidateId: string }> = [];
          const issued: Array<{ seq: number; items: Array<{ candidateId: string; version: number; runId: string | null; urgent: boolean }> }> = [];
          const invalidated: Array<{ candidateId: string; version: number; reason: string }> = [];
          await forEachHistoryEvent(ctx, ['application.photo_updated', 'card.issued', 'card.invalidated'], (e) => {
            if (e.type === 'application.photo_updated') photoEvents.push({ seq: e.seq, candidateId: e.payload.candidateId });
            else if (e.type === 'card.issued') issued.push({ seq: e.seq, items: e.payload.items });
            else for (const it of e.payload.items) invalidated.push({ candidateId: it.candidateId, version: it.version, reason: it.reason });
          });
          const bulkItems = issued.filter((e) => e.items.some((i) => i.runId === bulk.runId)).reduce((s, e) => s + e.items.length, 0);
          return bulkItems >= M && issued.some((e) => e.items.some((i) => i.candidateId === X && i.version === 2)) ? { photoEvents, issued, invalidated } : false;
        },
        { timeoutMs: Math.max(90_000, M * 10), everyMs: 1000 },
      ),
    );
    const updateSeq = led.photoEvents.find((p) => p.candidateId === X)!.seq;
    const xIssuedSeq = led.issued.find((e) => e.items.some((i) => i.candidateId === X && i.version === 2))!.seq;
    const bulkAfterUpdate = led.issued.filter((e) => e.seq > updateSeq && e.items.every((i) => i.runId === bulk.runId));
    const remainingAtUpdate = bulkAfterUpdate.reduce((s, e) => s + e.items.length, 0);
    const afterX = bulkAfterUpdate.filter((e) => e.seq > xIssuedSeq).reduce((s, e) => s + e.items.length, 0);
    const between = remainingAtUpdate - afterX;
    ctx.log(`bulk cards still to be issued when the photo arrived: ${remainingAtUpdate}; issued between the upload and X's new card: ${between}; after it: ${afterX} (chunk = ${chunk})`);
    ctx.check(`priority lane: X's new card was issued ahead of at least half (${afterX} of ${remainingAtUpdate}) of the bulk cards still waiting`, remainingAtUpdate >= 4 * chunk && afterX >= remainingAtUpdate * 0.5, { remainingAtUpdate, afterX, between });
    ctx.check(`priority lane: at most ${Math.min(6 * chunk, Math.floor(remainingAtUpdate * 0.6))} bulk cards (the chunks already in flight) completed between the upload and X's new card`, between <= Math.min(6 * chunk, Math.floor(remainingAtUpdate * 0.6)), { between, remainingAtUpdate });

    const reissued = led.issued.flatMap((e) => e.items).filter((i) => i.version >= 2);
    const reissuedFor = new Set(reissued.map((i) => i.candidateId));
    ctx.check('only X and Y were regenerated: nobody else holds a card of version >= 2', [...reissuedFor].every((id) => id === X || id === Y), [...reissuedFor]);
    const yIssued = reissued.filter((i) => i.candidateId === Y).map((i) => i.version).sort((a, b) => a - b);
    ctx.check('X got exactly one new card issued (v2); Y got its live card issued (an intermediate v2 may have been superseded before it was ever rendered)', JSON.stringify(reissued.filter((i) => i.candidateId === X).map((i) => i.version)) === '[2]' && yIssued.length >= 1 && yIssued.at(-1) === yLive.version && yIssued.every((v) => v >= 2 && v <= yLive.version), { x: reissued.filter((i) => i.candidateId === X).map((i) => i.version), y: yIssued, yLive: yLive.version });
    ctx.check('every regenerated card was issued as urgent work', reissued.every((i) => i.urgent === true && i.runId === null), reissued.slice(0, 3));
    const inv = led.invalidated.map((i) => `${i.candidateId === X ? 'X' : i.candidateId === Y ? 'Y' : i.candidateId}:v${i.version}:${i.reason}`).sort();
    ctx.eq("exactly X v1 and Y's older cards were invalidated, all for PHOTO_UPDATED", inv, ['X:v1:PHOTO_UPDATED', ...yOld.map((v) => `Y:v${v.version}:PHOTO_UPDATED`)].sort());

    /* ------------------------------------------------------------------ everyone else is untouched, and the read model agrees */
    const others = sampleSpread(earlyIds.filter((id) => id !== X && id !== Y), ctx.pick({ tiny: 60, small: 100, medium: 150, large: 200, full: 200 }));
    const untouched = await mapPool(others, 16, async (id) => {
      const h = await cardHistory(ctx, id);
      return h.versions.length === 1 && h.versions[0]!.status === 'ISSUED' && h.versions[0]!.photoVersion === 1;
    });
    ctx.check('sampled early candidates (who did not touch their photo) still hold their original v1 card', untouched.every(Boolean), untouched.filter((u) => !u).length);
    const rm = await until(
      'lookup shows one VALID token per live card',
      async () => {
        const status = await readModelStatus(ctx);
        return status.projections.cardsCurrent.byState.ISSUED === A + M && status.projections.cardVersions.byStatus.VALID === A + M ? status : false;
      },
      { timeoutMs: Math.max(120_000, M * 10), everyMs: 1000 },
    );
    ctx.eq('lookup read model: A + M cards READY, exactly A + M tokens VALID and the replaced ones SUPERSEDED (not valid anywhere)', [rm.projections.cardsCurrent.byState.ISSUED, rm.projections.cardVersions.byStatus.VALID, rm.projections.cardVersions.byStatus.SUPERSEDED ?? 0], [A + M, A + M, replaced]);
  },
};
