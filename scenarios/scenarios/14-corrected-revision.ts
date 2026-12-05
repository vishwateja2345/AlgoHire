/**
 * Scenario 14: after publication one shift's normalisation is found wrong. A corrected, numbered revision with a reason is published,
 * ranks change, every affected department is notified once with a valid signature, including one whose endpoint is down for a day.
 *
 * Purpose   Chairman: "if we ever have to correct one, every change must be visible and explained"; departments: "we need to know at once if
 *           a selection changes, even if our server was down when it did". Invariant 7: a published result never changes silently.
 * Setup     A complete exam (applicants, allocation, key, sheets, scoring, FINAL key) and 40 departments wired to the department simulator
 *           (one endpoint and one HMAC secret per department). Revision 1 is built with a deliberately WRONG normalisation spec (v2: shift 2's
 *           mean pinned too high and its spread too narrow) and published at its announced minute. The oracle predicts both the wrong
 *           revision 1 and the correct revision 2.
 * Faults    * the injected normalisation error itself (the wrong override), found after publication and fixed by a new spec version (v3);
 *           * one affected department's endpoint is DOWN from before the correction is published until a day later on the exam clock (the
 *             clock is moved in 6-hour steps so the platform's retry schedule runs against it), then it comes back.
 * Checks    revision 2 is a numbered CORRECTION with the mandatory reason (refused without one), revision 1 is refused for withdrawal and stays
 *           readable, byte for byte, as history (invariant 7); while revision 2 is staged but its minute has not come, every lookup still
 *           returns revision 1 unchanged; at its minute everyone gets the oracle's documents with the revision history, the per-candidate
 *           `change` and the `explain` of the normalisation parameters; the diff and the changed count equal the oracle's; every department
 *           has exactly one new, correctly signed notification whose lists, deltas and digest equal the oracle's (verified here with the documented
 *           HMAC procedure, on the pull feed, and by the simulator's independent verifier on the pushed copy); the down department received
 *           nothing for a day, kept retrying on the exam clock, can catch up from its feed cursor while still down, and gets the same notification,
 *           in order and exactly once, as soon as it is back; the candidates whose result changed are notified (revised campaign).
 * Invariants 7 (correction visible, numbered, explained, never silent), 6 (the correction goes through the same gate), 9 (the revised
 *           campaign reaches everybody it must), 8 (the replaced selection list shows as invalid) and every platform invariant at the end.
 * Scale     tiny 200 candidates (about 1.5 minutes: it waits for two notification campaigns and walks the exam clock a day), small 1,200,
 *           medium 5,000, large 20,000, full 900,000 (same flow; the revised-result notifications then go to the changed candidates only).
 */
import { affectedDepartments, changedBetween, checkAll, createWorld, defineDepartments, examNowMs, expectation, expectedNotice, finaliseKey, finalNormalisation, getRevision, lookupOnce, noticeDigest, postSpec, publishRevision, pullFeed, round1, secondsSince, stageRevision, sweep, verifyLookups, verifyNotification, visitorAddress, waitCampaignComplete, waitPublished, windowFor, wireDepartments, wrongSpecFor, configureCampaign, closeLookupAgents } from '../lib/pubworld';
import type { DeptNoticeBody, FeedEntry, LookupBody } from '../lib/pubworld';
import type { Scenario } from '../lib/runner';
import { stableStringify } from '@ph/kernel';
import { until } from '../lib/http';

const REASON = 'Shift 2 normalisation parameters were found to be wrong (mean and standard deviation had been pinned by hand); recomputed from the marks of all shifts.';
const DAY_STEP_S = 6 * 3600 + 60;

