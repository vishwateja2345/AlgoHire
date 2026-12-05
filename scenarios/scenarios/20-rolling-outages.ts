/**
 * #20  ROLLING OUTAGES AND BACK-PRESSURE  (extra scenario: "stop, kill or restart any single component while the rest cope")
 *
 * !! This scenario BRIEFLY DISTURBS THE SHARED STACK. Every component of the platform is taken away for a few seconds, one after
 * !! the other (a real stop through the dev-stack supervisor / docker compose, or the kernel's chaos pause when neither is there),
 * !! and a few switches of the simulators are flipped. Every outage is announced here, kept to seconds, undone in a `finally`, undone
 * !! again by the runner's cleanup, and verified (healthy again) before the next one starts. Do not run it against a stack whose
 * !! users must not notice a restart. Infrastructure (Postgres, Redis, RabbitMQ, object store) is NOT touched, unless you opt in
 * !! with HARDENING_INFRA=rabbitmq,redis (a restart of the container, see "infrastructure" below).
 *
 * Purpose
 *   The platform's promise is that a component that is gone makes ITS work wait and nothing else: lookups and read models keep
 *   answering while the services behind them are stopped, callbacks and uploads are retried and settle after the restart, work
 *   waits safely in the queue (it does not flood the service that is slow, and it does not block whoever publishes it), the
 *   gateway answers a clean 502/503 envelope with a trace id for the stopped component and keeps serving all the others, and when
 *   the component is back the queues drain, nothing was lost and nothing was done twice.
 *
 * The flow (one exam, built stage by stage; every stage has the outage that matters to it)
 *   round 1  payments STOPPED       P and Q clicked "pay" and then pay at the bank while payments is down: the bank's callbacks bounce off
 *                                   the stopped service (its own counters prove it), R clicks "pay" during the outage and gets the clean
 *                                   envelope; after the restart the callbacks / status queries settle all three: one CHARGE each (ledger),
 *                                   one capture each (the bank's ground truth), one payment.captured each (history), R's retry with the
 *                                   same Idempotency-Key is the same intent.
 *   round 2  allocation STOPPED     a run is refused cleanly; then admitcards and lookup are stopped while the run publishes seat.assigned:
 *                                   the run completes (the publisher is not blocked), the events WAIT in the stopped consumers' queues
 *                                   (depth > 0, no consumer), and after the restart they drain and every read model holds every seat.
 *   round 3  admitcards STOPPED     all cards issued; P replaces her photo while admitcards is down (the publisher answers at once, the
 *                                   event waits); meanwhile the read models keep answering (old card still VALID, QR verifies, status);
 *                                   after the restart P holds version 2, the old QR is SUPERSEDED, nobody else's card moved.
 *   round 4  scanning STOPPED       a hub is uploading answer sheets in small chunks when scanning stops: the hub retries with back-off and
 *                                   finishes after the restart; every sheet is stored exactly once.
 *   round 5  scoring PAUSED         (a stopped consumer) while the second hub floods in: uploads and OMR run at full speed, the sheet
 *                                   events wait in q.scoring.sheets (depth > 0, no consumer), the broker raises no alarm and the memory
 *                                   of the publisher stays bounded; after the resume the queue drains and every sheet is scored.
 *   round 6  keys STOPPED           the key is finalised while keys is down (clean refusal), then again after the restart; scoring catches up.
 *   round 7  notifications PAUSED   the result goes live (final normalisation, staged revision, the announced minute) while the
 *            + SMS vendor DOWN      notification consumer is paused and the SMS vendor answers 503: publication and lookups are not held
 *                                   up by it; afterwards the paused consumer drains, the refused sends wait in their retry tier, the vendor
 *                                   returns slow (300 ms) and capped at 3 messages a second (429 + Retry-After: back-pressure from a
 *                                   downstream that is up but slow: reads and publication are not held up, the sends wait and are retried),
 *                                   and when the cap is lifted every candidate is reached and nobody gets the same message twice on a
 *                                   channel (the vendors' own reports).
 *   round 8  EVERY upstream STOPPED the whole platform except lookup and the gateway is away at the same moment: every public result lookup
 *                                   equals the independent oracle, card status, QR checks, the candidate's own views and the helpdesk
 *                                   timeline all keep answering; the control room (gateway) lists exactly those as down.
 *   round 9  rolling restart        identity, applications, departments, ledger, results and lookup, one at a time, each with the probes.
 *   round 10 gateway RESTARTED      the front door itself: connections are refused for a moment, every component behind it keeps its own
 *                                   health (direct) and nothing was lost.
 *   Every outage round runs the probes: one cheap read of EVERY component through the gateway, a few times a second, while the outage
 *   lasts. The stopped component must answer a clean 502/503 envelope (error code, message, trace id in header and body, Retry-After,
 *   nothing internal), every other component must answer 2xx all the time (no 5xx storm, no refused connection), the control room
 *   (GET /api/v1/ops/services) must list exactly the stopped components as down, and the client's own trace id must survive. On a stack
 *   shared with other runners a component that was NOT taken away may be disturbed by somebody else at that very moment: when that
 *   happens the same outage is observed once more without the round's own actions (an outage that spreads does so every time, foreign
 *   interference does not), and the log says so.
 *
 * Checked at the end
 *   no dead letters for this exam; every queue drained to zero (the broker's own numbers); the history shows exactly one payment.captured
 *   per paying candidate, one result.published, one campaign.completed; the oracle's marks, merit order and selection equal what the
 *   platform serves for EVERY candidate; plus every platform invariant (the runner).
 *
 * Invariants covered   1 (one charge per fee through callback storms and outages), 4 (no sheet lost or scored twice), 6 (nothing
 *   visible early, results complete before publication), 8 (replaced card invalid in its QR even when the replacement is delayed by an
 *   outage), 9 (everyone notified, once per channel, through a vendor outage), 10 (nothing leaks in the refusals); architecture rules:
 *   back-pressure, state and events never disagree, read models stay up when the services behind them are not.
 *
 * Scale mapping   ctx.pick: seeded applicants tiny 24 / small 120 / medium 480 (+3 organic candidates); outage floor tiny 5 s / small 8 s / medium 12 s.
 *   Documented full configuration (not run here): 900,000 applicants (applications/seed in 100,000 batches), 450 centres, 30 hubs, 3 lakh sheets,
 *   9 lakh notifications: the same rounds, with the outage lasting as long as the stage it interrupts (the stage is what is long, not the outage);
 *   sample sizes above 600 candidates switch the per-candidate oracle checks to a spread sample (the platform's own invariants stay exhaustive).
 *   Environment: HARDENING_PATIENCE (default 3) multiplies every wait for background work; SCENARIO_PROCESS_CONTROL=compose|none.
 *   Infrastructure (opt in, HARDENING_INFRA=rabbitmq,redis): the broker / Redis container is restarted for a few seconds while work is in
 *   flight; services must reconnect on their own, outboxes must publish what waited, and nothing may be lost or doubled.
 */
