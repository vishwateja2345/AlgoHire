/**
 * Scenario 13: result notifications at scale. An SMS vendor limited to 100 messages a second that silently drops some, and a reliable but dearer
 * WhatsApp with late receipts: every candidate is notified through at least one channel, nobody twice on the same channel; the candidates
 * who were not reached are found and reached the other way.
 *
 * Purpose   IT cell: "our SMS vendor accepts 100 messages a second and drops about 2% without telling us. WhatsApp is more reliable but costs
 *           more, and its delivery receipts arrive late." 9 lakh results to tell within 30 minutes of publication is 500 messages a second, five
 *           times what SMS can carry: the capacity planner (decision D9) puts the first floor(100 x window x 0.9) targets on SMS and the rest on
 *           WhatsApp, both lanes running in parallel; a missing receipt after the time-out means "not reached" and escalates to the other channel
 *           (SMS -> WhatsApp -> in-app inbox), never a second send on the same channel.
 * Setup     A complete exam, revision 1 staged, and its campaign configured with the window that keeps the brief's ratio at any size
 *           (targets / 500 s: 9 lakh -> 1,800 s) and scaled-down receipt time-outs. The vendors are set to the brief's behaviour: SMS cap 100/s,
 *           silent drops (8% at tiny, 4% at small, the brief's ~2% from medium up, so that the recovery path always has something to do);
 *           WhatsApp 500/s, 0.1% drops, receipts 3-20 s late.
 * Faults    The vendors' own: the cap (429s), silent drops (202 and no receipt, ever), late receipts. The publication minute is crossed by moving
 *           the exam clock, so the campaign starts when the results service records the publication.
 * Checks    the plan's numbers equal an independent computation of the brief's arithmetic; the campaign completes: every candidate (all of them
 *           are checked through their own in-app inbox) is reached, exactly once per channel; the VENDORS' ground truth, restricted to this exam's
 *           messages, shows no message delivered twice on any channel, no candidate without a delivery (SMS, WhatsApp or the in-app inbox), the
 *           accepted rate never above the cap in any sliding second, and the set of candidates the platform escalated (no receipt) equals exactly the
 *           set of SMS the vendor silently dropped; cost equals accepted messages x price; late WhatsApp receipts did not cause false fallbacks.
 * Invariants 9 (reach, no duplicate on a channel) and every platform invariant at the end (NOTIF-1..7: unique deliveries, cap never exceeded,
 *           nothing before publication, completion emitted once).
 * Scale     tiny 400 targets (about a minute), small 1,500, medium 6,000, large 20,000, full 900,000 = the assessment (window 1,800 s, 162,000 on
 *           SMS, 738,000 on WhatsApp, 3,240 expected drops). The same code and checks run at every size. The extrapolation to 9 lakh is printed as
 *           exact arithmetic plus, when the run is big enough to measure a lane rate honestly (>= 250 SMS, >= 1,000 WhatsApp sends), what that rate implies;
 *           the measured numbers of the service are in docs/services/notifications.md.
 */
import os from 'node:os';
import { campaignOf, capacityMath, checkAll, configureCampaign, createWorld, defineDepartments, examNowMs, expectation, finaliseKey, finalNormalisation, ledgerCounts, patientStack, peakPerWindow, readInboxes, round1, stageRevision, vendorDelivered, waitCampaignComplete, waitPublished, windowFor } from '../lib/pubworld';
import type { InboxNotification, VendorMessage } from '../lib/pubworld';
import type { Scenario } from '../lib/runner';

