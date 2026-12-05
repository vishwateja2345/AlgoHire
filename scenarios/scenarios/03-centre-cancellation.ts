/**
 * Scenario 3 - A centre cancels three days before the exam (+ 3b: random sequences of allocation operations).
 *
 * Purpose
 *   Controller: "Sometimes a centre cancels three days before the exam." The centre with the most candidates (900 at full scale)
 *   closes. Exactly its candidates move, EVERYBODY ELSE KEEPS THE IDENTICAL SEAT, their admit cards are reissued (a new version), the old
 *   QR codes turn invalid for anyone who scans them (invariant 8), and each moved candidate is told exactly once (invariant 9: no
 *   candidate gets the same message twice). Invariants 2 and 3 (no slot overfilled, one seat each, reproducible) must hold throughout.
 *
 * Setup / faults injected
 *   - exam clock moved to exactly three days before the first shift, then the cancellation requested three times at once (a double click
 *     and a retry: one operation must result);
 *   - the admit card process is SIGKILLed after a few replacement renders (effects committed, message not acknowledged): redelivery must
 *     not issue a card twice or skip one;
 *   - the SMS vendor keeps whatever behaviour it has (default: 100/s, ~2% silently dropped): a dropped notice is found by the receipt
 *     time-out and delivered on WhatsApp; the scenario only moves the exam clock when every pending notice is provably undelivered, so
 *     it never causes a duplicate itself. (The notification process is NOT killed here: in the single-process local stack it is also
 *     the receiver of the vendors' delivery receipts, whose retries last seconds; a kill would lose receipts and the platform, by design D9,
 *     would then send a second message on WhatsApp. Killing it mid-campaign is scenario 13.)
 *
 * What is checked (independently of the services: oracle-allocation.ts, the ledger history, the public QR check, the vendor simulators)
 *   - allocation: before/after exports: the occupants of the centre sit elsewhere (never in a cancelled centre, assignment version + 1),
 *     every other candidate has the identical (centre, shift, seat) AND version, nobody lost a seat, nobody new got one, no slot over
 *     capacity, accessibility needs still met (ground-floor seat / scribe unit), movers got the best available tier; the service's own
 *     digest of "everybody but the centre / but the operation" agrees with the one recomputed from the exports;
 *   - cards: exactly the movers hold a v2 (issued urgent, the lookup read model and the allocation snapshot agree on the new seat), v1 is
 *     SUPERSEDED (SEAT_CHANGED) and its token answers invalid through the PUBLIC verify endpoint while the v2 token answers VALID and
 *     names the new centre; the PDFs download; nobody else got a new card or lost the old one (N ISSUED, k superseded, 0 queued);
 *   - notifications: one CARD_REISSUED notice per mover in their inbox, REACHED; the vendors' ground truth (`/_delivered`) shows that no
 *     channel carried the message twice and each mover got it on the channel the platform says reached them; across both channels
 *     exactly one message, except when a delivery receipt of a DELIVERED SMS never reached the platform (it then, by design, sends the
 *     same text on WhatsApp): those are counted and reported, never hidden, and anything else (two on a channel, a second message after a
 *     receipt was received) fails; nothing at all for a sample of the other candidates.
 *   3b - random sequences (invariants 2 and 3 under random actions, from the seed): a fresh exam, a FULL allocation, then a seeded
 *     random sequence of cancel / top-up with late applicants / capacity growth / adding a ground-floor seat (refused exactly when the
 *     seat that would switch floors is occupied) / refused capacity cut / FULL rerun / FULL replace. After EVERY action the oracle
 *     audits the board (capacity, one seat each, accessibility, maximality, and after a full run the independent replay) and
 *     `diffSeats` proves nobody moved who was not allowed to move; at the end the stored first run reproduces its digests and every
 *     service invariant holds.
 *   Afterwards the runner checks every service invariant of the main exam (ALLOC-*, CARD-*, NOTIF-*, ...).
 *
 * Scale (candidates / affected at the largest centre): tiny 120 / ~25, small 1,200, medium 8,000, large 40,000, full 900,000 / ~900
 *   (the centre closest to 900 candidates; centres sized for 1.5 x the applicants so the movers always find a seat).
 *   3b: tiny 80 applicants, 8 actions ... full 20,000, 24 actions.
 */
import { Rng, sleep } from '@ph/kernel';
import { until } from '../lib/http';
import type { Scenario, ScenarioCtx } from '../lib/runner';
import { waitForInvariants } from '../lib/runner';
import { auditAllocation, auditCancellation, diffSeats } from '../lib/oracle-allocation';
import {
  adm,
  assignmentsDigest,
  buildSeatedWorld,
  cardHistory,
  cardNoticeId,
  cardSummary,
  componentInstance,
  crashAfterMessages,
  createExam,
  examOf,
  exportApplicants,
  exportAssignments,
  exportCentres,
  exportUnallocated,
  forEachHistoryEvent,
  generateCentres,
  inboxOf,
  mapPool,
  mintCandidates,
  readModelStatus,
  releaseCards,
  runAllocation,
  sampleSpread,
  seedApplicants,
  setExamClock,
  advanceExamClock,
  toOracleApplicant,
  toOracleCentre,
  toOracleSeat,
  vendorDelivered,
  verifyToken,
  waitForCards,
} from '../lib/world';
import type { ApplicantRecord, AssignmentRecord, CentreRecord, Client } from '../lib/world';