import { sleep, uuid } from '@ph/kernel';
import { buildSheetBatch } from '../../simulators/scan-hub/generate';
import type { SheetSpec } from '../../simulators/scan-hub/generate';
import { until } from '../lib/http';
import {
  ComponentCtl,
  QueueWatch,
  T,
  awaitHubJob,
  bankCallbacks,
  bankTruth,
  brokerHealth,
  dlqOfExam,
  expectedResults,
  finaliseAndStage,
  genCentres,
  genDepartments,
  genKey,
  hubJob,
  iso,
  ledgerHistory,
  ledgerMoney,
  listAssignments,
  mapLimit,
  outageEnvelopeProblems,
  patient,
  pngOf,
  probeRoutes,
  queueSnap,
  rawReq,
  registerPerson,
  releaseCards,
  resultDocProblems,
  rssOf,
  runAllocation,
  seedApplicants,
  staffClients,
  startHubJob,
  submitPerson,
  vendorTruth,
  waitComplete,
  settled,
  waitQuiet,
  createExam,
} from '../lib/hardening';
import type { OracleCand, Person, ProbeRoute } from '../lib/hardening';
import { sha256 } from '@ph/kernel';
import type { Scenario, ScenarioCtx } from '../lib/runner';

const FEE = 50_000;
const DISTRICTS = ['D01', 'D02', 'D03'];

const spread = <T2>(xs: readonly T2[], k: number): T2[] => (xs.length <= k ? [...xs] : Array.from({ length: k }, (_, i) => xs[Math.floor((i * xs.length) / k)]!));