export const scenario13: Scenario = {
  id: 13,
  slug: 'notifications-at-scale',
  title: 'Result notifications through a 100/s SMS vendor that drops silently: everyone reached, nobody twice on a channel, the unreached found and reached the other way',
  invariants: [9],
  level: 'strong',
  async run(ctx) {
    const stack = patientStack(ctx.stack);
    const n = ctx.pick({ tiny: 400, small: 1500, medium: 6000, large: 20_000, full: 900_000 });
    const dropRate = ctx.pick({ tiny: 0.08, small: 0.04, medium: 0.02, large: 0.02, full: 0.02 }, { useCandidateCount: false });
    const W = windowFor(n);
    const smsTimeoutS = 4;
    const waTimeoutS = 60;

    /* ---------------------------------------------------------------- the vendors, as the brief describes them */
    const sms = stack.sim('sms-vendor');
    const wa = stack.sim('whatsapp-vendor');
    const smsBefore = await sms.control();
    const waBefore = await wa.control();
    ctx.onCleanup(async () => {
      const restored = await Promise.allSettled([
        sms.configure({ dropRate: smsBefore.dropRate, rateLimitPerSec: smsBefore.rateLimitPerSec, seed: smsBefore.seed, dlrEnabled: smsBefore.dlrEnabled, outage: smsBefore.outage, failNextCount: smsBefore.failNextCount, timeoutAfterAcceptCount: smsBefore.timeoutAfterAcceptCount }),
        wa.configure({ dropRate: waBefore.dropRate, rateLimitPerSec: waBefore.rateLimitPerSec, seed: waBefore.seed, dlrEnabled: waBefore.dlrEnabled, dlrDelayMs: waBefore.dlrDelayMs, dlrDelayJitterMs: waBefore.dlrDelayJitterMs, outage: waBefore.outage, failNextCount: waBefore.failNextCount, timeoutAfterAcceptCount: waBefore.timeoutAfterAcceptCount }),
      ]);
      const failures = restored.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, 'could not restore notification vendor settings');
    });
    await sms.configure({ dropRate, rateLimitPerSec: 100, seed: `scn13-sms-${ctx.seed}`, dlrEnabled: true, outage: false, failNextCount: 0, timeoutAfterAcceptCount: 0 });
    await wa.configure({ dropRate: 0.001, rateLimitPerSec: 500, seed: `scn13-wa-${ctx.seed}`, dlrEnabled: true, dlrDelayMs: 3000, dlrDelayJitterMs: 17_000, outage: false, failNextCount: 0, timeoutAfterAcceptCount: 0 });

    const world = await createWorld(ctx, { n });
    await ctx.step('departments, final key, FINAL normalisation', async () => {
      await defineDepartments(world);
      await finaliseKey(world);
    });
    const run = await finalNormalisation(world);
    const exp = expectation(world);

    const staged = await ctx.step(`stage revision 1 and size its campaign: ${n} targets, window ${W} s (the brief's 500 messages/s), SMS cap 100/s, receipts after ${smsTimeoutS} s (SMS) / ${waTimeoutS} s (WhatsApp)`, async () => {
      const publishAt = new Date(Math.ceil(((await examNowMs(world)) + 3_600_000) / 1000) * 1000).toISOString();
      const st = await stageRevision(world, { normRunId: run.normRunId, publishAt });
      await configureCampaign(world, 1, { windowSeconds: W, smsRatePerSec: 100, waRatePerSec: 500, smsReceiptTimeoutSec: smsTimeoutS, waReceiptTimeoutSec: waTimeoutS });
      return { ...st, publishAt };
    });
    ctx.eq('the staged revision equals the oracle (so the campaign is about the right candidates)', staged.manifest.digest, exp.digest);
    const smsStats0 = (await sms.stats()) as Record<string, number>;
    const waStats0 = (await wa.stats()) as Record<string, number>;

    /* ---------------------------------------------------------------- publication starts the campaign */
    const t0 = Date.now();
    await ctx.step('the announced minute passes; the results service records the publication', async () => {
      await stack.clock.setTo(ctx.examId, new Date(Date.parse(staged.publishAt) + 1000).toISOString());
      await waitPublished(world, 1);
    });
    const samples: Array<{ t: number; reached: number; pending: number }> = [];
    const camp = await ctx.step('the campaign runs to completion (SMS lane and WhatsApp lane in parallel, drops found by the receipt time-out)', async () => {
      const deadline = Date.now() + Math.max(900_000, (n / 25) * 1000);
      for (;;) {
        // a busy notifications API may answer 5xx for a moment (shared database pool with the senders): that is not the verdict
        const c = await campaignOf(world, 1).catch(() => null);
        if (c) samples.push({ t: Date.now() - t0, reached: c.reached, pending: c.pending });
        if (c && c.state === 'COMPLETE') return c;
        if (Date.now() > deadline) throw new Error(`the campaign did not complete in time: ${JSON.stringify(c && { state: c.state, reached: c.reached, pending: c.pending, targets: c.targets, plan: c.plan?.smsPlanned })}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    });
    const totalS = (Date.now() - t0) / 1000;
    void waitCampaignComplete;

    /* ---------------------------------------------------------------- the plan equals the brief's arithmetic */
    const math = capacityMath(n, W);
    const plan = camp.plan;
    ctx.check(
      `the plan equals the brief's arithmetic: ${math.smsPlanned} on SMS (floor(100 x ${W} s x 0.9)), ${math.waPlanned} on WhatsApp, feasible ${math.feasible}`,
      plan.smsPlanned === math.smsPlanned && plan.waPlanned === math.waPlanned && plan.feasible === math.feasible && plan.smsSeconds === math.smsSeconds && plan.waSeconds === math.waSeconds && plan.minimumWindowSeconds === math.minimumWindowSeconds && plan.allSmsSeconds === math.allSmsSeconds,
      { plan: { sms: plan.smsPlanned, wa: plan.waPlanned, feasible: plan.feasible, smsSeconds: plan.smsSeconds, waSeconds: plan.waSeconds }, independent: math },
    );
    ctx.check('the lanes were assigned as planned (stable split: the first targets by hash go to SMS)', camp.plannedByChannel.SMS === math.smsPlanned && camp.plannedByChannel.WHATSAPP === math.waPlanned, camp.plannedByChannel);
    ctx.check('the campaign completed with every target reached and nothing pending', camp.state === 'COMPLETE' && camp.targets.total === n && camp.reached === n && camp.pending === 0, { state: camp.state, targets: camp.targets, reached: camp.reached, pending: camp.pending });
    const counts = await ledgerCounts(world);
    ctx.eq('campaign.completed was announced exactly once', counts['campaign.completed.v1'], 1);

    /* ---------------------------------------------------------------- every candidate, from their own inbox */
    const inboxes = await ctx.step(`read the in-app inbox of ${world.cands.length <= 12_000 ? 'every one of the' : 'a sample of'} candidates`, async () => {
      const cands = world.cands.length <= 12_000 ? world.cands : ctx.rng.shuffle([...world.cands]).slice(0, 12_000);
      return { cands, inbox: await readInboxes(world, cands) };
    });
    const mine = new Set<string>();
    const result = new Map<string, InboxNotification>();
    const problems: string[] = [];
    for (const c of inboxes.cands) {
      const list = (inboxes.inbox.get(c.candidateId) ?? []).filter((x) => x.kind === 'RESULT');
      if (list.length !== 1) {
        problems.push(`${c.rollNo}: ${list.length} result notifications`);
        continue;
      }
      const x = list[0]!;
      mine.add(x.id);
      result.set(x.id, x);
      const per: Record<string, number> = {};
      for (const ch of x.channels) per[ch.channel] = (per[ch.channel] ?? 0) + 1;
      if (Object.values(per).some((k) => k > 1)) problems.push(`${c.rollNo}: two deliveries on one channel ${JSON.stringify(per)}`);
      if (x.state !== 'REACHED' || !x.reachedChannel) problems.push(`${c.rollNo}: not reached (${x.state})`);
      if (!x.text.includes(c.rollNo)) problems.push(`${c.rollNo}: the text is not about this candidate`);
    }
    checkAll(ctx, 'every candidate has exactly ONE result notification, REACHED, with at most one delivery per channel (candidate\'s own inbox)', problems, inboxes.cands.length);

    /* ---------------------------------------------------------------- the vendors' ground truth */
    const [smsMsgs, waMsgs] = await ctx.step('read what the vendors really delivered (their own ground truth, this exam only)', async () => Promise.all([vendorDelivered(stack, 'sms-vendor', mine), vendorDelivered(stack, 'whatsapp-vendor', mine)]));
    const smsStats1 = (await sms.stats()) as Record<string, number>;
    const waStats1 = (await wa.stats()) as Record<string, number>;
    const delta = (a: Record<string, number>, b: Record<string, number>, k: string) => (b[k] ?? 0) - (a[k] ?? 0);

    const dupKey = (m: VendorMessage) => `${m.notificationId}:${m.channel}`;
    const dup = (list: VendorMessage[]) => {
      const seen = new Map<string, number>();
      for (const m of list) seen.set(dupKey(m), (seen.get(dupKey(m)) ?? 0) + 1);
      return [...seen].filter(([, k]) => k > 1).map(([k]) => k);
    };
    ctx.check('NOBODY twice on a channel: no (notification, channel) was delivered more than once by either vendor', dup(smsMsgs).length === 0 && dup(waMsgs).length === 0, { sms: dup(smsMsgs).slice(0, 3), wa: dup(waMsgs).slice(0, 3) });
    // the vendors' counters are global to the shared simulators: they speak for THIS exam only when nothing else used the vendors meanwhile
    const sameTextTwice = (list: VendorMessage[]) => {
      const seen = new Set<string>();
      let n = 0;
      for (const m of list) {
        const k = `${m.to}|${m.textHash}`;
        if (seen.has(k)) n++;
        else seen.add(k);
      }
      return n;
    };
    ctx.check('no recipient was sent the same text twice by one vendor (this exam\'s messages, from the vendors\' own reports)', sameTextTwice(smsMsgs) === 0 && sameTextTwice(waMsgs) === 0, { sms: sameTextTwice(smsMsgs), wa: sameTextTwice(waMsgs) });
    const foreignSms = delta(smsStats0, smsStats1, 'accepted') - (camp.actual.SMS?.accepted ?? 0);
    const foreignWa = delta(waStats0, waStats1, 'accepted') - (camp.actual.WHATSAPP?.accepted ?? 0);
    if (foreignSms <= 0 && foreignWa <= 0) {
      ctx.check('the vendors\' own duplicate counters (same recipient, same text) did not move', delta(smsStats0, smsStats1, 'duplicatesByRecipientAndKey') === 0 && delta(waStats0, waStats1, 'duplicatesByRecipientAndKey') === 0, { sms: delta(smsStats0, smsStats1, 'duplicatesByRecipientAndKey'), wa: delta(waStats0, waStats1, 'duplicatesByRecipientAndKey') });
      ctx.check('the vendors never saw a client reference twice: not one second ATTEMPT on a channel, accepted or not (duplicateRequests)', delta(smsStats0, smsStats1, 'duplicateRequests') === 0 && delta(waStats0, waStats1, 'duplicateRequests') === 0, { sms: delta(smsStats0, smsStats1, 'duplicateRequests'), wa: delta(waStats0, waStats1, 'duplicateRequests') });
    } else {
      ctx.log(
        `other traffic used the shared vendors during this run (accepted beyond this campaign: SMS ${foreignSms}, WhatsApp ${foreignWa}), so their global counters are reported, not asserted: duplicates by recipient and text SMS +${delta(smsStats0, smsStats1, 'duplicatesByRecipientAndKey')}, WhatsApp +${delta(waStats0, waStats1, 'duplicatesByRecipientAndKey')}; second attempts on a client reference SMS +${delta(smsStats0, smsStats1, 'duplicateRequests')}, WhatsApp +${delta(waStats0, waStats1, 'duplicateRequests')}. This exam's own ground truth above (nobody twice on a channel, no text twice) is asserted.`,
      );
    }
    const smsDelivered = new Set(smsMsgs.map((m) => m.notificationId));
    const waDelivered = new Set(waMsgs.map((m) => m.notificationId));
    const noDelivery: string[] = [];
    for (const [id, x] of result) {
      const inApp = x.channels.some((c) => c.channel === 'INAPP');
      if (!smsDelivered.has(id) && !waDelivered.has(id) && !inApp) noDelivery.push(id);
    }
    checkAll(ctx, 'EVERYONE reached: each notification was delivered by a vendor (SMS or WhatsApp) or sits in the in-app inbox', noDelivery, result.size);
    const notifications = [...result.values()];
    const falseReach = notifications.filter((x) => (x.reachedChannel === 'SMS' && !smsDelivered.has(x.id)) || (x.reachedChannel === 'WHATSAPP' && !waDelivered.has(x.id))).length;
    ctx.eq('the platform never claims a delivery the vendor did not make (receipts match ground truth)', falseReach, 0);

    /* ---------------------------------------------------------------- the 2% are found and reached the other way */
    const smsAccepted = [...result.values()].filter((x) => x.channels.some((c) => c.channel === 'SMS' && c.sentAt)).map((x) => x.id);
    const dropped = new Set(smsAccepted.filter((id) => !smsDelivered.has(id)));
    const escalated = new Set([...result.values()].filter((x) => x.channels.some((c) => c.channel === 'SMS') && x.channels.some((c) => c.channel === 'WHATSAPP')).map((x) => x.id));
    const noReceipt = new Set([...result.values()].filter((x) => x.channels.some((c) => c.channel === 'SMS' && c.state === 'NO_RECEIPT')).map((x) => x.id));
    ctx.log(`SMS: ${smsAccepted.length} accepted, ${smsMsgs.length} really delivered, ${dropped.size} silently dropped (${round1((100 * dropped.size) / Math.max(1, smsAccepted.length))}%)`);
    ctx.check('the recovery path was exercised (the vendor dropped something)', dropped.size >= 1, { dropped: dropped.size });
    const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
    ctx.check('the candidates the platform found (no receipt) are EXACTLY the SMS the vendor silently dropped, and exactly those moved to WhatsApp', sameSet(dropped, noReceipt) && sameSet(dropped, escalated), { dropped: dropped.size, noReceipt: noReceipt.size, escalated: escalated.size });
    const droppedReached = [...dropped].every((id) => {
      const x = result.get(id);
      return x?.state === 'REACHED' && (x.reachedChannel === 'WHATSAPP' || x.reachedChannel === 'INAPP');
    });
    ctx.check('every dropped SMS was reached through the other channel', droppedReached, {});
    const sampledFallbacks = notifications.filter((x) => x.channels.length >= 2).length;
    if (inboxes.cands.length === n) {
      ctx.eq('the campaign counts the same fallbacks (notifications that needed a second or third channel)', camp.fallbacks, sampledFallbacks);
    } else {
      ctx.check('the campaign-wide fallback count covers all fallbacks in the sample', camp.fallbacks >= sampledFallbacks && camp.fallbacks <= n, { campaign: camp.fallbacks, sample: sampledFallbacks });
    }
    const waAccepted = [...result.values()].filter((x) => x.channels.some((c) => c.channel === 'WHATSAPP' && c.sentAt)).map((x) => x.id);
    const waDropped = waAccepted.filter((id) => !waDelivered.has(id));
    // Every in-app fallback must be explained: WhatsApp really lost the message, or its receipt came AFTER the time-out the campaign was given. The vendor's receipts
    // take 3-20 s, so on an idle machine the second case never happens; on a loaded one a receipt can be stalled in the platform for longer than the time-out's margin
    // and escalating then is exactly what the contract says. What must NEVER happen: a fallback although the receipt was already in before the time-out.
    const inappList = [...result.values()].filter((x) => x.channels.some((c) => c.channel === 'INAPP'));
    const lagOf = (x: InboxNotification): number => {
      const w = x.channels.find((c) => c.channel === 'WHATSAPP');
      return w?.sentAt && w.receiptAt ? (Date.parse(w.receiptAt) - Date.parse(w.sentAt)) / 1000 : Infinity;
    };
    const falseFallbacks = inappList.filter((x) => waDelivered.has(x.id) && lagOf(x) <= waTimeoutS);
    const stalled = inappList.filter((x) => waDelivered.has(x.id) && lagOf(x) > waTimeoutS);
    const lags = [...result.values()].map(lagOf).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    ctx.log(`WhatsApp receipts: ${lags.length} seen, lag ${round1(lags[0] ?? 0)}-${round1(lags[lags.length - 1] ?? 0)} s (vendor delay 3-20 s, time-out ${waTimeoutS} s); in-app fallbacks ${inappList.length}: ${waDropped.length} lost by WhatsApp, ${stalled.length} receipts that came after the time-out (platform/machine stall), ${falseFallbacks.length} FALSE`);
    ctx.check('WhatsApp\'s late receipts caused no false fallback: no in-app fallback happened for a message whose receipt arrived before the time-out, and every other fallback is a message WhatsApp really lost', falseFallbacks.length === 0 && inappList.length === waDropped.length + stalled.length, { inapp: inappList.length, waDropped: waDropped.length, stalled: stalled.length, false: falseFallbacks.length });
    ctx.check(
      'candidates planned for WhatsApp were never sent an SMS, and only the dropped SMS were sent twice (once per channel)',
      [...result.values()].every((x) => (escalated.has(x.id) ? x.channels.length >= 2 : x.channels.filter((c) => c.channel !== 'INAPP').length === 1)),
      {},
    );

    /* ---------------------------------------------------------------- caps, rates, cost */
    const smsPeak = peakPerWindow(smsMsgs.map((m) => m.at));
    const waPeak = peakPerWindow(waMsgs.map((m) => m.at));
    const rejections = camp.vendorRejections;
    ctx.log(`vendor-side peak per second: SMS ${smsPeak} (cap 100), WhatsApp ${waPeak} (cap 500); 429s seen by this campaign: SMS ${rejections.SMS}, WhatsApp ${rejections.WHATSAPP}; vendor perSecondMax ${smsStats1.perSecondMax}/${waStats1.perSecondMax}`);
    ctx.check('the SMS vendor\'s cap was never exceeded: at most 100 in ANY sliding second (vendor-side timestamps of this exam\'s delivered messages; the vendor\'s own per-second maximum, dropped ones included)', smsPeak <= 100 && smsStats1.perSecondMax <= 100, { smsPeak, perSecondMax: smsStats1.perSecondMax });
    ctx.check('the WhatsApp vendor\'s cap was never exceeded either', waPeak <= 500, { waPeak });
    const acceptedSms = camp.actual.SMS?.accepted ?? 0;
    const acceptedWa = camp.actual.WHATSAPP?.accepted ?? 0;
    ctx.check('back-pressure worked: the platform did not hammer the vendor (429s are under 2% of the SMS it sent)', rejections.SMS <= Math.max(2, 0.02 * acceptedSms), rejections);
    ctx.check('cost equals accepted messages x price (SMS 18 paise, WhatsApp 55 paise)', camp.cost.actualPaise === acceptedSms * 18 + acceptedWa * 55, { acceptedSms, acceptedWa, actual: camp.cost.actualPaise });
    ctx.log(`cost Rs ${(camp.cost.actualPaise / 100).toFixed(2)} actual vs Rs ${((camp.cost.estimatedPaise ?? 0) / 100).toFixed(2)} planned; alternatives: all-SMS Rs ${((plan.cost.allSmsPaise ?? 0) / 100).toFixed(2)} (takes ${math.allSmsSeconds} s), all-WhatsApp Rs ${((plan.cost.allWaPaise ?? 0) / 100).toFixed(2)}`);

    // lane rates observed from the vendors' acceptance times
    const span = (ms: number[]) => {
      if (ms.length < 2) return 0;
      let first = Infinity;
      let last = -Infinity;
      for (const at of ms) {
        first = Math.min(first, at);
        last = Math.max(last, at);
      }
      return (last - first) / 1000;
    };
    const smsFirstSends = smsMsgs.map((m) => m.at);
    const smsRate = smsAccepted.length / Math.max(1, span(smsFirstSends));
    const waFirst = waMsgs.filter((m) => !escalated.has(m.notificationId)).map((m) => m.at);
    const waRate = waFirst.length / Math.max(1, span(waFirst));
    const smsLaneS = span(smsFirstSends);
    const waLaneS = span(waFirst);
    ctx.log(`lanes: SMS ${smsAccepted.length} accepted over ${round1(smsLaneS)} s = ${round1(smsRate)}/s (plan ${math.smsSeconds} s at 100/s); WhatsApp ${waFirst.length} first sends over ${round1(waLaneS)} s = ${round1(waRate)}/s (plan ${math.waSeconds} s at 500/s); whole campaign ${round1(totalS)} s including receipts and fallbacks (window ${W} s)`);
    // the brief requires the cap never to be exceeded; how close the lane gets to it depends on the machine (docs/services/notifications.md section 7: 94/s idle, 58-82/s loaded), so the lower side is reported, not asserted
    if (smsMsgs.length >= 250) {
      ctx.check('the SMS lane never ran above the vendor\'s cap (the lane\'s overall rate, vendor-side acceptance times)', smsRate <= 100.5, { smsRate });
      if (smsRate < 80) ctx.log(`the SMS lane ran at ${round1(smsRate)}/s, below the vendor's 100/s cap: one notify-worker's send path (token bucket and vendor round trips, shared Redis and Postgres) was slower than the vendor on this machine (load average ${os.loadavg().map(round1).join(' / ')})`);
    }

    // extrapolation to the assessment: 9 lakh within 30 minutes
    const full = capacityMath(900_000, 1800);
    ctx.check('at the assessment\'s scale the plan holds: 162,000 on SMS (1,620 s at 100/s), 738,000 on WhatsApp (1,476 s at 500/s), feasible, and the ~3,240 expected SMS drops fit in WhatsApp\'s spare capacity', full.smsPlanned === 162_000 && full.waPlanned === 738_000 && full.smsSeconds === 1620 && full.waSeconds === 1476 && full.feasible && Math.round(0.02 * full.smsPlanned) <= 500 * 1800 - full.waPlanned, full);

    // extrapolation to the assessment, said honestly: the arithmetic is exact, the measured lane rates are only used when the sample is large enough to mean something
    const bucketRate = 95; // the platform's share of the vendor's 100/s (burst 5 on top; docs/services/notifications.md section 8)
    const lateDrops = Math.round(0.02 * bucketRate * 120); // SMS drops sent in the last 120 s of the lane are noticed after the window with the default 120 s receipt time-out
    ctx.log(`9 lakh in 30 minutes, arithmetic: SMS 162,000 = ${Math.round(162_000 / 100)} s at the vendor's 100/s (${Math.round(162_000 / bucketRate)} s at the limiter's ${bucketRate}/s); WhatsApp 738,000 = ${Math.round(738_000 / 500)} s at 500/s; ~3,240 SMS drops (2%) re-sent on WhatsApp; with the default 120 s receipt time-out the ~${lateDrops} drops of the last 120 s are noticed ~${Math.round(162_000 / bucketRate) + 120 - 1800} s after the window (a 60 s time-out stays inside it)`);
    if (smsAccepted.length >= 250) ctx.log(`SMS lane measured here: ${smsAccepted.length} messages at ${round1(Math.min(smsRate, 100))}/s -> 162,000 would take ${Math.round(162_000 / Math.min(smsRate, 100))} s (window 1,800 s)`);
    else ctx.log(`SMS lane rate not extrapolated from this run: ${smsAccepted.length} messages are too few to measure a rate (at least 250 are needed: use --scale small or medium)`);
    if (waFirst.length >= 1000) {
      const waEta = Math.round(738_000 / waRate);
      ctx.log(`WhatsApp lane measured here: ${waFirst.length} first sends at ${round1(waRate)}/s through this platform's notify-worker -> 738,000 would take ${waEta} s on one worker process${waEta > 1800 ? `, so ${Math.ceil(waEta / 1800)} notify-worker replicas sharing the Redis token bucket are needed` : ''} (limit 1,800 s)`);
    } else ctx.log(`WhatsApp lane rate not extrapolated from this run: ${waFirst.length} first sends are too few (at least 1,000 are needed: use --scale medium); measured elsewhere: docs/services/notifications.md section 7`);
    void samples;
  },
};