const DAY_MS = 86_400_000;

export const scenario03: Scenario = {
  id: 3,
  slug: 'centre-cancellation',
  title: 'A centre closes three days before the exam: only its candidates move, their cards are reissued, each is told once (+ random sequences)',
  level: 'strong',
  invariants: [2, 3, 8, 9],
  async run(ctx) {
    await cancelTheBiggestCentre(ctx);
    await randomSequences(ctx);
  },
};

/* ================================================================================================ the cancellation */

/** Waits for the platform to tell every mover exactly once; moves the exam clock only when every pending notice is provably undelivered. */
async function settleNotices(ctx: ScenarioCtx, people: Array<{ id: string; client: Client; phone: string }>, version: number): Promise<{ jumps: number; seconds: number }> {
  const t0 = Date.now();
  let jumps = 0;
  let waiting = new Map(people.map((p) => [p.id, p]));
  for (;;) {
    if (Date.now() - t0 > 420_000) throw new Error(`${waiting.size} of ${people.length} notices are still pending after 7 minutes`);
    const rows = await mapPool([...waiting.values()], 16, async (p) => {
      const nid = cardNoticeId(p.id, version);
      return { p, nid, notice: (await inboxOf(p.client, ctx.examId)).find((x) => x.id === nid) };
    });
    const open = rows.filter((r) => r.notice?.state !== 'REACHED');
    waiting = new Map(open.map((r) => [r.p.id, r.p]));
    if (open.length === 0) return { jumps, seconds: Math.round((Date.now() - t0) / 1000) };

    // what is each open notice waiting for? (a receipt on its way, or a message the vendor accepted but silently dropped)
    let inFlight = 0;
    let lostOnSms = 0;
    let lostOnWhatsapp = 0;
    for (const { p, nid, notice } of open) {
      const sms = notice?.channels.find((c) => c.channel === 'SMS');
      const wa = notice?.channels.find((c) => c.channel === 'WHATSAPP');
      if (!notice || !sms || sms.state === 'RESERVED') inFlight++;
      else if (!wa && ['NO_RECEIPT', 'FAILED'].includes(sms.state)) inFlight++; // the escalation to WhatsApp is being created
      else if (!wa) (await vendorDelivered(ctx, 'sms-vendor', p.phone)).includes(`${nid}:SMS`) ? inFlight++ : lostOnSms++;
      else if (wa.state === 'RESERVED') inFlight++;
      else (await vendorDelivered(ctx, 'whatsapp-vendor', p.phone)).includes(`${nid}:WHATSAPP`) ? inFlight++ : lostOnWhatsapp++;
    }
    if (inFlight === 0 && lostOnSms + lostOnWhatsapp > 0) {
      jumps++;
      ctx.log(`${lostOnSms} SMS and ${lostOnWhatsapp} WhatsApp messages were accepted but never delivered (silent drops): the receipt time-out passes (exam clock +${lostOnWhatsapp > 0 ? 610 : 130} s)`);
      await advanceExamClock(ctx, lostOnWhatsapp > 0 ? 610 : 130);
    }
    await sleep(2000);
  }
}