async function run(ctx: ScenarioCtx): Promise<void> {
  const { stack, examId } = ctx;
  const base = stack.base;
  const E = `/api/v1/exams/${examId}`;
  const seeded = ctx.pick({ tiny: 24, small: 120, medium: 480 });
  const holdMs = ctx.pick({ tiny: 5, small: 8, medium: 12 }) * 1000;
  const chunk = ctx.pick({ tiny: 100, small: 256, medium: 1024 });
  const tag = `s20-${ctx.seed}`;
  const salt = `${ctx.seed.replace(/[^a-z0-9]/gi, '').slice(0, 4)}${examId.slice(-4)}`.toLowerCase();
  const n = seeded + 3;
  const sampleK = 600;

  const staff = await staffClients(stack);
  const ctl = new ComponentCtl(stack);
  ctx.onCleanup(() => ctl.giveAll());
  const sms = stack.sim('sms-vendor');
  const smsBefore = await sms.control();
  ctx.onCleanup(async () => void (await sms.configure({ outage: Boolean(smsBefore.outage), latencyMs: smsBefore.latencyMs ?? 0, rateLimitPerSec: smsBefore.rateLimitPerSec ?? 100 })));
  ctx.log(`components are taken away by: ${await ctl.mechanism()}${(await ctl.mechanism()) === 'chaos' ? ' (no supervisor found: the kernel chaos pause stands in for a stop)' : ''}`);

  /* ============================================================================================ setup: the exam, before any outage */
  const people: Person[] = [];
  let routes: ProbeRoute[] = [];
  let key: Record<number, string[]> = {};
  let posts: Array<{ postId: string; vacancies: number }> = [];
  const rssStart: Record<string, number | null> = {};
  await ctx.step(`the exam: departments, answer key, centres, ${seeded} seeded applicants, 3 organic candidates who have not paid`, async () => {
    await createExam(stack, examId);
    await genDepartments(stack, examId, 3, Math.max(12, Math.round(n * 0.4)));
    await genKey(stack, examId, `${tag}-key`);
    await genCentres(stack, examId, { centres: Math.max(3, Math.min(30, Math.round(n / 8))), districts: 3, target: n, seed: `${tag}-centres` });
    await seedApplicants(stack, examId, { count: seeded, startIndex: 0, seed: `${tag}-people`, districts: DISTRICTS });
    for (const label of ['P', 'Q', 'R']) {
      const p = await registerPerson(stack, examId, { label, districtPrefs: DISTRICTS, postPrefs: ['dept-01-P1', 'dept-02-P1'] }, salt);
      await submitPerson(p, examId);
      people.push(p);
    }
    const deps = (await patient(() => staff.results_officer.get(`${E}/departments`))).body.departments as Array<{ posts: Array<{ postId: string; vacancies: number }> }>;
    posts = deps.flatMap((d) => d.posts.map((p) => ({ postId: p.postId, vacancies: p.vacancies })));
    const k = (await patient(() => staff.key_expert.get(`${E}/keys/versions/1`))).body.shifts as Record<string, string[]>;
    key = Object.fromEntries(Object.entries(k).map(([s, v]) => [Number(s), v]));
    routes = probeRoutes(examId, staff);
    for (const c of ['scanning', 'scoring', 'allocation', 'notifications']) rssStart[c] = await rssOf(c, base);
  });
  const [P, Q, R] = people as [Person, Person, Person];
  const dlq0 = await dlqOfExam(stack, examId);
  ctx.check('baseline: no dead letters for this exam, every component healthy', dlq0.length === 0, dlq0);

  /* ============================================================================================ round 1: payments */
  const intents: Record<string, string> = {};
  await ctx.step('round 1: payments stopped; the bank\'s callbacks bounce and queue; they settle after the restart', async () => {
    const keys = { P: uuid(), Q: uuid(), R: uuid() };
    const click = (p: Person, k: string) => patient(() => p.http.post(`${E}/payments/fee`, {}, { headers: { 'idempotency-key': k }, ok: [202] }));
    const orderOf = async (p: Person, first: { body: any }): Promise<string> => (first.body.intent.orderId as string | null) ?? (await until(`${p.label}'s bank order exists`, async () => ((await p.http.get(`${E}/payments/me`)).body.intents as Array<{ orderId: string | null }>).find((i) => i.orderId)?.orderId, { timeoutMs: T(60_000), everyMs: 400 }));
    const cp = await click(P, keys.P);
    const cq = await click(Q, keys.Q);
    intents.P = cp.body.intent.id;
    intents.Q = cq.body.intent.id;
    const orders = { P: await orderOf(P, cp), Q: await orderOf(Q, cq) };
    const cb0 = await bankCallbacks(stack);
    await outageRoundOf(ctx, ctl, { label: 'payments stopped', down: ['payments'], holdMs, routes }, async () => {
      const rClick = await rawReq(base, 'POST', `${E}/payments/fee`, { token: R.token, headers: { 'idempotency-key': keys.R }, body: {}, noThrottle: true, timeoutMs: 30_000 });
      ctx.check('R clicking "pay" while payments is down gets the clean envelope (502/503, trace id, retry hint): nothing was created', outageEnvelopeProblems(rClick).length === 0, outageEnvelopeProblems(rClick));
      for (const o of [orders.P, orders.Q]) await patient(() => stack.anon.post(`/api/v1/demo/pay/${o}`, { outcome: 'success' }));
      const cb1 = await until('the bank sees its callbacks refused by the stopped service', async () => {
        const c = await bankCallbacks(stack);
        return c.failed >= cb0.failed + 2 ? c : null;
      }, { timeoutMs: T(60_000), everyMs: 500 });
      ctx.log(`bank callbacks during the outage: sent ${cb1.sent - cb0.sent}, failed ${cb1.failed - cb0.failed}, still queued at the bank ${cb1.pending}`);
      const mid = (await P.http.get(`${E}/applications/me`)).body.status;
      ctx.check('while payments is down the paid application is not complete yet (nothing was told to applications), and P\'s own application is still readable', mid !== 'COMPLETE', mid);
    });
    await Promise.all([P, Q].map((p) => waitComplete(p, examId, T(150_000))));
    const retried = await click(R, keys.R);
    const replay = await click(R, keys.R);
    intents.R = retried.body.intent.id;
    ctx.check('R\'s retry with the same Idempotency-Key makes one intent, and a replay returns that same intent', retried.body.intent.id === replay.body.intent.id, [retried.body.intent.id, replay.body.intent.id]);
    await patient(() => stack.anon.post(`/api/v1/demo/pay/${retried.body.intent.orderId ?? 'x'}`, { outcome: 'success' }));
    await waitComplete(R, examId, T(150_000));
    const captured = await until('the history holds the three payment.captured events', async () => {
      const ev = await ledgerHistory(stack, examId, ['payment.captured']);
      return ev.length >= 3 ? ev : null;
    }, { timeoutMs: T(60_000), everyMs: 1000 });
    for (const p of people) {
      const [money, bank] = [await ledgerMoney(staff.finance, examId, p.id), await bankTruth(stack, intents[p.label]!)];
      ctx.check(`${p.label}: exactly one CHARGE of the fee, no refund (ledger), exactly one capture at the bank (its ground truth), and the two agree`, money.charges === 1 && money.chargedPaise === FEE && money.refunds === 0 && bank.captures === 1 && bank.capturedPaise === FEE && bank.refundedPaise === 0 && money.netPaise === bank.capturedPaise - bank.refundedPaise, { money, bank });
      ctx.check(`${p.label}: exactly one payment.captured event in the history`, captured.filter((e) => e.payload?.candidateId === p.id).length === 1, captured.filter((e) => e.payload?.candidateId === p.id).length);
    }
  });

  /* ============================================================================================ round 2: allocation */
  let assignments: Awaited<ReturnType<typeof listAssignments>> = [];
  await ctx.step('round 2: allocation stopped (a run is refused cleanly); then admitcards + lookup stopped while the run publishes (back-pressure)', async () => {
    await until('the allocation service holds every applicant', async () => ((await staff.controller.get(`${E}/allocation/summary`, { query: { centres: 'false' } })).body.applicants?.active ?? 0) >= n, { timeoutMs: T(240_000), everyMs: 800 });
    await outageRoundOf(ctx, ctl, { label: 'allocation stopped', down: ['allocation'], holdMs, routes }, async () => {
      const r = await rawReq(base, 'POST', `${E}/allocation/runs`, { token: staff.controller.token, body: { kind: 'FULL', seed: `${tag}-a` }, noThrottle: true, timeoutMs: 30_000 });
      ctx.check('asking for an allocation run while allocation is down gets the clean envelope', outageEnvelopeProblems(r).length === 0, outageEnvelopeProblems(r));
    });

    const watch = new QueueWatch(stack, ['q.admitcards.inputs', 'q.lookup.timeline']);
    const rss0 = await rssOf('allocation', base);
    watch.start();
    let runMs = 0;
    const t0 = Date.now();
    await outageRoundOf(ctx, ctl, { label: 'admitcards + lookup stopped while allocation publishes', down: ['admitcards', 'lookup'], holdMs: holdMs + 6000, routes }, async () => {
      const run = await runAllocation(staff.controller, examId, `${tag}-a`);
      runMs = Date.now() - t0;
      ctx.check(`the allocation run COMPLETED (${Math.round(runMs / 1000)} s) while two of its consumers were stopped: its publisher was not blocked`, run.state === 'COMPLETED', run.state);
      const waiting = await until('the seat events wait in the queues of the stopped consumers', async () => {
        const s = await queueSnap(stack);
        const q = ['q.admitcards.inputs', 'q.lookup.timeline'].map((name) => ({ name, ...s.byQueue[name]! }));
        return q.every((x) => x.ready + x.unacked >= 1 && x.consumers === 0) ? q : null;
      }, { timeoutMs: T(60_000), everyMs: 1500 });
      ctx.log(`waiting in the queues: ${waiting.map((x) => `${x.name} ${x.ready + x.unacked} message(s), ${x.consumers} consumers`).join(' · ')}`);
    });
    await watch.stop();
    ctx.check('the queues of the stopped consumers grew while they were away (depth > 0, no consumer), nothing was refused or dropped', Object.values(watch.max).every((m) => m.ready + m.unacked >= 1), watch.max);
    await waitQuiet(stack, { only: (q) => q === 'q.admitcards.inputs' || q === 'q.lookup.timeline', timeoutMs: T(180_000) });
    ctx.check('after the restart both queues drained to zero', true);
    const rss1 = await rssOf('allocation', base);
    ctx.check(`memory of the publisher stayed bounded (${rss0 ?? '?'} MB -> ${rss1 ?? '?'} MB)`, rss0 === null || rss1 === null || rss1 - rss0 < 250, { rss0, rss1 });

    assignments = await listAssignments(staff.controller, examId);
    ctx.eq('every applicant holds a seat', assignments.length, n);
    const perSlot = new Map<string, number>();
    for (const a of assignments) perSlot.set(`${a.centreId}#${a.shift}`, (perSlot.get(`${a.centreId}#${a.shift}`) ?? 0) + 1);
    const centres = (await staff.controller.get(`${E}/allocation/centres`, { query: { limit: 5000 } })).body.items as Array<{ centreId: string; seatsPerShift: number }>;
    const cap = new Map(centres.map((c) => [c.centreId, c.seatsPerShift]));
    ctx.check('no centre and shift holds more candidates than it has seats; nobody holds two seats', [...perSlot].every(([k, v]) => v <= (cap.get(k.split('#')[0]!) ?? 0)) && new Set(assignments.map((a) => a.candidateId)).size === n, [...perSlot].filter(([k, v]) => v > (cap.get(k.split('#')[0]!) ?? 0)));
    // the consumers that were away caught up: the admit card service holds every seat, the read model's timeline shows it
    const sample = spread(assignments, 60);
    const bad = (await mapLimit(sample, 6, async (a) => {
      const [c, t] = await Promise.all([staff.controller.get(`${E}/cards/candidates/${a.candidateId}`, { ok: [404] }), staff.helpdesk.get(`${E}/timeline/${a.rollNo}`, { ok: [404] })]);
      const entry = (t.body.entries as Array<{ kind: string; detail?: { centreId?: string; seatNo?: number } }> | undefined)?.find((e) => e.kind === 'SEAT_ASSIGNED');
      return c.body.seat?.centreId === a.centreId && c.body.seat?.seatNo === a.seatNo && entry?.detail?.centreId === a.centreId && entry?.detail?.seatNo === a.seatNo ? null : a.rollNo;
    })).filter(Boolean);
    ctx.check(`the stopped consumers caught up from their queues: for ${sample.length} sampled candidates both the admit card service and the lookup timeline hold exactly the seat the allocation gave`, bad.length === 0, bad.slice(0, 5));
  });

  /* ============================================================================================ round 3: admit cards */
  const tokens = new Map<string, string>();
  await ctx.step('round 3: admit cards issued; P replaces her photo while admitcards is stopped; the old QR stays valid until the replacement lands', async () => {
    await releaseCards(staff.controller, examId, n, T(240_000));
    const cardOf = async (id: string) => (await staff.helpdesk.get(`${E}/cards/candidates/${id}`)).body as { liveVersion: number | null; versions: Array<{ version: number; status: string; token: string }> };
    const v1 = (await cardOf(P.id)).versions.find((v) => v.version === 1)!;
    const qBefore = (await cardOf(Q.id)).versions[0]!;
    const watch = new QueueWatch(stack, ['q.admitcards.inputs']);
    watch.start();
    const newPhoto = pngOf(10, 200, 120, 28, 36);
    await outageRoundOf(ctx, ctl, { label: 'admitcards stopped', down: ['admitcards'], holdMs: holdMs + 6000, routes }, async () => {
      const up = await rawReq(base, 'PUT', `${E}/applications/me/photo`, { token: P.token, raw: newPhoto, headers: { 'content-type': 'image/png' }, noThrottle: true, timeoutMs: 30_000 });
      ctx.check('P replaces her photo while admitcards is down: the applications service answers 200 at once (its publisher is not held up)', up.status === 200 && up.json?.photo?.sha256 === sha256(newPhoto), [up.status, up.text.slice(0, 120)]);
      await until('the photo event waits in q.admitcards.inputs', async () => {
        const q = (await queueSnap(stack)).byQueue['q.admitcards.inputs'];
        return q && q.ready + q.unacked >= 1 && q.consumers === 0 ? q : null;
      }, { timeoutMs: T(60_000), everyMs: 1500 });
      const [status, verify, download] = await Promise.all([
        rawReq(base, 'GET', `${E}/cards/me/status`, { token: P.token, noThrottle: true }),
        rawReq(base, 'GET', `/api/v1/verify/${encodeURIComponent(v1.token)}`, { noThrottle: true }),
        rawReq(base, 'GET', `${E}/cards/me/download`, { token: P.token, noThrottle: true }),
      ]);
      ctx.check('the read models keep answering while admitcards is down: status READY (version 1), the QR verifies VALID (the replacement has not landed yet, so the old card is still the card)', status.status === 200 && status.json?.state === 'READY' && status.json?.version === 1 && verify.json?.valid === true && verify.json?.status === 'VALID', [status.status, status.json?.state, verify.json]);
      ctx.check('downloading the PDF (served by admitcards) is refused with the clean envelope', outageEnvelopeProblems(download).length === 0, outageEnvelopeProblems(download));
    });
    await watch.stop();
    await until('P holds card version 2 and the old QR is invalid everywhere', async () => {
      const s = await rawReq(base, 'GET', `${E}/cards/me/status`, { token: P.token, noThrottle: true });
      return s.json?.state === 'READY' && s.json?.version >= 2 ? s.json : null;
    }, { timeoutMs: T(120_000), everyMs: 800 });
    const [hist, oldV, qAfter] = [await cardOf(P.id), await stack.anon.get(`/api/v1/verify/${encodeURIComponent(v1.token)}`), await cardOf(Q.id)];
    const live = hist.versions.find((v) => v.status === 'ISSUED');
    const newV = live ? await stack.anon.get(`/api/v1/verify/${encodeURIComponent(live.token)}`) : null;
    ctx.check('after the restart: P has exactly two card versions (1 SUPERSEDED, 2 ISSUED), the old QR is invalid (SUPERSEDED), the new one VALID', hist.versions.length === 2 && hist.versions.find((v) => v.version === 1)?.status === 'SUPERSEDED' && oldV.body.valid === false && oldV.body.status === 'SUPERSEDED' && newV?.body.valid === true, { versions: hist.versions.map((v) => `${v.version}:${v.status}`), old: oldV.body, new: newV?.body });
    ctx.check('Q\'s card did not move: still version 1, same token, still VALID', qAfter.versions.length === 1 && qAfter.versions[0]!.token === qBefore.token && qAfter.versions[0]!.status === 'ISSUED', qAfter.versions);
    // tokens of every candidate for the read-model round
    const all = await mapLimit(spread(assignments, sampleK), 6, async (a) => [a.candidateId, ((await cardOf(a.candidateId)).versions.find((v) => v.status === 'ISSUED') ?? { token: '' }).token] as const);
    for (const [id, t] of all) tokens.set(id, t);
  });

  /* ============================================================================================ round 4 + 5: sheets */
  const cands: OracleCand[] = [];
  let plan = buildSheetBatch({ examId, rollNos: [], seed: tag });
  let halves: [SheetSpec[], SheetSpec[]] = [[], []];
  await ctx.step('the answer sheets of every candidate are generated (deterministically from the seed) and the oracle\'s candidate list is read from the export', async () => {
    plan = buildSheetBatch({ examId, rollNos: assignments.map((a) => ({ rollNo: a.rollNo, shift: a.shift })), seed: `${tag}-sheets` });
    const shiftOf = new Map(assignments.map((a) => [a.rollNo, a.shift]));
    const exported: Array<{ candidateId: string; rollNo: string; name: string; dob: string; postPrefs: string[]; submittedAt: string }> = [];
    let cursor: string | undefined;
    do {
      const r = await patient(() => stack.admin.get(`${E}/applications/export`, { query: { limit: 5000, cursor }, timeoutMs: 120_000 }));
      exported.push(...(r.body.items as typeof exported));
      cursor = r.body.nextCursor ?? undefined;
    } while (cursor);
    for (const c of exported) cands.push({ candidateId: c.candidateId, rollNo: c.rollNo, name: c.name, dob: c.dob, postPrefs: c.postPrefs, submittedAt: c.submittedAt, shift: shiftOf.get(c.rollNo)!, responses: plan.expected[c.rollNo]!.responses });
    ctx.eq('the export lists every applicant (seeded and organic)', cands.length, n);
    const order = ctx.rng.shuffle([...plan.sheets]);
    halves = [order.slice(0, Math.ceil(order.length / 2)), order.slice(Math.ceil(order.length / 2))];
  });

  await ctx.step('round 4: scanning stopped while a hub is uploading; the hub retries and the upload completes after the restart', async () => {
    const job = await startHubJob(stack, { examId, hubId: `H-${salt}-1`, batchId: 'B1', sheets: halves[0], seed: `${tag}-sheets`, concurrency: 1, chunkBytes: chunk, maxRetries: 90 });
    await until('the hub has sent its first bytes and is still uploading', async () => {
      const j = await hubJob(stack, job);
      if (j.done) throw new Error('the hub job finished before the outage could hit it (raise the sheet count or lower the chunk size)');
      return j.bytesSent > 0 ? j : null;
    }, { timeoutMs: T(120_000), everyMs: 150 });
    let atStop = 0;
    await outageRoundOf(ctx, ctl, { label: 'scanning stopped mid-upload', down: ['scanning'], holdMs: holdMs + 3000, routes }, async () => {
      atStop = (await hubJob(stack, job)).retries;
      const j = await until('the hub notices and retries with back-off', async () => ((await hubJob(stack, job)).retries > atStop + 1 ? hubJob(stack, job) : null), { timeoutMs: T(60_000), everyMs: 500 });
      ctx.check('while scanning is down the hub job is still RUNNING (retrying), not failed, not finished', j.state === 'RUNNING' && !j.done, { state: j.state, retries: j.retries });
    });
    const rep = await awaitHubJob(stack, job);
    ctx.check(`the upload finished after the restart: DONE, every sheet stored exactly once (${rep.uploaded} new + ${rep.duplicates} already stored of ${halves[0].length}), ${rep.retries} retries rode out the outage`, rep.state === 'DONE' && rep.uploaded + rep.duplicates === halves[0].length && rep.errors.length === 0 && rep.retries > atStop, rep);
    await until('every sheet of the first half is read', async () => {
      const s = (await staff.scanning_ops.get(`${E}/scanning/summary`)).body;
      return s.sheets.total >= halves[0].length && (s.sheets.byStatus.RECEIVED ?? 0) === 0 ? s : null;
    }, { timeoutMs: T(180_000), everyMs: 800 });
    const total = (await staff.scanning_ops.get(`${E}/scanning/summary`)).body.sheets.total;
    ctx.eq('scanning holds exactly the first half of the sheets (none lost, none twice)', total, halves[0].length);
  });

  await ctx.step('round 5: scoring paused (a stopped consumer) while the second hub floods in: the work waits in the queue, the publisher is not blocked, memory stays bounded', async () => {
    const rss0 = await rssOf('scanning', base);
    const watch = new QueueWatch(stack, ['q.scoring.sheets']);
    watch.start();
    const broker0 = await brokerHealth();
    let depth = 0;
    await outageRoundOf(ctx, ctl, { label: 'scoring paused', down: ['scoring'], how: 'pause', holdMs: holdMs + 6000, routes }, async () => {
      const job = await startHubJob(stack, { examId, hubId: `H-${salt}-2`, batchId: 'B2', sheets: halves[1], seed: `${tag}-sheets`, concurrency: 4, chunkBytes: 4096 });
      const rep = await awaitHubJob(stack, job);
      ctx.check('the second hub finished its upload at full speed while scoring was paused (no back-pressure reached the publisher)', rep.state === 'DONE' && rep.uploaded + rep.duplicates === halves[1].length && rep.errors.length === 0, rep);
      await until('every sheet is stored and read by the OMR workers', async () => {
        const s = (await staff.scanning_ops.get(`${E}/scanning/summary`)).body;
        return s.sheets.total >= n && (s.sheets.byStatus.RECEIVED ?? 0) === 0 ? s : null;
      }, { timeoutMs: T(180_000), everyMs: 800 });
      const q = await until('the sheet events wait in q.scoring.sheets', async () => {
        const x = (await queueSnap(stack)).byQueue['q.scoring.sheets'];
        return x && x.ready + x.unacked >= 1 && x.consumers === 0 ? x : null;
      }, { timeoutMs: T(60_000), everyMs: 1500 });
      depth = q.ready + q.unacked;
      ctx.log(`q.scoring.sheets holds ${depth} message(s) with ${q.consumers} consumers while scoring is paused`);
    });
    await watch.stop();
    ctx.check(`the work waited safely: q.scoring.sheets grew to ${watch.max['q.scoring.sheets']?.ready ?? 0}+${watch.max['q.scoring.sheets']?.unacked ?? 0} with no consumer`, depth >= 1, watch.max);
    const [rss1, broker1] = [await rssOf('scanning', base), await brokerHealth()];
    ctx.check(`memory of the publisher (scanning) stayed bounded (${rss0 ?? '?'} MB -> ${rss1 ?? '?'} MB)`, rss0 === null || rss1 === null || rss1 - rss0 < 250, { rss0, rss1 });
    if (broker0 && broker1) ctx.check(`the broker raised no memory or disk alarm and blocked no publisher (${broker1.memUsedMb} of ${broker1.memLimitMb} MB)`, !broker1.memAlarm && !broker1.diskAlarm && broker1.blocked === 0, broker1);
    await until('scoring drains its queue: every sheet scored at key version 1', async () => {
      const s = (await staff.results_officer.get(`${E}/scoring/summary`)).body;
      const v = s.keyVersions.find((k: { version: number }) => k.version === 1);
      return v && v.scored >= n && s.sheets.eligible === n ? s : null;
    }, { timeoutMs: T(240_000), everyMs: 1000 });
    await waitQuiet(stack, { only: (q) => q === 'q.scoring.sheets', timeoutMs: T(120_000) });
    ctx.check('after the resume q.scoring.sheets drained to zero', true);
  });

  /* ============================================================================================ round 6: keys */
  await ctx.step('round 6: keys stopped at the moment the key is finalised', async () => {
    await outageRoundOf(ctx, ctl, { label: 'keys stopped', down: ['keys'], holdMs, routes }, async () => {
      const r = await rawReq(base, 'POST', `${E}/keys/versions/1/finalise`, { token: staff.key_expert.token, body: {}, noThrottle: true, timeoutMs: 30_000 });
      ctx.check('finalising the key while keys is down gets the clean envelope; no half-final key exists', outageEnvelopeProblems(r).length === 0, outageEnvelopeProblems(r));
      const s = (await staff.results_officer.get(`${E}/scoring/summary`)).body;
      ctx.check('scoring (up) does not believe the key is final', s.finalKeyVersion === null, s.finalKeyVersion);
    });
    await patient(() => staff.key_expert.post(`${E}/keys/versions/1/finalise`, {}));
    await until('scoring knows key v1 is final and every sheet is scored against it', async () => {
      const s = (await staff.results_officer.get(`${E}/scoring/summary`)).body;
      return s.finalKeyVersion === 1 && s.pendingScoring === 0 ? s : null;
    }, { timeoutMs: T(240_000), everyMs: 800 });
    // sheets scored exactly once, and equal to the oracle: raw marks of every candidate (a spread sample above 600)
    const check = spread(cands, sampleK);
    const bad = (await mapLimit(check, 6, async (c) => {
      const m = (await staff.results_officer.get(`${E}/scoring/marks/${c.rollNo}`)).body;
      const raws = (m.rawHistory ?? []) as Array<{ keyVersion: number; rawX100: number; correct: number; wrong: number }>;
      const exp = expectedResults([c], key, []).get(c.rollNo)!;
      return raws.length === 1 && raws[0]!.keyVersion === 1 && raws[0]!.rawX100 === exp.rawX100 && raws[0]!.correct === exp.correct && raws[0]!.wrong === exp.wrong ? null : `${c.rollNo}: ${JSON.stringify(raws)} vs oracle ${exp.rawX100}`;
    })).filter(Boolean);
    ctx.check(`scored exactly once and correctly: for ${check.length} candidates the platform holds one score at key version 1 and it equals the oracle's raw marks (correct, wrong, +1/-0.25)`, bad.length === 0, bad.slice(0, 4));
  });

  /* ============================================================================================ round 7: results + notifications */
  const results = expectedResults(cands, key, posts);
  let publishAt = '';
  const mine = new Set<string>();
  await ctx.step('round 7: the result is staged; it goes live at the announced minute while notifications is paused and the SMS vendor is down', async () => {
    const lead = 3600;
    const staged = await finaliseAndStage(stack, staff, examId, { leadSec: lead });
    publishAt = staged.publishAt;
    await patient(() => staff.results_officer.post(`${E}/notifications/campaigns`, { revision: 1, windowSeconds: Math.max(2, Math.ceil(n / 500)), smsReceiptTimeoutSec: 5, waReceiptTimeoutSec: 15 }));
    const early = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: P.roll, dob: P.dob }, noThrottle: true, noRetry429: true });
    ctx.check('before the announced minute the sealed result answers 425 and shows no data', early.status === 425 && !/"(marks|rank)"/.test(early.text), [early.status, early.text.slice(0, 100)]);

    await sms.configure({ outage: true });
    const acceptedBefore = (await sms.stats()).accepted as number;
    const watch = new QueueWatch(stack, ['q.notifications.results', 'jobs.notify.sms', 'jobs.notify.whatsapp']);
    watch.start();
    await ctl.take('notifications', 'pause');
    await stack.clock.advance(examId, lead + 5);
    await until('the result is LIVE for everyone', async () => ((await stack.anon.get(`${E}/results/status`)).body as { state: string }).state === 'LIVE', { timeoutMs: T(60_000), everyMs: 400 });
    const lookups = await mapLimit(spread(cands, sampleK), 8, async (c) => {
      const r = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: c.rollNo, dob: c.dob }, noThrottle: true, noRetry429: true });
      return r.status === 200 ? resultDocProblems(r.json, results.get(c.rollNo)!, publishAt) : [`${c.rollNo}: ${r.status}`];
    });
    ctx.check(`the minute came and went with notifications paused and the SMS vendor down: every lookup (${lookups.length}) is the oracle's answer, publication was not held up by anything downstream`, lookups.flat().length === 0, lookups.flat().slice(0, 4));
    const waiting = await until('the publication events wait in q.notifications.results', async () => {
      const q = (await queueSnap(stack)).byQueue['q.notifications.results'];
      return q && q.ready + q.unacked >= 1 && q.consumers === 0 ? q : null;
    }, { timeoutMs: T(60_000), everyMs: 1500 });
    ctx.log(`q.notifications.results holds ${waiting.ready + waiting.unacked} message(s), ${waiting.consumers} consumers`);
    await ctl.give('notifications');
    await ctl.healthy('notifications');
    // the consumer is back, the vendor still refuses: the sends wait in their retry tier instead of being lost or hammering the vendor
    const backoff = await until('refused sends wait in the queues (main or retry tier)', async () => {
      const s = await queueSnap(stack);
      const held = ['jobs.notify.sms', 'jobs.notify.whatsapp'].reduce((a, q) => a + (s.byQueue[q]?.ready ?? 0) + (s.byQueue[q]?.unacked ?? 0) + Object.entries(s.byQueue).filter(([k]) => k.startsWith(`${q}.retry.`)).reduce((x, [, v]) => x + v.ready, 0), 0);
      return held >= 1 ? held : null;
    }, { timeoutMs: T(90_000), everyMs: 1500 });
    const stillRefused = (await sms.stats()).accepted as number;
    ctx.check(`the vendor is down and nothing slipped through it (accepted ${acceptedBefore} -> ${stillRefused}); ${backoff} send(s) wait in the queues`, stillRefused === acceptedBefore, { acceptedBefore, stillRefused });
    await sleep(Math.min(holdMs, 6000));
    // the vendor returns, but slow and capped far below what the platform sends: the throttled sends must wait and be retried (not lost, not
    // doubled), the vendor's 429s must be honoured, and nothing on the publishing / reading side may feel it
    const throttledBefore = (await sms.stats()).rejected429 as number;
    await sms.configure({ outage: false, latencyMs: 300, rateLimitPerSec: 3 });
    const pushed = await until('the capped vendor pushes back (429) and the platform backs off', async () => {
      const s = await sms.stats();
      return (s.rejected429 as number) > throttledBefore ? s : null;
    }, { timeoutMs: T(120_000), everyMs: 800 });
    await sleep(Math.min(holdMs, 4000));
    const t1 = Date.now();
    const [liveNow, lookupNow, inboxNow] = await Promise.all([
      rawReq(base, 'GET', `${E}/results/status`, { noThrottle: true }),
      rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: P.roll, dob: P.dob }, noThrottle: true, noRetry429: true }),
      rawReq(base, 'GET', `${E}/notifications/me`, { token: P.token, noThrottle: true }),
    ]);
    const answerMs = Date.now() - t1;
    ctx.log(`throttled SMS vendor (3/s, 300 ms): ${(pushed.rejected429 as number) - throttledBefore} refusals (429) so far, accepted ${pushed.accepted}; reads answered in ${answerMs} ms`);
    ctx.check('while the vendor throttles, publication and reading are not held up: status, public lookup and the candidate\'s inbox all answer 200 at once', liveNow.status === 200 && lookupNow.status === 200 && inboxNow.status === 200 && answerMs < T(5000), { statuses: [liveNow.status, lookupNow.status, inboxNow.status], answerMs });
    await sms.configure({ latencyMs: smsBefore.latencyMs ?? 0, rateLimitPerSec: smsBefore.rateLimitPerSec ?? 100 });
    await watch.stop();
    ctx.check('the throttled sends waited in the broker (a retry tier or the send queue held work) instead of being dropped', (watch.max['jobs.notify.sms']?.ready ?? 0) + (watch.max['jobs.notify.sms']?.unacked ?? 0) + (watch.max['jobs.notify.sms']?.retry ?? 0) + (watch.max['jobs.notify.whatsapp']?.ready ?? 0) + (watch.max['jobs.notify.whatsapp']?.retry ?? 0) >= 1, watch.max);
    await until('the campaign completes: every candidate is reached', async () => {
      const list = (await staff.results_officer.get(`${E}/notifications/campaigns`)).body.campaigns as Array<{ id: string; revision: number }>;
      const c = list.find((x) => x.revision === 1);
      if (!c) return null;
      const d = (await staff.results_officer.get(`${E}/notifications/campaigns/${c.id}`)).body;
      return d.state === 'COMPLETE' ? d : null;
    }, { timeoutMs: T(300_000), everyMs: 1500 });
    // everyone has exactly one result notification, reached, and the vendors never delivered one twice
    const tokensByCand = await stack.candidateTokens(spread(cands, sampleK).map((c) => c.candidateId));
    const inbox = await mapLimit(spread(cands, sampleK), 8, async (c) => {
      const r = await tokensByCand.get(c.candidateId)!.get(`${E}/notifications/me`, { query: { limit: 50 } });
      const nots = (r.body.notifications as Array<{ id: string; kind: string; state: string; channels: Array<{ channel: string; state: string }> }>).filter((x) => x.kind === 'RESULT');
      for (const x of nots) mine.add(x.id);
      return { c, nots };
    });
    const notReached = inbox.filter(({ nots }) => nots.length !== 1 || nots[0]!.state !== 'REACHED').map(({ c }) => c.rollNo);
    ctx.check(`every sampled candidate (${inbox.length}) has exactly one result notification and it was REACHED (invariant 9: at least one channel)`, notReached.length === 0, notReached.slice(0, 5));
    const delivered = [...(await vendorTruth(stack, 'sms-vendor', mine)), ...(await vendorTruth(stack, 'whatsapp-vendor', mine))];
    const perKey = new Map<string, number>();
    for (const d of delivered) perKey.set(`${d.notificationId}:${d.channel}`, (perKey.get(`${d.notificationId}:${d.channel}`) ?? 0) + 1);
    ctx.check(`the vendors' own reports: no notification was delivered twice on a channel (${delivered.length} deliveries for ${mine.size} notifications), though every send was refused for a while`, [...perKey.values()].every((v) => v === 1), [...perKey].filter(([, v]) => v > 1).slice(0, 4));
  });

  /* ============================================================================================ round 8: everything upstream away */
  await ctx.step('round 8: EVERY upstream component stopped at once; lookups, card status, QR checks and the candidates\' own views keep answering', async () => {
    const candTokens = await stack.candidateTokens(spread(cands, 40).map((c) => c.candidateId)); // minted by identity BEFORE it goes away
    const centreNames = new Map(((await staff.controller.get(`${E}/allocation/centres`, { query: { limit: 5000 } })).body.items as Array<{ centreId: string; name: string; district: string }>).map((c) => [c.centreId, c]));
    const seatOf = new Map(assignments.map((a) => [a.rollNo, a]));
    const upstream = ['identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'notifications', 'departments', 'ledger'];
    await outageRoundOf(ctx, ctl, { label: `every upstream service stopped (${upstream.length} of 13)`, down: upstream, holdMs, routes }, async () => {
      const t0 = Date.now();
      const docs = await mapLimit(cands.length > sampleK ? spread(cands, sampleK) : cands, 8, async (c) => {
        const r = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: c.rollNo, dob: c.dob }, noThrottle: true, noRetry429: true });
        return r.status === 200 ? resultDocProblems(r.json, results.get(c.rollNo)!, publishAt) : [`${c.rollNo}: ${r.status}`];
      });
      ctx.check(`public result lookup, every candidate (${docs.length}) with every upstream service stopped: the oracle's marks, rank and selection, ${Date.now() - t0} ms in all`, docs.flat().length === 0, docs.flat().slice(0, 4));
      const [status, stats, board] = await Promise.all([rawReq(base, 'GET', `${E}/results/status`, { noThrottle: true }), rawReq(base, 'GET', `${E}/results/stats`, { noThrottle: true }), rawReq(base, 'GET', `${E}/results/notifications`, { noThrottle: true })]);
      ctx.check('results/status is LIVE, the statistics answer and the notice board lists the revision', status.json?.state === 'LIVE' && stats.status === 200 && board.status === 200 && (board.json?.items ?? []).length >= 1, [status.json?.state, stats.status, board.status]);
      const cardCheck = await mapLimit(spread(cands, sampleK), 8, async (c) => {
        const a = seatOf.get(c.rollNo)!;
        const [pub, full, qr] = await Promise.all([
          rawReq(base, 'GET', `${E}/cards/status`, { query: { rollNo: c.rollNo }, noThrottle: true, noRetry429: true }),
          rawReq(base, 'POST', `${E}/cards/lookup`, { body: { rollNo: c.rollNo, dob: c.dob }, noThrottle: true, noRetry429: true }),
          rawReq(base, 'GET', `/api/v1/verify/${encodeURIComponent(tokens.get(c.candidateId) ?? 'x')}`, { noThrottle: true }),
        ]);
        const centre = centreNames.get(a.centreId);
        const ok = pub.json?.state === 'READY' && full.json?.state === 'READY' && full.json?.seatNo === a.seatNo && full.json?.centre?.name === centre?.name && qr.json?.valid === true && qr.json?.status === 'VALID' && qr.json?.centre?.name === centre?.name && !/rollNo|candidateId|"name":"Canary/.test(qr.text);
        return ok ? null : `${c.rollNo}: ${pub.json?.state}/${full.json?.state}/${full.json?.seatNo}/${qr.json?.status}`;
      });
      ctx.check(`admit card status (public, and with the date of birth: the right seat and centre) and the QR check (VALID, right centre, no personal data) answer for ${cardCheck.length} candidates`, cardCheck.filter(Boolean).length === 0, cardCheck.filter(Boolean).slice(0, 4));
      const own = await mapLimit([...candTokens], 6, async ([id, h]) => {
        const c = cands.find((x) => x.candidateId === id)!;
        const [res, card, tl] = await Promise.all([h.get(`${E}/results/me`, { ok: [425] }), h.get(`${E}/cards/me/status`), h.get(`${E}/timeline/me`)]);
        return res.status === 200 && resultDocProblems(res.body, results.get(c.rollNo)!, publishAt).length === 0 && card.body.state === 'READY' && tl.status === 200 ? null : c.rollNo;
      });
      ctx.check(`the candidates' own views (results/me, cards/me/status, timeline/me) answer for ${own.length} signed-in candidates with their tokens, although identity is away`, own.filter(Boolean).length === 0, own.filter(Boolean).slice(0, 4));
      const tl = await Promise.all(spread(cands, 10).map((c) => staff.helpdesk.get(`${E}/timeline/${c.rollNo}`, { ok: [404] })));
      ctx.check('the helpdesk timeline (lookup read model) answers: "why did my marks change" is served from history', tl.every((r) => r.status === 200 && /\*/.test(r.body.candidate?.name ?? '')), tl.map((r) => r.status));
      const gone = await Promise.all(['payments/me', 'allocation/summary', 'scoring/summary'].map((p) => rawReq(base, 'GET', `${E}/${p}`, { token: staff.results_officer.token, noThrottle: true })));
      ctx.check('while the lookup tier answers, the stopped services answer the clean envelope (no hang, no raw proxy error)', gone.every((r) => outageEnvelopeProblems(r).length === 0 || r.status === 403), gone.map((r) => r.status));
    });
  });

  /* ============================================================================================ round 9: rolling restart of the rest */
  await ctx.step('round 9: identity, applications, departments, ledger, results, lookup: each stopped on its own, probes on every component', async () => {
    for (const svc of ['identity', 'applications', 'departments', 'ledger', 'results', 'lookup']) {
      await outageRoundOf(ctx, ctl, { label: `${svc} stopped`, down: [svc], holdMs, routes }, async () => {
        if (svc === 'identity') {
          const login = await rawReq(base, 'POST', '/api/v1/auth/login', { body: { email: 'admin@ssrb.demo', password: 'demo-admin-2026' }, noThrottle: true, timeoutMs: 30_000 });
          const mine = await rawReq(base, 'GET', `${E}/payments/me`, { token: P.token, noThrottle: true });
          ctx.check('with identity away nobody can sign in (clean envelope) but the tokens already issued keep working everywhere', outageEnvelopeProblems(login).length === 0 && mine.status === 200, [login.status, mine.status]);
        }
        if (svc === 'lookup') {
          const lk = await rawReq(base, 'POST', `${E}/results/lookup`, { body: { rollNo: P.roll, dob: P.dob }, noThrottle: true, noRetry429: true, timeoutMs: 30_000 });
          const desk = await rawReq(base, 'GET', `${E}/results/revisions`, { token: staff.results_officer.token, noThrottle: true });
          ctx.check('with lookup away the public lookup refuses cleanly while the results desk (results service) is unaffected', outageEnvelopeProblems(lk).length === 0 && desk.status === 200, [lk.status, desk.status]);
        }
      });
    }
  });

  /* ============================================================================================ round 10: the gateway itself */
  await ctx.step('round 10: the gateway restarted; the platform behind it is untouched', async () => {
    if (process.env.HARDENING_GATEWAY_OUTAGE === '0') return ctx.log('skipped (HARDENING_GATEWAY_OUTAGE=0)');
    const direct = ['identity', 'applications', 'payments', 'allocation', 'admitcards', 'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications', 'departments', 'ledger'];
    const gatewayBefore = await ctl.instanceOf('gateway');
    const before = new Map(await Promise.all(direct.map(async (name) => [name, await ctl.instanceOf(name)] as const)));
    let stop = false;
    const seen = { refused: 0, served: 0, other: 0 };
    const loop = (async () => {
      while (!stop) {
        const r = await rawReq(base, 'GET', '/api/v1/config', { noThrottle: true, noRetry429: true, timeoutMs: 3000 });
        if (r.status === 0 || outageEnvelopeProblems(r).length === 0) seen.refused++;
        else if (r.status === 200) seen.served++;
        else seen.other++;
        await sleep(100);
      }
    })();
    const t0 = Date.now();
    let changed: string[] = [];
    try {
      await ctl.restart('gateway');
      const behind = await Promise.all(direct.map(async (d) => {
        const instance = await until(`${d} answers behind the gateway`, () => ctl.instanceOf(d), { timeoutMs: T(15_000), everyMs: 1000 }).catch(() => null);
        return [d, instance] as const;
      }));
      changed = behind.flatMap(([name, instance]) => instance && instance === before.get(name) ? [] : [name]);
      await until('the gateway answers again', async () => (await rawReq(base, 'GET', '/api/v1/config', { noThrottle: true, timeoutMs: 3000 })).status === 200, { timeoutMs: T(60_000), everyMs: 300 });
    } finally {
      stop = true;
      await loop;
    }
    ctx.log(`gateway restart: ${seen.refused} refused, ${seen.served} served, ${seen.other} other answers in ${Date.now() - t0} ms`);
    // a component some other runner killed (SIGKILL) during the window is not the gateway's doing: a restart of the gateway is orderly
    const killedByOthers = await ctl.killedSince(t0 - 2000);
    const byGateway = changed.filter((name) => !killedByOthers.has(name));
    if (changed.length > byGateway.length) ctx.log(`not counted: ${changed.filter((n) => killedByOthers.has(n)).join(', ')} was killed (SIGKILL) by somebody else during the gateway restart`);
    ctx.check('every upstream component is healthy with the same process identity after the gateway restart', byGateway.length === 0, { changed, killedByOthers: [...killedByOthers] });
    const gatewayAfter = await ctl.instanceOf('gateway');
    ctx.check('the gateway returned with a new process identity and clients saw only retryable refusals or successful responses', Boolean(gatewayBefore && gatewayAfter && gatewayAfter !== gatewayBefore) && seen.served >= 1 && seen.other === 0, seen);
    const after = (await stack.anon.get(`${E}/results/status`)).body as { state: string };
    ctx.check('everything is as it was: the result is still LIVE', after.state === 'LIVE', after);
  });

  /* ============================================================================================ infrastructure (opt in) */
  const infra = (process.env.HARDENING_INFRA ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (infra.length > 0) await ctx.step(`infrastructure restart (opt-in): ${infra.join(', ')}`, async () => infraRound(ctx, infra, holdMs));

  /* ============================================================================================ the end */
  ctx.finalChecks(async () => {
    const dlq = await dlqOfExam(stack, examId);
    ctx.check('no dead letters for this exam after ten outages', dlq.length === 0, dlq.slice(0, 5));
    const quiet = await settled(stack);
    ctx.check(`the platform is settled after ten outages: ${quiet.detail}`, quiet.ok, quiet.detail);
    const [pay, pub, camp] = await Promise.all([ledgerHistory(stack, examId, ['payment.captured']), ledgerHistory(stack, examId, ['result.published']), ledgerHistory(stack, examId, ['campaign.completed'])]);
    ctx.eq('history: exactly three payment.captured (P, Q, R), one result.published, one campaign.completed', [pay.length, pub.length, camp.length], [3, 1, 1]);
    const growth = await Promise.all(['allocation', 'scanning', 'scoring', 'notifications'].map(async (c) => [c, rssStart[c], await rssOf(c, base)] as const));
    ctx.check(`no component's memory ran away over the whole scenario (${growth.map(([c, a, b]) => `${c} ${a ?? '?'}->${b ?? '?'} MB`).join(', ')})`, growth.every(([, a, b]) => a === null || b === null || b - a < 400), growth);
    ctx.log(`hold floor ${holdMs / 1000} s per outage; ${iso(Date.now())}`);
  });
}