export const scenario14: Scenario = {
  id: 14,
  slug: 'corrected-revision',
  title: 'A wrong shift normalisation is corrected after publication: numbered revision, ranks change, every department notified once, even the one that was down for a day',
  invariants: [6, 7, 8, 9],
  level: 'outstanding',
  async run(ctx) {
    ctx.onCleanup(async () => closeLookupAgents());
    const n = ctx.pick({ tiny: 200, small: 1200, medium: 5000, large: 20_000, full: 900_000 });
    const world = await createWorld(ctx, { n });
    const { stack } = world; // patient admin client: this platform is shared and the edge limits one address
    await ctx.step('40 departments wired to the department simulator, final key', async () => {
      await defineDepartments(world);
      await finaliseKey(world);
    });
    const wiring = await wireDepartments(world);
    const ro = world.roles.resultsOfficer;

    /* ---------------------------------------------------------------- the oracle's two worlds */
    const exp0 = expectation(world, {});
    let k = 1;
    let wrong = wrongSpecFor(exp0, 2, k);
    let exp1 = expectation(world, wrong);
    let affected = affectedDepartments(world, exp1, exp0);
    while ((affected.length < 3 || changedBetween(exp1, exp0).length < 10) && k < 3) {
      k++;
      wrong = wrongSpecFor(exp0, 2, k);
      exp1 = expectation(world, wrong);
      affected = affectedDepartments(world, exp1, exp0);
    }
    const changed = changedBetween(exp1, exp0);
    ctx.check('precondition: the injected error moves ranks and selections of several departments (so the correction has something to say)', changed.length >= 10 && affected.length >= 2, { changed: changed.length, affected: affected.length });
    const downDept = ctx.rng.pick(affected);
    ctx.log(`wrong spec ${JSON.stringify(wrong.overrides)}; the correction changes ${changed.length}/${n} candidates and ${affected.length} departments; ${downDept} will be down`);

    /* ---------------------------------------------------------------- revision 1, built on the wrong spec, published */
    const p1 = await ctx.step('publish revision 1 on the WRONG normalisation (spec v2)', () => publishRevision(world, { spec: wrong, specReason: 'shift 2 parameters pinned by hand (injected error, scenario 14)' }));
    ctx.eq('revision 1 digest equals the oracle computed with the wrong spec', p1.manifest.digest, exp1.digest);
    const live1 = await verifyLookups(world, exp1, { revision: 1, publishAt: p1.publishAt, keyVersion: 1, specVersion: p1.specVersion });
    checkAll(ctx, 'revision 1 is what every candidate sees (the wrong result, as published)', live1.problems, live1.total);
    const before = new Map<string, string>([...live1.docs].map(([roll, d]) => [roll, JSON.stringify(d)]));
    const rev1Merit = await ro.get<{ digest: string; items: unknown[]; nextCursor: number | null }>(`/api/v1/exams/${ctx.examId}/results/merit`, { query: { revision: 1, limit: 1000 } });
    await until(
      'every department received the initial list',
      async () => (await Promise.all(world.departments.map((d) => wiring.received(d.deptId)))).every((r) => r.received >= 1),
      { timeoutMs: 300_000, everyMs: 500 },
    );

    /* ---------------------------------------------------------------- an affected department goes down */
    await ctx.step(`${downDept}'s endpoint goes down`, async () => wiring.setDown(downDept, true));
    ctx.onCleanup(async () => wiring.setDown(downDept, false));

    /* ---------------------------------------------------------------- the error is found; the fix is a new spec version */
    const run2 = await ctx.step('the error is found: spec v3 (no manual override) and a new FINAL normalisation', async () => {
      const v3 = await postSpec(world, {}, REASON);
      return finalNormalisation(world, v3);
    });
    const exp2 = expectation(world, {});
    ctx.eq('the corrected normalisation run is spec version 3', run2.specVersion, 3);
    const now = await examNowMs(world);
    const publishAt2 = new Date(Math.ceil((now + 600_000) / 1000) * 1000).toISOString();
    await ctx.step('a correction without a reason is refused; a published revision cannot be withdrawn', async () => {
      // the gate looks at the marks before it looks at the reason: wait until the results service holds every mark of the corrected run
      const noReason = await until(
        'the results service has the marks of the corrected run (so that the reason is what refuses the request)',
        async () => {
          const r = await ro.post(`/api/v1/exams/${ctx.examId}/results/revisions`, { normRunId: run2.normRunId, publishAt: publishAt2 }, { ok: [409, 422] });
          return r.status === 409 && JSON.stringify(r.body).includes('MARKS_INCOMPLETE') ? false : r;
        },
        { timeoutMs: 300_000, everyMs: 700 },
      );
      ctx.check('staging revision 2 without a reason is refused (422 REASON_REQUIRED)', noReason.status === 422 && noReason.body?.error?.code === 'REASON_REQUIRED', { status: noReason.status, body: noReason.body?.error });
      const wd = await ro.post(`/api/v1/exams/${ctx.examId}/results/revisions/1/withdraw`, { reason: 'trying to make it disappear' }, { ok: [409] });
      ctx.check('withdrawing the published revision 1 is refused (409): corrections are new revisions, never edits', wd.status === 409, { status: wd.status, body: wd.body?.error });
    });
    const staged2 = await ctx.step(`stage revision 2 (CORRECTION) for ${publishAt2}`, async () => {
      const st = await stageRevision(world, { normRunId: run2.normRunId, publishAt: publishAt2, reason: REASON });
      await configureCampaign(world, 2, { windowSeconds: windowFor(changed.length), smsReceiptTimeoutSec: 4, waReceiptTimeoutSec: 25 });
      return st;
    });
    ctx.log(`revision 2 staged in ${staged2.stagingMs} ms`);
    ctx.check('revision 2 is a numbered CORRECTION of revision 1, with the reason, and the oracle digest', staged2.manifest.revision === 2 && staged2.manifest.kind === 'CORRECTION' && staged2.manifest.previousRevision === 1 && staged2.manifest.reason === REASON && staged2.manifest.digest === exp2.digest, staged2.manifest);
    ctx.eq('changedCount equals the oracle (candidates whose rank, marks or selection differ)', staged2.manifest.changedCount, changed.length);

    await ctx.step('while revision 2 is staged but its minute has not come, revision 1 is served unchanged', async () => {
      const cands = world.cands.length <= 3000 ? world.cands : ctx.rng.shuffle([...world.cands]).slice(0, 3000);
      const rs = await sweep(world.crowd.base, ctx.examId, cands, 48, 30_000_000);
      const bad = rs.flatMap((r, i) => (r.status === 200 && JSON.stringify(r.body) === before.get(cands[i]!.rollNo) ? [] : [`${cands[i]!.rollNo}: ${r.status}`]));
      checkAll(ctx, 'every answer is byte-identical to revision 1 as published (nothing leaks from the staged correction)', bad, cands.length);
      const st = await stack.anon.get(`/api/v1/exams/${ctx.examId}/results/status`);
      ctx.eq('public status is still LIVE with revision 1', st.body, { state: 'LIVE', revision: 1, publishedAt: p1.publishAt });
      const notices = await stack.anon.get<{ items: Array<{ revision: number }> }>(`/api/v1/exams/${ctx.examId}/results/notifications`);
      ctx.eq('the public notice board lists only revision 1', notices.body.items.map((i) => i.revision), [1]);
    });

    /* ---------------------------------------------------------------- the correction goes live */
    await ctx.step('the correction\'s announced minute passes', async () => {
      await stack.clock.setTo(ctx.examId, new Date(Date.parse(publishAt2) + 1000).toISOString());
      await waitPublished(world, 2);
    });
    const live2 = await verifyLookups(world, exp2, { revision: 2, publishAt: publishAt2, keyVersion: 1, specVersion: run2.specVersion });
    checkAll(ctx, 'every candidate sees the corrected result (marks, rank, selection equal the oracle)', live2.problems, live2.total);
    await ctx.step('history, per-candidate change and explanation', async () => {
      const bad: string[] = [];
      let explained = 0;
      let rankMoved = 0;
      const changedSet = new Set(changed);
      for (const [roll, d] of live2.docs) {
        const e1 = exp1.byRoll.get(roll)!;
        const e2 = exp2.byRoll.get(roll)!;
        const was = JSON.parse(before.get(roll)!) as LookupBody;
        if (d.revisions.length !== 2) {
          bad.push(`${roll}: ${d.revisions.length} revisions in the history`);
          continue;
        }
        if (JSON.stringify(d.revisions[0]) !== JSON.stringify(was.revisions[0])) bad.push(`${roll}: revision 1 entry changed silently`);
        const r2 = d.revisions[1]!;
        if (r2.reason !== REASON || r2.kind !== 'CORRECTION') bad.push(`${roll}: revision 2 reason/kind ${r2.kind}`);
        if (changedSet.has(roll) !== (r2.change !== null)) bad.push(`${roll}: change object ${r2.change === null ? 'missing' : 'present'} but oracle says changed=${changedSet.has(roll)}`);
        if (r2.change && (r2.change.prevRevision !== 1 || r2.change.prevRank !== e1.rank || r2.change.prevNormalisedX100 !== e1.normalisedX100)) bad.push(`${roll}: change says was rank ${r2.change.prevRank}/${r2.change.prevNormalisedX100}, revision 1 said ${e1.rank}/${e1.normalisedX100}`);
        if (e1.rank !== e2.rank) rankMoved++;
        const ex = d.explain;
        if (e1.normalisedX100 !== e2.normalisedX100) {
          if (!ex) bad.push(`${roll}: marks changed but no explain`);
          else {
            explained++;
            if (ex.prev.specVersion !== p1.specVersion || ex.normalisedDeltaX100 !== e2.normalisedX100 - e1.normalisedX100 || ex.rawDeltaX100 !== 0) bad.push(`${roll}: explain deltas ${ex.normalisedDeltaX100}/${ex.rawDeltaX100} prev spec ${ex.prev.specVersion}`);
            const nz = ex.normalisation;
            const ov = wrong.overrides!['2']!;
            if (!nz || nz.shift !== 2 || Math.abs(nz.prevShiftMean - ov.mean!) > 0.011 || Math.abs(nz.shiftMean - exp0.shiftStats[2]!.mean) > 0.011) bad.push(`${roll}: explain.normalisation ${JSON.stringify(nz)}`);
          }
        } else if (ex && ex.normalisedDeltaX100 !== 0) bad.push(`${roll}: unchanged marks but explain delta ${ex.normalisedDeltaX100}`);
      }
      checkAll(ctx, 'every candidate sees both revisions: the old one unchanged, the new one with its reason, a per-candidate change and an explanation of the normalisation parameters', bad, live2.docs.size);
      ctx.check('ranks really changed, and shift-2 candidates carry an explanation', rankMoved >= 5 && explained >= 5, { rankMoved, explained });
      const sample = [...changedSet][0]!;
      const tl = await world.roles.helpdesk.get(`/api/v1/exams/${ctx.examId}/timeline/${sample}`);
      const why: string = tl.body.answers.whyDidMyMarksChange;
      ctx.check('the helpdesk can answer "why did my marks change" from the data (both revisions, the reason)', why.includes('revision 1') && why.includes('revision 2') && why.includes('Reason recorded'), why);
    });

    await ctx.step('the revisions and merit lists on the results side: nothing was rewritten', async () => {
      const revs = await ro.get<{ liveRevision: number; revisions: Array<{ revision: number; status: string; supersededBy: number | null; digest: string; changedCount: number; reason: string | null; kind: string }> }>(`/api/v1/exams/${ctx.examId}/results/revisions`);
      const [r1, r2] = revs.body.revisions;
      ctx.check('revision 1 is SUPERSEDED by 2 with its digest untouched; revision 2 is the live CORRECTION with its reason', r1!.status === 'SUPERSEDED' && r1!.supersededBy === 2 && r1!.digest === exp1.digest && r2!.status === 'PUBLISHED' && r2!.reason === REASON && revs.body.liveRevision === 2, revs.body.revisions);
      const old = await ro.get<{ valid: boolean; supersededBy: number; digest: string; items: unknown[] }>(`/api/v1/exams/${ctx.examId}/results/merit`, { query: { revision: 1, limit: 1000 } });
      ctx.check('the old merit list is still readable, flagged as superseded, and its first page is exactly what was published', old.body.valid === false && old.body.supersededBy === 2 && JSON.stringify(old.body.items) === JSON.stringify(rev1Merit.body.items), { valid: old.body.valid, supersededBy: old.body.supersededBy });
      const diff: string[] = [];
      let cursor: string | undefined;
      do {
        const d = await ro.get<{ items: Array<{ rollNo: string; change: string }>; nextCursor: string | null }>(`/api/v1/exams/${ctx.examId}/results/revisions/2/diff`, { query: { limit: 1000, cursor } });
        diff.push(...d.body.items.map((i) => i.rollNo));
        cursor = d.body.nextCursor ?? undefined;
      } while (cursor);
      ctx.eq('the revision diff lists exactly the candidates the oracle says changed', diff.sort(), [...changed].sort());
    });

    /* ---------------------------------------------------------------- departments */
    await ctx.step('both notification campaigns finish before the clock walks a day', async () => {
      const c1 = await waitCampaignComplete(world, 1, Math.max(900_000, (n / 30) * 1000));
      const c2 = await waitCampaignComplete(world, 2, 900_000);
      ctx.check('revision 1 notified everybody; revision 2 notified exactly the candidates whose result changed (kind RESULT_REVISED)', c1.targets.total === n && c1.reached === n && c2.kind === 'RESULT_REVISED' && c2.targets.total === changed.length && c2.reached === changed.length, { c1: c1.targets, c2: c2.targets, kind2: c2.kind, reached2: c2.reached });
    });

    const others = world.departments.filter((d) => d.deptId !== downDept);
    await until('every healthy department received revision 2', async () => (await Promise.all(others.map((d) => wiring.received(d.deptId)))).every((r) => r.events.some((e) => e.revision === 2)), { timeoutMs: 300_000, everyMs: 500 });
    await ctx.step('every affected department has exactly one correctly signed notification (pull feed verified with the documented HMAC procedure)', async () => {
      const bad: string[] = [];
      const nowS = Math.floor((await examNowMs(world)) / 1000);
      let affectedSeen = 0;
      for (const d of world.departments) {
        const token = await stack.mint({ role: 'department', sub: `dept-${d.deptId}`, deptId: d.deptId });
        const feed = await pullFeed(token, ctx.examId, d.deptId, 0);
        const seqs = feed.entries.map((e) => e.seq);
        if (JSON.stringify(seqs) !== '[1,2]' || feed.headSeq !== 2) bad.push(`${d.deptId}: feed seqs ${seqs} head ${feed.headSeq}`);
        if (new Set(feed.entries.map((e) => e.eventId)).size !== feed.entries.length) bad.push(`${d.deptId}: duplicate event id in the feed`);
        const e2: FeedEntry | undefined = feed.entries.find((e) => e.revision === 2);
        if (!e2) {
          bad.push(`${d.deptId}: no revision 2 entry`);
          continue;
        }
        for (const e of feed.entries) {
          const v = verifyNotification(d.secret, e, nowS);
          if (!v.ok) bad.push(`${d.deptId} seq ${e.seq}: ${v.why}`);
          if (stableStringify(JSON.parse(e.rawBody)) !== stableStringify(e.body)) bad.push(`${d.deptId} seq ${e.seq}: body differs from the signed bytes`);
          if (noticeDigest(e.body.posts) !== e.body.digest) bad.push(`${d.deptId} seq ${e.seq}: digest does not match the lists`);
        }
        if (e2.kind !== 'SELECTION_REVISION' || e2.reason !== REASON || e2.body.exam !== ctx.examId || e2.body.revision !== 2) bad.push(`${d.deptId}: revision 2 entry says ${e2.kind}/${e2.reason}`);
        const want = expectedNotice(world, d, exp2, exp1);
        const got: DeptNoticeBody['posts'] = e2.body.posts;
        for (const p of want) {
          const g = got.find((x) => x.postId === p.postId);
          if (!g) {
            bad.push(`${d.deptId}: post ${p.postId} missing`);
            continue;
          }
          if (JSON.stringify(g.selected.map((s) => [s.rollNo, s.rank, s.normalisedX100, s.name])) !== JSON.stringify(p.selected.map((s) => [s.rollNo, s.rank, s.normalisedX100, world.byRoll.get(s.rollNo)!.name]))) bad.push(`${d.deptId}/${p.postId}: selected list differs from the oracle`);
          if (JSON.stringify(g.added) !== JSON.stringify(p.added) || JSON.stringify(g.removed) !== JSON.stringify(p.removed)) bad.push(`${d.deptId}/${p.postId}: added/removed ${JSON.stringify([g.added, g.removed])} != oracle ${JSON.stringify([p.added, p.removed])}`);
          if (g.vacancies !== p.vacancies) bad.push(`${d.deptId}/${p.postId}: vacancies ${g.vacancies}`);
        }
        if (want.some((p) => p.added.length + p.removed.length > 0)) affectedSeen++;
        const other = others.find((o) => o.deptId !== d.deptId)!;
        const peek = await token.get(`/api/v1/exams/${ctx.examId}/departments/${other.deptId}/feed`, { ok: [404] });
        if (peek.status !== 404) bad.push(`${d.deptId} could read ${other.deptId}'s feed (${peek.status})`);
      }
      checkAll(ctx, 'each department\'s pull feed: seq 1 and 2, valid HMAC, digest recomputed, lists and added/removed equal the oracle, other departments\' feeds are invisible', bad, world.departments.length);
      ctx.eq('the departments the oracle calls affected are exactly the ones with added/removed candidates', affectedSeen, affected.length);
    });

    await ctx.step('pushed notifications: exactly once each, signatures valid for the department simulator too', async () => {
      const bad: string[] = [];
      for (const d of others) {
        const r = await wiring.received(d.deptId);
        const seqs = r.events.map((e) => e.seq);
        if (JSON.stringify(seqs) !== '[1,2]' || r.events.some((e) => e.deliveries !== 1)) bad.push(`${d.deptId}: events ${JSON.stringify(r.events.map((e) => [e.seq, e.deliveries]))}`);
        if (r.duplicates || r.signatureFailures || r.staleTimestamps || r.gaps.length || r.outOfOrder || r.malformed) bad.push(`${d.deptId}: duplicates ${r.duplicates} sigFail ${r.signatureFailures} stale ${r.staleTimestamps} gaps ${r.gaps} ooo ${r.outOfOrder}`);
      }
      checkAll(ctx, 'every up department received seq 1 and 2 exactly once, in order, with no signature failure or gap', bad, others.length);
    });

    /* ---------------------------------------------------------------- the department that is down */
    const dTok = await stack.mint({ role: 'department', sub: `dept-${downDept}`, deptId: downDept });
    const dept = world.departments.find((d) => d.deptId === downDept)!;
    const delivery = async () => (await dTok.get<{ deliveries: Array<{ seq: number; state: string; attempts: number; lastStatus: number | null; lastError: string | null; deliveredAt: string | null }> }>(`/api/v1/exams/${ctx.examId}/departments/${downDept}/deliveries`)).body.deliveries.find((x) => x.seq === 2)!;
    const down0 = await delivery();
    const rec0 = await wiring.received(downDept);
    ctx.check(`${downDept} (down) has only the initial list; revision 2 is PENDING and the platform tried and failed`, rec0.events.length === 1 && rec0.events[0]!.seq === 1 && down0.state === 'PENDING' && down0.attempts >= 1 && rec0.rejectedWhileDown >= 1, { events: rec0.events.length, delivery: down0, rejectedWhileDown: rec0.rejectedWhileDown });

    await ctx.step(`the exam clock walks a day (4 x 6 h) while ${downDept} is down: the platform keeps retrying`, async () => {
      let attempts = down0.attempts;
      for (let i = 0; i < 4; i++) {
        await stack.clock.advance(ctx.examId, DAY_STEP_S);
        const d = await until(`retry #${attempts + 1} of revision 2 for ${downDept}`, async () => ((await delivery()).attempts > attempts ? delivery() : false), { timeoutMs: 180_000, everyMs: 300 });
        attempts = d.attempts;
      }
      const d = await delivery();
      const rec = await wiring.received(downDept);
      ctx.check('after a day it is still PENDING (not lost, not dead), attempts kept coming, nothing was ever accepted by the department', d.state === 'PENDING' && d.attempts >= down0.attempts + 4 && rec.events.length === 1 && rec.rejectedWhileDown >= rec0.rejectedWhileDown + 4, { delivery: d, rejectedWhileDown: rec.rejectedWhileDown, events: rec.events.length });
      ctx.log(`${downDept}: ${d.attempts} attempts over a day, last ${d.lastError ?? d.lastStatus}`);
    });

    await ctx.step(`${downDept} catches up from its feed cursor while its server is still down`, async () => {
      const cursor = (await wiring.received(downDept)).maxSeq; // the last seq its server ever applied
      const nowS = Math.floor((await examNowMs(world)) / 1000);
      const feed = await pullFeed(dTok, ctx.examId, downDept, cursor);
      const e = feed.entries[0];
      ctx.check('the pull feed after its cursor returns exactly the missed notification, signed, still PENDING for push', feed.entries.length === 1 && e!.seq === 2 && e!.revision === 2 && verifyNotification(dept.secret, e!, nowS).ok && e!.delivery.state === 'PENDING', { cursor, entries: feed.entries.map((x) => [x.seq, x.delivery.state]) });
    });

    await ctx.step(`${downDept} comes back: the same notification is redelivered, once, in order`, async () => {
      await wiring.setDown(downDept, false);
      await stack.clock.advance(ctx.examId, 7 * 3600);
      const d = await until(`revision 2 reaches ${downDept}`, async () => ((await delivery()).state === 'DELIVERED' ? delivery() : false), { timeoutMs: 240_000, everyMs: 300 });
      const rec = await wiring.received(downDept);
      ctx.check('the department server received seq 1 and 2 exactly once each, in order, no gap, no bad signature', JSON.stringify(rec.events.map((e) => [e.seq, e.deliveries])) === '[[1,1],[2,1]]' && !rec.gaps.length && !rec.signatureFailures && !rec.duplicates && !rec.outOfOrder, rec);
      const feed = await pullFeed(dTok, ctx.examId, downDept, 0);
      ctx.check('the pushed copy and the pulled copy are the same notification (same event id)', rec.events[1]!.eventId === feed.entries[1]!.eventId && feed.entries[1]!.delivery.state === 'DELIVERED', { pushed: rec.events[1]!.eventId, pulled: feed.entries[1]!.eventId });
      ctx.log(`${downDept}: delivered after ${d.attempts} attempts`);
      const sel = await dTok.get<{ revision: number; valid: boolean; reason: string; history: Array<{ revision: number; valid: boolean }> }>(`/api/v1/exams/${ctx.examId}/departments/${downDept}/selection`);
      const old = await dTok.get<{ valid: boolean; supersededByRevision: number }>(`/api/v1/exams/${ctx.examId}/departments/${downDept}/selection`, { query: { revision: 1 } });
      ctx.check('the department\'s current list is revision 2 (with the reason); the replaced list shows as invalid', sel.body.revision === 2 && sel.body.valid && sel.body.reason === REASON && old.body.valid === false && old.body.supersededByRevision === 2, { current: sel.body.revision, old: old.body });
    });

    const manifest = await getRevision(world, 2);
    ctx.log(`revision 1 staged in ${p1.stagingMs} ms, revision 2 in ${staged2.stagingMs} ms; the correction changed ${manifest.changedCount} of ${n} candidates and notified ${affected.length} departments`);
    void lookupOnce;
    void visitorAddress;
    void round1;
    void secondsSince;
  },
};