async function cancelTheBiggestCentre(ctx: ScenarioCtx): Promise<void> {
  const { stack, examId } = ctx;
  const root = `/api/v1/exams/${examId}`;
  const n = ctx.pick({ tiny: 120, small: 1200, medium: 8000, large: 40_000, full: 900_000 });

  const world = await ctx.step(`build the world: ${n} seated candidates, centres with room for 1.5 x that many, admit cards released`, async () => {
    const w = await buildSeatedWorld(ctx, n, { forCards: true, needsRate: 0.08, centres: { targetCandidates: Math.ceil(n * 1.5) } });
    const run = await releaseCards(ctx);
    await waitForCards(ctx, { runId: run.runId, expected: n });
    return w;
  });
  const shifts = world.exam.shiftIds;
  const [applicants, centresBefore, before] = await Promise.all([exportApplicants(ctx), exportCentres(ctx), exportAssignments(ctx)]);

  /* ---------------------------------------------------------------- which centre, who moves */
  const populations = new Map<string, number>();
  for (const s of before) populations.set(s.centreId, (populations.get(s.centreId) ?? 0) + 1);
  const want = Math.min(900, Math.max(...populations.values()));
  const [centreId] = [...populations].sort((a, b) => Math.abs(a[1] - want) - Math.abs(b[1] - want) || (a[0] < b[0] ? -1 : 1))[0]!;
  const affected = before.filter((s) => s.centreId === centreId);
  const moverIds = new Set(affected.map((s) => s.candidateId));
  const others = before.filter((s) => !moverIds.has(s.candidateId));
  const k = affected.length;
  const centreName = centresBefore.find((c) => c.centreId === centreId)!.name;
  const roomElsewhere = centresBefore.filter((c) => c.centreId !== centreId).reduce((s, c) => s + c.seatsPerShift * shifts.length, 0) - others.length;
  const needy = affected.filter((s) => s.ground || s.scribe).length;
  ctx.log(`${centreId} "${centreName}" holds ${k} of ${n} candidates (${needy} with an accessibility need); ${roomElsewhere} free seats elsewhere`);
  ctx.check('the centre to cancel holds candidates, the others have room for all of them', k > 0 && others.length > 0 && roomElsewhere >= k, { k, roomElsewhere });

  const sampleOthers = sampleSpread(others, ctx.pick({ tiny: 60, small: 120, medium: 200, large: 300, full: 400 }));
  const tokenV1 = new Map<string, string>();
  await ctx.step('hold the original QR codes of the candidates of that centre and of a sample of the others (all VALID before)', async () => {
    await mapPool([...affected, ...sampleOthers], 16, async (s) => {
      const h = await cardHistory(ctx, s.candidateId);
      if (h.versions.length !== 1 || h.versions[0]!.status !== 'ISSUED') throw new Error(`expected exactly one ISSUED card for ${s.rollNo}, found ${JSON.stringify(h.versions.map((v) => `${v.version}:${v.status}`))}`);
      tokenV1.set(s.candidateId, h.versions[0]!.token);
    });
    const valid = await mapPool(sampleSpread(affected, 30), 12, async (s) => (await verifyToken(ctx, tokenV1.get(s.candidateId)!)).valid);
    ctx.check('before the cancellation the QR codes of those candidates verify as VALID', valid.every(Boolean), valid.filter((v) => !v).length);
  });

  /* ---------------------------------------------------------------- the cancellation, three days before the exam, with the card process killed */
  const digestBefore = (await adm(ctx).get(`${root}/allocation/assignments/digest`, { query: { excludeCentreId: centreId } })).body as { count: number; digest: string };
  const cardsInstance = await componentInstance(ctx, 'cards-worker'); // read before the kill is armed
  const opId = await ctx.step('three days before the first shift: cancel the centre (three simultaneous requests) while the card process is killed', async () => {
    await setExamClock(ctx, new Date(world.exam.firstShiftStartMs - 3 * DAY_MS).toISOString());
    const clock = await stack.clock.get(examId);
    ctx.check('the exam clock reads three days before the first shift', Math.abs(Date.parse(clock.now) - (world.exam.firstShiftStartMs - 3 * DAY_MS)) < 120_000, clock);
    await crashAfterMessages(ctx, 'cards-worker', Math.max(3, Math.floor(k / 3)));
    const path = `${root}/allocation/centres/${encodeURIComponent(centreId)}/cancel`;
    const answers = await Promise.all([0, 1, 2].map(() => adm(ctx).post<{ operationId: string; created: boolean }>(path, { reason: 'The building was declared unsafe two days ago.' })));
    ctx.eq('three requests, ONE operation (the repeats point at the first)', new Set(answers.map((a) => a.body.operationId)).size, 1);
    ctx.eq('exactly one of them created it', answers.filter((a) => a.body.created).length, 1);
    return answers[0]!.body.operationId;
  });
  const op = await ctx.step('the allocation service moves the candidates', () =>
    until('the cancellation completes', async () => {
      const { body } = await adm(ctx).get(`${root}/allocation/operations/${opId}`);
      if (body.state === 'FAILED') throw new Error(`the cancellation failed: ${JSON.stringify(body.error)}`);
      return body.state === 'COMPLETED' ? body : false;
    }, { timeoutMs: 180_000, everyMs: 500 }),
  );
  ctx.eq('the operation reports every occupant moved and nobody unplaced', [op.affected, op.moved, op.unplaced], [k, k, 0]);

  /* ---------------------------------------------------------------- allocation: only its candidates moved */
  const [after, centresAfter, unseatedAfter] = await Promise.all([exportAssignments(ctx), exportCentres(ctx), exportUnallocated(ctx)]);
  const afterBy = new Map(after.map((s) => [s.candidateId, s]));
  const diff = diffSeats({ before: before.map(toOracleSeat), after: after.map(toOracleSeat), mayMove: (id) => moverIds.has(id) });
  ctx.check(`NOBODY ELSE MOVES: ${n - k} other candidates hold the identical centre, shift, seat and assignment version`, diff.ok && diff.unchanged === n - k && diff.moved === k && diff.lost === 0 && diff.newlySeated === 0, { ...diff, violations: diff.violations.slice(0, 3) });
  ctx.eq('every candidate still holds exactly one seat', [after.length, new Set(after.map((s) => s.candidateId)).size, unseatedAfter.length], [n, n, 0]);
  ctx.check('every mover sits in another, active centre with their version raised by one', affected.every((s) => {
    const next = afterBy.get(s.candidateId);
    const dest = centresAfter.find((c) => c.centreId === next?.centreId);
    return next && next.centreId !== centreId && dest?.status === 'ACTIVE' && next.assignmentVersion === s.assignmentVersion + 1;
  }));
  ctx.check('the cancelled centre is CANCELLED with no capacity and nobody seated', centresAfter.find((c) => c.centreId === centreId)?.status === 'CANCELLED' && centresAfter.find((c) => c.centreId === centreId)?.seatsPerShift === 0 && !after.some((s) => s.centreId === centreId), centresAfter.find((c) => c.centreId === centreId));
  const move = auditCancellation({ cancelledCentreId: centreId, before: before.map(toOracleSeat), after: after.map(toOracleSeat), applicants: applicants.map(toOracleApplicant), centres: centresAfter.map(toOracleCentre), shifts });
  ctx.check(`oracle: movers got the best available tier, nobody lost or gained a seat (${move.moved} moved, ${move.untouchedChecked} untouched)`, move.ok, move.violations);
  const audit = auditAllocation({ applicants: applicants.map(toOracleApplicant), centres: centresAfter.map(toOracleCentre), shifts, seats: after.map(toOracleSeat), reportedUnseated: unseatedAfter, replayGeneral: false });
  ctx.check('oracle: no slot over capacity, one seat each, every ground-floor and scribe need still met, nobody seated in a cancelled centre', audit.ok, audit.violations);
  const digestAfter = (await adm(ctx).get(`${root}/allocation/assignments/digest`, { query: { excludeRunId: opId } })).body as { count: number; digest: string };
  ctx.eq('the service\'s digest of everybody but the centre (before) equals its digest of everybody the operation did not touch (after)', digestAfter, digestBefore);
  ctx.eq('... and both equal the digest recomputed here from the exported seats', [digestBefore.count, digestBefore.digest], [others.length, assignmentsDigest(others)]);

  /* ---------------------------------------------------------------- cards */
  await ctx.step('replacement cards are rendered (the card process is killed meanwhile) and issued exactly once each', async () => {
    await until('every mover holds an ISSUED replacement and nothing is queued', async () => {
      const s = await cardSummary(ctx);
      return s.cards.ISSUED === n && s.cards.QUEUED === 0 && s.cards.SUPERSEDED === k ? s : false;
    }, { timeoutMs: Math.max(240_000, k * 500), everyMs: 1000 });
  });
  await stack.chaos.call('cards-worker', 'disarm').catch(() => undefined);
  ctx.check('the card process was really SIGKILLed and replaced during the reissue wave', (await componentInstance(ctx, 'cards-worker')) !== cardsInstance, { before: cardsInstance });

  const story = await ctx.step('ledger history: which cards were issued and invalidated', () =>
    until('the ledger shows every reissue', async () => {
      const issued: Array<{ candidateId: string; version: number; urgent: boolean; runId: string | null }> = [];
      const invalidated: Array<{ candidateId: string; version: number; token: string; reason: string }> = [];
      await forEachHistoryEvent(ctx, ['card.issued', 'card.invalidated'], (e) => {
        if (e.type === 'card.issued') issued.push(...e.payload.items);
        else invalidated.push(...e.payload.items);
      });
      return issued.filter((i) => i.version >= 2).length >= k && invalidated.length >= k ? { issued, invalidated } : false;
    }, { timeoutMs: Math.max(120_000, k * 200), everyMs: 1000 }),
  );
  const reissued = story.issued.filter((i) => i.version >= 2);
  ctx.eq(`exactly the ${k} movers received a replacement, each exactly once, as version 2`, [reissued.length, new Set(reissued.map((i) => i.candidateId)).size, reissued.every((i) => i.version === 2 && moverIds.has(i.candidateId))], [k, k, true]);
  ctx.check('every replacement was issued as urgent work (no bulk run)', reissued.every((i) => i.urgent === true && i.runId === null), reissued.slice(0, 2));
  ctx.eq('exactly the movers\' original cards were invalidated, once each, as SEAT_CHANGED', [story.invalidated.length, new Set(story.invalidated.map((i) => i.token)).size, story.invalidated.every((i) => moverIds.has(i.candidateId) && i.version === 1 && i.reason === 'SEAT_CHANGED' && i.token === tokenV1.get(i.candidateId))], [k, k, true]);
  const sum = await cardSummary(ctx);
  ctx.eq('card counts: N issued (one live card per candidate), k replaced, none queued or withdrawn', [sum.cards.ISSUED, sum.cards.SUPERSEDED, sum.cards.QUEUED, sum.cards.WITHDRAWN], [n, k, 0, 0]);
  const rm = await until('the lookup read model has projected every reissue', async () => {
    const r = await readModelStatus(ctx);
    return r.projections.cardVersions.byStatus.VALID === n && r.projections.cardsCurrent.byState.ISSUED === n ? r : false;
  }, { timeoutMs: Math.max(120_000, k * 200), everyMs: 1000 });
  ctx.eq('lookup read model: N tokens VALID and k SUPERSEDED (the replaced cards are not valid anywhere)', [rm.projections.cardVersions.byStatus.VALID, rm.projections.cardVersions.byStatus.SUPERSEDED ?? 0], [n, k]);

  const clients = await mintCandidates(ctx, [...moverIds, ...sampleOthers.map((s) => s.candidateId)]);
  const pdfSample = new Set(sampleSpread(affected, ctx.pick({ tiny: 40, small: 60, medium: 80, large: 100, full: 120 })).map((s) => s.candidateId));
  const rows = await ctx.step(`each of the ${k} movers: old QR invalid, new QR valid and naming the new centre, the new card matches the new seat, the PDF downloads`, () =>
    mapPool(affected, 16, async (s) => {
      const next = afterBy.get(s.candidateId)!;
      const h = await cardHistory(ctx, s.candidateId);
      const [v1, v2] = [h.versions.find((v) => v.version === 1), h.versions.find((v) => v.version === 2)];
      const [oldCheck, newCheck] = await Promise.all([verifyToken(ctx, tokenV1.get(s.candidateId)!), v2 ? verifyToken(ctx, v2.token) : Promise.resolve(undefined)]);
      const dl = pdfSample.has(s.candidateId) ? await clients.get(s.candidateId)!.getBytes(`${root}/cards/me/download`) : undefined;
      return { id: s.candidateId, h, v1, v2, oldCheck, newCheck, next, dl };
    }),
  );
  const centreOf = new Map(centresAfter.map((c) => [c.centreId, c]));
  const shiftOf = new Map(world.exam.shifts.map((sh) => [sh.id, sh]));
  const bad = (pred: (r: (typeof rows)[number]) => boolean) => rows.filter((r) => !pred(r)).slice(0, 3);
  ctx.check('each mover has exactly two cards: v1 SUPERSEDED (SEAT_CHANGED, the original token) and v2 ISSUED, live', bad((r) => r.h.versions.length === 2 && r.v1?.status === 'SUPERSEDED' && r.v1.reason === 'SEAT_CHANGED' && r.v1.token === tokenV1.get(r.id) && r.v2?.status === 'ISSUED' && r.h.liveVersion === 2).length === 0, bad((r) => r.h.versions.length === 2 && r.v2?.status === 'ISSUED').map((r) => r.h.versions));
  ctx.check('the OLD tokens verify as INVALID through the public endpoint (status SUPERSEDED), never as VALID', bad((r) => r.oldCheck.valid === false && r.oldCheck.status === 'SUPERSEDED').length === 0, bad((r) => r.oldCheck.valid === false).map((r) => r.oldCheck));
  ctx.check('the NEW tokens verify as VALID (version 2) and name the NEW centre and shift', bad((r) => r.newCheck?.valid === true && r.newCheck.status === 'VALID' && r.newCheck.cardVersion === 2 && r.newCheck.centre?.name === centreOf.get(r.next.centreId)?.name && r.newCheck.shift?.date === shiftOf.get(r.next.shift)?.date).length === 0, bad((r) => r.newCheck?.valid === true).map((r) => [r.newCheck, centreOf.get(r.next.centreId)?.name]));
  ctx.check('the new card was made for the new seat: centre, shift, seat, accessibility flags and assignment version equal the allocation service\'s', bad((r) => r.v2?.seat.centreId === r.next.centreId && r.v2.seat.shift === r.next.shift && r.v2.seat.seatNo === r.next.seatNo && r.v2.seat.ground === r.next.ground && r.v2.seat.scribe === r.next.scribe && r.v2.seat.assignmentVersion === r.next.assignmentVersion).length === 0, bad((r) => r.v2?.seat.centreId === r.next.centreId).map((r) => [r.v2?.seat, r.next]));
  ctx.check('the replacement PDFs exist in object storage and download (200, %PDF, recorded size, ETag = the new token)', bad((r) => !r.dl || (r.dl.status === 200 && r.dl.bytes.subarray(0, 5).toString('latin1') === '%PDF-' && r.dl.bytes.length === r.v2?.sizeBytes && r.dl.headers.get('etag') === `"${r.v2.token}"`)).length === 0, bad((r) => !r.dl || r.dl.status === 200).map((r) => [r.dl?.status, r.dl?.bytes.length, r.v2?.sizeBytes]));

  const untouched = await mapPool(sampleOthers, 16, async (s) => {
    const h = await cardHistory(ctx, s.candidateId);
    const check = await verifyToken(ctx, tokenV1.get(s.candidateId)!);
    return h.versions.length === 1 && h.versions[0]!.status === 'ISSUED' && h.versions[0]!.token === tokenV1.get(s.candidateId) && h.versions[0]!.seat.centreId === s.centreId && check.valid === true && check.cardVersion === 1;
  });
  ctx.check(`${sampleOthers.length} sampled candidates of other centres: still one ISSUED v1 card, the same token, its QR still VALID`, untouched.every(Boolean), untouched.filter((u) => !u).length);

  /* ---------------------------------------------------------------- notifications: each mover told exactly once */
  const everyone = [...affected, ...sampleOthers];
  const phones = new Map<string, string>();
  await mapPool(everyone, 16, async (s) => void phones.set(s.candidateId, (await clients.get(s.candidateId)!.get(`${root}/applications/me`)).body.profile.phone as string));
  const settled = await ctx.step(`every mover is told: one notice each, delivered on SMS (or WhatsApp after a silent drop); the others hear nothing`, () =>
    settleNotices(ctx, affected.map((s) => ({ id: s.candidateId, client: clients.get(s.candidateId)!, phone: phones.get(s.candidateId)! })), 2),
  );
  ctx.log(`notices settled in ${settled.seconds}s with ${settled.jumps} clock jump(s) for silent drops`);

  const truth = await ctx.step('vendor ground truth: what was REALLY delivered to each phone', () =>
    mapPool(everyone, 12, async (s) => {
      const nid2 = cardNoticeId(s.candidateId, 2);
      const nid1 = cardNoticeId(s.candidateId, 1);
      const [sms, wa, inbox] = await Promise.all([vendorDelivered(ctx, 'sms-vendor', phones.get(s.candidateId)!), vendorDelivered(ctx, 'whatsapp-vendor', phones.get(s.candidateId)!), inboxOf(clients.get(s.candidateId)!, examId)]);
      const mine = (refs: string[], ch: string) => refs.filter((r) => r === `${nid2}:${ch}` || r === `${nid1}:${ch}`).length;
      return { id: s.candidateId, mover: moverIds.has(s.candidateId), sms: mine(sms, 'SMS'), wa: mine(wa, 'WHATSAPP'), inbox, nid2 };
    }),
  );
  const movers = truth.filter((t) => t.mover);
  const bystanders = truth.filter((t) => !t.mover);
  const noticeOf = (t: (typeof truth)[number]) => t.inbox.filter((x) => x.kind === 'CARD_REISSUED')[0]!;
  const rowOf = (t: (typeof truth)[number], channel: 'SMS' | 'WHATSAPP') => noticeOf(t).channels.filter((c) => c.channel === channel);
  ctx.check(`each of the ${k} movers has exactly ONE card notice in their inbox (and nothing else), REACHED`, movers.every((t) => t.inbox.length === 1 && noticeOf(t).id === t.nid2 && noticeOf(t).state === 'REACHED'), movers.filter((t) => t.inbox.length !== 1).slice(0, 3).map((t) => t.inbox));
  ctx.check('no channel was used twice for the same notice (at most one SMS and one WhatsApp attempt)', movers.every((t) => rowOf(t, 'SMS').length <= 1 && rowOf(t, 'WHATSAPP').length <= 1), movers.slice(0, 3).map((t) => noticeOf(t).channels));
  ctx.check('GROUND TRUTH: no vendor delivered the message to anybody twice, and every mover was reached on the channel the platform says', movers.every((t) => t.sms <= 1 && t.wa <= 1 && ({ SMS: t.sms === 1, WHATSAPP: t.wa === 1, INAPP: true } as Record<string, boolean>)[String(noticeOf(t).reachedChannel)] === true), movers.slice(0, 4).map((t) => [t.sms, t.wa, noticeOf(t).reachedChannel]));
  // a delivered SMS whose receipt never reached the platform is, by design (D9), re-sent on WhatsApp: counted, never hidden; a second message after a receipt WAS received is a bug
  const doubled = movers.filter((t) => t.sms + t.wa > 1);
  const unexplained = doubled.filter((t) => !(t.sms === 1 && t.wa === 1 && rowOf(t, 'SMS')[0]?.state === 'NO_RECEIPT'));
  ctx.check(`GROUND TRUTH: each mover got the message once across both channels; ${doubled.length} of ${k} got it twice (SMS delivered, its receipt never arrived, so it was re-sent on WhatsApp: the documented trade-off); none for any other reason`, unexplained.length === 0, unexplained.slice(0, 4).map((t) => [t.sms, t.wa, noticeOf(t).channels]));
  ctx.log(`vendor ground truth: ${movers.filter((t) => t.sms === 1 && t.wa === 0).length} movers reached on SMS, ${movers.filter((t) => t.sms === 0 && t.wa === 1).length} on WhatsApp after a silent SMS drop, ${doubled.length} on both (lost SMS receipt)`);
  ctx.check(`${bystanders.length} sampled candidates of other centres received nothing: no notice, no message`, bystanders.every((t) => t.inbox.length === 0 && t.sms === 0 && t.wa === 0), bystanders.filter((t) => t.inbox.length > 0 || t.sms + t.wa > 0).slice(0, 3));
  const notes = (await adm(ctx).get(`${root}/notifications/summary`)).body.notifications.byKind as Record<string, Record<string, number>>;
  ctx.eq('the whole exam has exactly k notices, all card re-issue notices, all reached', [Object.keys(notes), notes.CARD_REISSUED, Object.values(notes.CARD_REISSUED ?? {}).reduce((a, b) => a + b, 0)], [['CARD_REISSUED'], { REACHED: k }, k]);
}