/** One outage with every watch of lib/hardening (probes, control room, trace id), the scenario's own assertions run inside it. */
async function outageRoundOf(ctx: ScenarioCtx, ctl: ComponentCtl, o: { label: string; down: string[]; holdMs: number; routes: ProbeRoute[]; how?: 'stop' | 'pause' | 'crash' }, during: () => Promise<void>): Promise<void> {
  const { outageRound } = await import('../lib/hardening');
  await outageRound(ctx, ctl, { ...o, during });
}

/** HARDENING_INFRA: restart the broker / Redis container while work is in flight (needs docker compose and permission to touch the data stores). */
async function infraRound(ctx: ScenarioCtx, infra: string[], holdMs: number): Promise<void> {
  const { execFile } = await import('node:child_process');
  const exec = (args: string[]) => new Promise<string>((resolve, reject) => execFile('docker', ['compose', ...args], { cwd: process.cwd(), timeout: 180_000 }, (e, so, se) => (e ? reject(new Error(`${se}${so}`)) : resolve(so))));
  for (const what of infra) {
    if (!['rabbitmq', 'redis'].includes(what)) throw new Error(`unknown infrastructure ${what}`);
    ctx.log(`restarting ${what} (a few seconds)`);
    await exec(['restart', what]);
    await until(`the platform is healthy again after ${what} restarted`, async () => (await rawReq(ctx.stack.base, 'GET', '/api/v1/ops/services', { token: ctx.stack.admin.token, noThrottle: true, timeoutMs: 20_000 })).status === 200, { timeoutMs: T(120_000), everyMs: 2000 });
    await sleep(holdMs);
  }
}

export const scenario20 = {
  id: 20,
  slug: 'rolling-outages',
  title: 'Rolling outages and back-pressure: every component away in turn, the rest cope; slow or stopped consumers make work wait safely; lookups survive with every upstream service stopped',
  invariants: [1, 4, 6, 8, 9, 10],
  level: 'outstanding',
  run,
} satisfies Scenario;