/* ================================================================================================ 3b: random sequences */

interface Board {
  seats: AssignmentRecord[];
  centres: CentreRecord[];
  applicants: ApplicantRecord[];
  unseated: string[];
}

const boardOf = async (ctx: ScenarioCtx): Promise<Board> => {
  const [seats, centres, applicants, unseated] = await Promise.all([exportAssignments(ctx), exportCentres(ctx), exportApplicants(ctx), exportUnallocated(ctx)]);
  return { seats, centres, applicants, unseated };
};

/**
 * 3b. Invariants 2 and 3 under RANDOM action sequences: a seeded random walk over the operations an operator really performs, judged
 * after every single step by the independent oracle. The actions and their order are a pure function of the scenario seed (a failing
 * run is replayed with the same --seed; the trace is printed with the failure).
 */
async function randomSequences(ctx: ScenarioCtx): Promise<void> {
  const n0 = ctx.pick({ tiny: 80, small: 240, medium: 1200, large: 5000, full: 20_000 });
  const steps = ctx.pick({ tiny: 8, small: 12, medium: 16, large: 20, full: 24 });
  const twin = { ...ctx, examId: `${ctx.examId}-r` } as ScenarioCtx;
  const root = `/api/v1/exams/${twin.examId}`;
  const rng = new Rng(`${ctx.seed}:3b`);
  const trace: string[] = [];
  const failures: Array<{ step: number; action: string; what: string; detail: unknown }> = [];
  const verdict = (step: number, action: string, what: string, ok: boolean, detail?: unknown): void => {
    if (!ok) failures.push({ step, action, what, detail });
  };

  const first = await ctx.step(`3b: a fresh exam with ${n0} applicants (8% with a need), centres for 1.35 x as many, one FULL allocation`, async () => {
    await createExam(twin);
    await seedApplicants(twin, n0, { needsRate: 0.08 });
    await generateCentres(twin, { centres: ctx.pick({ tiny: 6, small: 10, medium: 20, large: 40, full: 60 }), targetCandidates: Math.ceil(n0 * 1.35) });
    return runAllocation(twin, { expectApplicants: n0 });
  });
  const shifts = examOf(twin).shiftIds;
  let board = await boardOf(twin);
  const startAudit = auditAllocation({ applicants: board.applicants.map(toOracleApplicant), centres: board.centres.map(toOracleCentre), shifts, seats: board.seats.map(toOracleSeat), reportedUnseated: board.unseated });
  ctx.check('3b: the starting allocation passes the oracle (including the independent replay)', startAudit.ok && first.state === 'COMPLETED', startAudit.violations);

  const counts: Record<string, number> = {};
  for (let i = 1; i <= steps; i++) {
    const activeCentres = board.centres.filter((c) => c.status === 'ACTIVE');
    const roll = rng.next();
    let kind = roll < 0.28 ? 'cancel' : roll < 0.48 ? 'topup' : roll < 0.6 ? 'grow' : roll < 0.68 ? 'ground' : roll < 0.76 ? 'shrink' : roll < 0.88 ? 'rerun' : 'replace';
    if (kind === 'cancel' && activeCentres.length < 3) kind = 'grow';
    counts[kind] = (counts[kind] ?? 0) + 1;
    const before = board;
    const beforeSeats = before.seats.map(toOracleSeat);
    const unseatedBefore = new Set(before.unseated);
    let label = kind;
    let allow: { mayMove?: (id: string) => boolean; maySeat?: (id: string) => boolean; mayLose?: (id: string) => boolean } = {};
    let freshFull = false;

    if (kind === 'cancel') {
      const centre = rng.pick(activeCentres);
      const occupants = new Set(before.seats.filter((s) => s.centreId === centre.centreId).map((s) => s.candidateId));
      label = `cancel ${centre.centreId} (${occupants.size} candidates)`;
      const path = `${root}/allocation/centres/${encodeURIComponent(centre.centreId)}/cancel`;
      const started = await adm(twin).post(path, { reason: `random sequence step ${i}` });
      const again = await adm(twin).post(path, { reason: `random sequence step ${i}` });
      verdict(i, label, 'a repeated cancellation returns the same operation', again.body.operationId === started.body.operationId && again.body.created === false, [started.body, again.body]);
      const op = await until(`step ${i}: cancellation completes`, async () => {
        const o = (await adm(twin).get(`${root}/allocation/operations/${started.body.operationId}`)).body;
        return o.state === 'COMPLETED' || o.state === 'FAILED' ? o : false;
      }, { timeoutMs: 180_000, everyMs: 400 });
      verdict(i, label, 'the operation completed', op.state === 'COMPLETED', op.error);
      verdict(i, label, 'affected = occupants and moved + unplaced = affected', op.affected === occupants.size && op.moved + op.unplaced === occupants.size, op);
      allow = { mayMove: (id) => occupants.has(id), mayLose: (id) => occupants.has(id) };
      const revive = await adm(twin).put(`${root}/allocation/centres`, { centres: [{ centreId: centre.centreId, name: centre.name, district: centre.district, address: centre.address ?? '', seatsPerShift: centre.seatsPerShift + 5, groundSeats: centre.groundSeats, scribeSlots: centre.scribeSlots }] }, { ok: [409, 422] });
      verdict(i, label, 'a cancelled centre cannot be revived or changed by an upsert (409)', revive.status === 409, revive.body);
    } else if (kind === 'topup') {
      const extra = rng.int(2, Math.max(3, Math.floor(n0 * 0.08)));
      label = `top-up with ${extra} late applicants`;
      const late = await seedApplicants(twin, extra, { needsRate: 0.12 });
      const lateIds = new Set(late.ids());
      const run = await runAllocation(twin, { kind: 'TOPUP' });
      verdict(i, label, 'the top-up completed', run.state === 'COMPLETED', run.raw);
      allow = { maySeat: (id) => lateIds.has(id) || unseatedBefore.has(id) };
    } else if (kind === 'grow') {
      const centre = rng.pick(activeCentres);
      const more = rng.int(1, Math.max(2, Math.ceil(centre.seatsPerShift / 2)));
      label = `grow ${centre.centreId}: +${more} seats and +1 scribe unit per shift, then top-up`;
      const put = await adm(twin).put(`${root}/allocation/centres`, { centres: [{ centreId: centre.centreId, name: centre.name, district: centre.district, address: centre.address ?? '', seatsPerShift: centre.seatsPerShift + more, groundSeats: centre.groundSeats, scribeSlots: centre.scribeSlots + 1 }] }, { ok: [409, 422] });
      verdict(i, label, 'growing a centre (more seats, one more scribe unit) is always accepted', put.status === 200, put.body);
      const run = await runAllocation(twin, { kind: 'TOPUP' });
      verdict(i, label, 'the top-up completed', run.state === 'COMPLETED', run.raw);
      allow = { maySeat: (id) => unseatedBefore.has(id) };
    } else if (kind === 'ground') {
      // one more ground-floor seat turns seat number groundSeats + 1 into a ground seat: refused (409) exactly when somebody sits on it, because an occupied seat may not switch floors
      const centre = rng.pick(activeCentres);
      const taken = before.seats.some((s) => s.centreId === centre.centreId && s.seatNo === centre.groundSeats + 1);
      label = `add a ground-floor seat to ${centre.centreId} (seat ${centre.groundSeats + 1} is ${taken ? 'occupied: must be refused' : 'free: must be accepted'})`;
      const put = await adm(twin).put(`${root}/allocation/centres`, { centres: [{ centreId: centre.centreId, name: centre.name, district: centre.district, address: centre.address ?? '', seatsPerShift: centre.seatsPerShift + 1, groundSeats: centre.groundSeats + 1, scribeSlots: centre.scribeSlots }] }, { ok: [409] });
      verdict(i, label, taken ? 'refused with 409 CAPACITY_BELOW_ASSIGNED, nothing changes' : 'accepted', taken ? put.status === 409 && put.body?.error?.code === 'CAPACITY_BELOW_ASSIGNED' : put.status === 200, put.body);
      if (!taken && put.status === 200) {
        const run = await runAllocation(twin, { kind: 'TOPUP' });
        verdict(i, label, 'the top-up completed', run.state === 'COMPLETED', run.raw);
        allow = { maySeat: (id) => unseatedBefore.has(id) };
      }
    } else if (kind === 'shrink') {
      const centre = rng.pick(activeCentres);
      const used = Math.max(0, ...centre.shifts.map((s) => s.assigned));
      label = `shrink ${centre.centreId} below its ${used} assigned seats (must be refused)`;
      if (used >= 2) {
        const put = await adm(twin).put(`${root}/allocation/centres`, { centres: [{ centreId: centre.centreId, name: centre.name, district: centre.district, address: centre.address ?? '', seatsPerShift: used - 1, groundSeats: Math.min(centre.groundSeats, used - 1), scribeSlots: Math.min(centre.scribeSlots, used - 1) }] }, { ok: [409, 422] });
        verdict(i, label, 'a capacity below the assigned seats is refused (409 CAPACITY_BELOW_ASSIGNED)', put.status === 409 && put.body?.error?.code === 'CAPACITY_BELOW_ASSIGNED', put.body);
      }
    } else if (kind === 'rerun') {
      label = 'FULL rerun on the current data, without replace';
      const run = await runAllocation(twin, { kind: 'FULL', seed: 'ssrb', allowFailure: true });
      verdict(i, label, 'the rerun either changes nothing (UNCHANGED) or is refused as a reshuffle (ALLOCATION_WOULD_CHANGE)', run.outcome === 'UNCHANGED' || (run.state === 'FAILED' && run.error !== null && JSON.stringify(run.error).includes('ALLOCATION_WOULD_CHANGE')), run.raw);
    } else {
      label = 'FULL rerun WITH replace (a deliberate reshuffle), twice';
      const run = await runAllocation(twin, { kind: 'FULL', seed: 'ssrb', replace: true });
      verdict(i, label, 'the replacing run completed', run.state === 'COMPLETED', run.raw);
      const second = await runAllocation(twin, { kind: 'FULL', seed: 'ssrb', replace: true });
      verdict(i, label, 'the same run again is UNCHANGED with identical digests (invariant 3)', second.outcome === 'UNCHANGED' && second.inputDigest === run.inputDigest && second.outputDigest === run.outputDigest, [run.outputDigest, second.outputDigest, second.outcome]);
      allow = { mayMove: () => true, maySeat: () => true, mayLose: () => true };
      freshFull = true;
    }
    trace.push(`${i}. ${label}`);

    board = await boardOf(twin);
    const diff = diffSeats({ before: beforeSeats, after: board.seats.map(toOracleSeat), ...allow });
    verdict(i, label, 'nobody moved, lost a seat or got one unless the operation was allowed to touch them', diff.ok, diff.violations);
    const audit = auditAllocation({ applicants: board.applicants.map(toOracleApplicant), centres: board.centres.map(toOracleCentre), shifts, seats: board.seats.map(toOracleSeat), reportedUnseated: board.unseated, replayGeneral: freshFull });
    verdict(i, label, 'oracle: capacity, one seat each, accessibility, maximality' + (freshFull ? ', fairness and the independent replay' : ''), audit.ok, audit.violations);
    if (freshFull) {
      const digest = (await adm(twin).get(`${root}/allocation/assignments/digest`)).body as { count: number; digest: string };
      verdict(i, label, 'the service digest equals the digest recomputed from the exported seats', digest.digest === assignmentsDigest(board.seats) && digest.count === board.seats.length, digest);
    }
  }

  ctx.check(`3b: ${steps} random steps (${Object.entries(counts).map(([a, c]) => `${c} ${a}`).join(', ')}): the board was valid after every one and nobody moved who was not allowed to`, failures.length === 0, { failures: failures.slice(0, 4), trace });
  ctx.log(`3b trace (seed ${ctx.seed}): ${trace.join(' | ')}`);

  await ctx.step('3b: the stored FULL run still reproduces its digests (same input, same output) after all that', async () => {
    const verify = (await adm(twin).post(`${root}/allocation/runs/${first.runId}/verify`, {}, { timeoutMs: 600_000 })).body;
    ctx.check('3b: verify of the first FULL run: identical', verify.identical === true, verify);
    const inv = await waitForInvariants(twin.stack, twin.examId);
    ctx.check('3b: every service invariant holds for the random-sequence exam', inv.ok, { failed: inv.failed, unreachable: inv.unreachable });
  });
}
