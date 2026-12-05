/**
 * Scenario 9 - many objections are filed and paid for; upheld ones are refunded exactly once.
 *
 * Purpose
 *   "Objections to the answer key cost ₹100 per question, refunded if the objection is upheld, exactly once." (Finance) and invariant 1: an
 *   upheld objection is refunded exactly once, under any concurrency, retry, restart or reordering. Money is integer paise, to the paisa.
 *
 * What is done
 *   Candidates (seated through the real allocation) file objections to questions of their own paper (4 per candidate on average), pay for each batch
 *   (N questions = N x ₹100, one payment) at the simulated bank, and the objections become FILED when the payment is captured. Then the key experts
 *   publish a REVISED key that changes the answer of some of the contested questions, accepts a second answer for some and drops some; the keys service
 *   decides every FILED objection in that same step (rule D4: upheld iff the contested question's key entry changed) and payments refunds the upheld
 *   ones ₹100 each. A fifth of the candidates are slow payers: their objections are filed and their orders created before the revision, but their money
 *   only reaches the bank WHILE the revised key is being published (each of their batches is decided exactly once: by the publication if their money
 *   had landed, otherwise by their own payment, against the newest key at once).
 *
 * Injected faults
 *   - payment gateway simulator: EVERY callback (payment captured, refund processed) is delivered twice with the same event id, the second copy an
 *     hour later (we move the exam clock to deliver it); the first 3 refund calls time out after the gateway issued the refund, the next 3 answer 503;
 *   - chaos: the payments worker is SIGKILLed while the decisions are processed - after the effects of a message committed and before it was
 *     acknowledged (redelivery), before the next message started, and at a random moment - up to 3 times (the supervisor / docker restarts it);
 *   - the decision is asked for again (POST objections/decide) and reconciliation is forced twice after everything settled;
 *   - a candidate double-clicks "pay" (a second request with another Idempotency-Key), re-sends the filing request, and objects again to a question
 *     already objected to (one objection per question: refused, nothing created).
 *
 * Checked (independent oracle: the objections the scenario filed, the key diff, ₹100/question; the gateway simulator's `_stats` as ground truth)
 *   fee per batch = questions x ₹100 and charged once (one CHARGE per batch, one capture per receipt at the bank); the decisions equal the oracle's
 *   (exactly the objections on changed questions are upheld); every upheld objection has exactly ONE refund of ₹10,000 paise in the ledger, at the
 *   bank (issued once per refund reference, however many calls it took), in the history (`payment.refunded` once per reference) and in the
 *   candidate's own view; rejected ones none; every objection was decided exactly once (`objection.decided`); the money reconciles to the paisa:
 *   ledger charges - ledger refunds = bank captures - bank refunds, and unchanged after the late duplicate callbacks, the re-decision and the forced reconciliation.
 *
 * Invariants covered: 1. Platform checks: PAY-1..5, KEYS-1..5.
 * Scale (objections / candidates): tiny 90/23 | small 600/150 | medium 3,000/750 | large 6,000/1,500 | full 12,000/3,000 (the brief's 12,000).
 */
import { sleep, uuid } from '@ph/kernel';
import type { Scenario } from '../lib/runner';
import { until } from '../lib/http';
import type { Http } from '../lib/http';
import {
  KillProbe,
  createWorld,
  examNow,
  ledgerEvents,
  candidateTokensOf,
  patient,
  publishFirstKey,
  randomKey,
  rate,
  tryReq,
} from '../lib/scanworld';
import type { KeyChange, World } from '../lib/scanworld';
import { advanceExamClock, crashAfterMessages, mapPool, setSim } from '../lib/world';

const FEE = 10_000; // paise per question
const worker = 'payments-worker';

interface Filing {
  candidateId: string;
  rollNo: string;
  shift: number;
  questions: Array<{ q: number; claimed: string }>;
  batchId?: string;
  amountPaise?: number;
  intentId?: string;
  orderId?: string;
}

interface ObjectionRow {
  objectionId: string;
  batchId: string;
  candidateId: string;
  shift: number;
  q: number;
  claimed: string;
  status: string;
  decidedInVersion: number | null;
  note: string | null;
}

async function listObjections(w: World): Promise<ObjectionRow[]> {
  const out: ObjectionRow[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = (await patient(() => w.staff.keyExpert.get(`/api/v1/exams/${w.examId}/objections`, { query: { limit: 500, cursor } }))).body as { items: ObjectionRow[]; nextCursor: string | null };
    out.push(...r.items);
    if (!r.nextCursor) return out;
    cursor = r.nextCursor;
  }
}

interface LedgerLine {
  candidateId: string;
  intentId: string | null;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  amountPaise: number;
  ref: string;
  purpose: string;
  refId: string | null;
  reason: string | null;
}

async function ledger(w: World, kind: 'CHARGE' | 'REFUND'): Promise<LedgerLine[]> {
  const out: LedgerLine[] = [];
  let cursor: number | undefined;
  for (;;) {
    const r = (await patient(() => w.staff.finance.get(`/api/v1/exams/${w.examId}/payments/ledger`, { query: { kind, limit: 1000, cursor } }))).body as { entries: LedgerLine[]; nextCursor: number | null };
    out.push(...r.entries);
    if (r.nextCursor === null || r.nextCursor === undefined) return out;
    cursor = r.nextCursor;
  }
}

interface PaymentsSummary {
  intents: { byPurposeAndStatus: Record<string, Record<string, number>> };
  ledger: { objectionFee: { chargedPaise: number; refundedPaise: number; netPaise: number }; examFee: { chargedPaise: number } };
  refunds: { byStatus: Record<string, { count: number; paise: number }> };
  disputes: { open: number };
  callbacks: { received: number; deliveries: number; duplicateDeliveries: number; unresolvedSuccessClaims: number };
}

const paymentsSummary = async (w: World): Promise<PaymentsSummary> => (await patient(() => w.staff.finance.get(`/api/v1/exams/${w.examId}/payments/summary`))).body as PaymentsSummary;

export const scenario09: Scenario = {
  id: 9,
  slug: 'objections-refunded-exactly-once',
  title: 'Objections are filed and paid for; upheld ones are refunded exactly once, to the paisa',
  invariants: [1],
  level: 'strong',
  async run(ctx) {
    const total = ctx.pick({ tiny: 90, small: 600, medium: 3000, large: 6000, full: 12000 });
    const objectors = Math.ceil(total / 4);
    const w = await createWorld(ctx, { candidates: objectors, waitForScanning: false });
    const exam = `/api/v1/exams/${w.examId}`;
    const sim = w.stack.sim('payment-gateway');
    const key1 = randomKey(ctx.rng, w.shifts);

    /* ------------------------------------------------------------ who objects to what (a pure function of the seed) */
    const counts = new Array<number>(objectors).fill(4);
    for (let m = 0; m < objectors * 2; m++) {
      const from = ctx.rng.int(0, objectors - 1);
      const to = ctx.rng.int(0, objectors - 1);
      if (from !== to && counts[from]! > 1 && counts[to]! < 7) {
        counts[from]!--;
        counts[to]!++;
      }
    }
    let excess = counts.reduce((a, b) => a + b, 0) - total;
    for (let i = 0; excess > 0; i = (i + 1) % objectors) {
      if (counts[i]! > 1) {
        counts[i]!--;
        excess--;
      }
    }
    const filings: Filing[] = w.cands.map((c, i) => {
      const qs = new Set<number>();
      while (qs.size < counts[i]!) qs.add(ctx.rng.int(1, w.questions));
      return { candidateId: c.candidateId, rollNo: c.rollNo, shift: c.shift, questions: [...qs].sort((a, b) => a - b).map((q) => ({ q, claimed: ctx.rng.pick(['A', 'B', 'C', 'D']) })) };
    });
    const nBatches = filings.length;
    const nObjections = filings.reduce((s, f) => s + f.questions.length, 0);
    ctx.eq('the plan has the number of objections the scale asks for', nObjections, total);
    // every fifth candidate is slow to pay: their objections are filed (and the order is created) now, but the money only reaches the bank while the revised key is being published
    const isLate = (i: number): boolean => i % 5 === 4;
    const late = filings.filter((_, i) => isLate(i));
    const nLateObjections = late.reduce((s, f) => s + f.questions.length, 0);
    const nEarlyObjections = nObjections - nLateObjections;

    await ctx.step('publish the provisional key with an objection window', async () => {
      const deadline = new Date((await examNow(w)) + 7 * 86_400_000).toISOString();
      await publishFirstKey(w, key1, { objectionDeadline: deadline });
    });

    // the simulated bank delivers every callback twice (the copy an hour later) and refunds are unreliable for a while
    await setSim(ctx, 'payment-gateway', { callbacksPerCapture: 2, duplicateDelaySec: 3600 });
    const tokens = await candidateTokensOf(w, w.cands.map((c) => c.candidateId));
    const http = (f: Filing): Http => tokens.get(f.candidateId)!;

    /* ------------------------------------------------------------ file and pay */
    const t0 = Date.now();
    const clicks = { pending202: 0, retried: 0 };
    let duplicateRefusal: { status: number; code?: string } | undefined;
    await ctx.step(`${nBatches} candidates file ${nObjections} objections (₹100 each) and pay at the bank`, async () => {
      await mapPool(filings, 16, async (f, i) => {
        // 1. file (the keys service learns the seat from an event: a moment of "no seat on record" is normal)
        let filed: { status: number; body: any } | undefined;
        for (let attempt = 0; attempt < 120; attempt++) {
          filed = await tryReq(() => http(f).post(`${exam}/objections`, { questions: f.questions.map((x) => ({ q: x.q, claimed: x.claimed, reason: `my answer ${x.claimed} is right for Q${x.q}` })) }));
          if (filed.status === 201 || filed.status === 200) break;
          if (filed.status === 422 && filed.body?.error?.code === 'NO_SEAT_ASSIGNMENT') clicks.retried++;
          else if (filed.status < 500 && filed.status !== 429) throw new Error(`filing for ${f.rollNo} refused: ${filed.status} ${JSON.stringify(filed.body)}`);
          await sleep(500);
        }
        if (!filed || (filed.status !== 201 && filed.status !== 200)) throw new Error(`filing for ${f.rollNo} did not go through: ${JSON.stringify(filed?.body)}`);
        f.batchId = filed.body.batchId as string;
        f.amountPaise = filed.body.amountPaise as number;
        if (f.amountPaise !== f.questions.length * FEE) throw new Error(`batch of ${f.questions.length} questions costs ${f.amountPaise}, not ${f.questions.length * FEE}`);
        if (i < 3) {
          // the candidate's request was lost: the same request again returns the same batch (replay), it never creates a second one
          const again = await http(f).post(`${exam}/objections`, { questions: f.questions.map((x) => ({ q: x.q, claimed: x.claimed, reason: `my answer ${x.claimed} is right for Q${x.q}` })) });
          if (again.body.batchId !== f.batchId) throw new Error('re-sending the filing created another batch');
        }
        if (i === 0) {
          // one objection per question: the same question again, even with another claimed answer, is refused and creates nothing (nobody pays twice for one question)
          const q0 = f.questions[0]!;
          const dup = await tryReq(() => http(f).post(`${exam}/objections`, { questions: [{ q: q0.q, claimed: q0.claimed === 'A' ? 'B' : 'A', reason: 'I changed my mind' }] }));
          duplicateRefusal = { status: dup.status, code: dup.body?.error?.code };
        }
        // 2. pay: create the order
        let intent: { id: string; status: string; amountPaise: number; orderId: string | null } | undefined;
        for (let attempt = 0; attempt < 120 && !intent; attempt++) {
          const r = await http(f).post(`${exam}/payments/objection-fee`, { batchId: f.batchId }, { headers: { 'idempotency-key': uuid() }, ok: [202, 404, 409, 429, 500, 502, 503, 504] });
          if (r.status === 200 || r.status === 201 || r.status === 202) {
            if (r.status === 202) clicks.pending202++;
            intent = r.body.intent;
          } else await sleep(500); // 404 NO_OBLIGATION (the event is on its way), 429, 5xx
        }
        if (!intent) throw new Error(`no payment intent for ${f.rollNo}`);
        if (intent.amountPaise !== f.amountPaise) throw new Error(`intent amount ${intent.amountPaise} != batch ${f.amountPaise}`);
        f.intentId = intent.id;
        if (!intent.orderId) {
          const found = await until(`order of ${f.rollNo}`, async () => {
            const me = (await http(f).get(`${exam}/payments/me`)).body as { intents: Array<{ id: string; orderId: string | null }> };
            return me.intents.find((x) => x.id === f.intentId && x.orderId);
          }, { timeoutMs: 120_000, everyMs: 500 });
          intent.orderId = found.orderId;
        }
        f.orderId = intent.orderId!;
        if (i < 3) {
          // double-click: another request with another Idempotency-Key is the same payment
          const dbl = await http(f).post(`${exam}/payments/objection-fee`, { batchId: f.batchId }, { headers: { 'idempotency-key': uuid() }, ok: [202] });
          if (dbl.body.intent.id !== f.intentId) throw new Error('a second click created another payment');
        }
        if (isLate(i)) return; // stands at the payment page: pays later
        // 3. at the bank
        const paid = await patient(() => sim.post(`/v1/orders/${f.orderId}/pay`, { outcome: 'success' }));
        if ((paid as { status?: string }).status === 'FAILED') throw new Error(`the bank refused ${f.orderId}`);
      });
    });

    await ctx.step('every payment made so far is captured and its objections are FILED; the slow payers\' objections wait for their money', async () => {
      const waited = await until(`${nEarlyObjections} objections FILED`, async () => {
        const r = (await patient(() => w.staff.keyExpert.get(`${exam}/objections/summary`))).body as { byStatus: Record<string, number>; batches: Array<{ status: string; batches: number; amountPaise: number }> };
        if (r.byStatus.FILED === nEarlyObjections) return { r };
        // the bank is a shared simulator: if somebody else's scenario makes its callback and its status query disagree, the platform (rightly) parks the payments
        // as DISPUTED for finance instead of capturing them, and nothing here can ever be FILED: say so instead of waiting for the timeout
        const p = await paymentsSummary(w);
        return p.disputes.open > 0 ? { disputed: p.disputes.open } : undefined;
      }, { timeoutMs: 900_000, everyMs: 1000 });
      if ('disputed' in waited) throw new Error(`${waited.disputed} payment(s) are DISPUTED (a callback said paid, the status query said otherwise): the payment-gateway simulator is being used by another scenario with its statusDisagree switch on; run this scenario on its own`);
      const s = waited.r;
      const filedMs = Date.now() - t0;
      ctx.log(`objections: ${nObjections} filed, ${nEarlyObjections} of them paid (${nBatches - late.length} payments) in ${(filedMs / 1000).toFixed(1)}s = ${rate(nBatches - late.length, filedMs)} payments/s, ${rate(nEarlyObjections, filedMs)} objections/s (${clicks.pending202} pending-verification answers, ${clicks.retried} waits for the seat event)`);
      const paid = s.batches.find((b) => b.status === 'PAID');
      ctx.eq('the paid batches are PAID for exactly questions x ₹100; the slow payers\' objections are still awaiting payment', [s.byStatus.AWAITING_PAYMENT ?? 0, paid?.batches ?? 0, paid?.amountPaise ?? 0], [nLateObjections, nBatches - late.length, nEarlyObjections * FEE]);
      const p = await paymentsSummary(w);
      ctx.eq('payments: one captured payment per paid batch, none failed or disputed, ₹100 per question charged, nothing refunded yet', [p.intents.byPurposeAndStatus.OBJECTION_FEE?.CAPTURED, p.ledger.objectionFee.chargedPaise, p.ledger.objectionFee.refundedPaise, p.disputes.open], [nBatches - late.length, nEarlyObjections * FEE, 0, 0]);
    });

    /* ------------------------------------------------------------ the revised key */
    const all1 = await listObjections(w);
    ctx.eq('the keys service holds every objection exactly once', [all1.length, new Set(all1.map((o) => o.objectionId)).size], [nObjections, nObjections]);
    ctx.check('one objection per question: objecting again to a question already objected to was refused (409 DUPLICATE_OBJECTION) and created nothing', duplicateRefusal?.status === 409 && duplicateRefusal.code === 'DUPLICATE_OBJECTION', duplicateRefusal);
    const contested = new Map<string, number>();
    for (const f of filings) for (const x of f.questions) contested.set(`${f.shift}:${x.q}`, (contested.get(`${f.shift}:${x.q}`) ?? 0) + 1);
    const ranked = [...contested.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const nChange = Math.max(3, Math.min(60, Math.round(ranked.length * 0.1)));
    const picked = ctx.rng.shuffle(ranked.slice(0, nChange * 2)).slice(0, nChange).map(([k]) => k);
    // two changes nobody objected to: they upheld nothing
    const uncontested: string[] = [];
    while (uncontested.length < 2) {
      const k = `${ctx.rng.pick(w.shifts)}:${ctx.rng.int(1, w.questions)}`;
      if (!contested.has(k) && !uncontested.includes(k)) uncontested.push(k);
    }
    const changed = new Set<string>(picked);
    const changes: KeyChange[] = [...picked, ...uncontested].map((k, i) => {
      const [shift, q] = k.split(':').map(Number) as [number, number];
      const entry = key1[shift]![q - 1]!;
      const other = ['A', 'B', 'C', 'D'].filter((o) => !entry.includes(o));
      if (i % 3 === 0) return { shift, q, answers: ctx.rng.pick(other) };
      if (i % 3 === 1) return { shift, q, answers: [...entry, ctx.rng.pick(other)].sort().join('') };
      return { shift, q, drop: true };
    });
    const expectedUpheld = nObjections === 0 ? 0 : filings.reduce((s, f) => s + f.questions.filter((x) => changed.has(`${f.shift}:${x.q}`)).length, 0);
    ctx.log(`the revised key changes ${changes.length} questions (${picked.length} contested, ${uncontested.length} nobody objected to); the oracle expects ${expectedUpheld} of ${nObjections} objections upheld`);

    /* ------------------------------------------------------------ decisions, refunds, faults */
    const tRev = Date.now();
    const probe = await KillProbe.start(w, worker);
    const earlyUpheld = filings.filter((_, i) => !isLate(i)).reduce((s, f) => s + f.questions.filter((x) => changed.has(`${f.shift}:${x.q}`)).length, 0);
    const pub = await ctx.step('the slow payers pay while the key experts publish the revised key; unreliable refunds, a worker killed three times', async () => {
      await setSim(ctx, 'payment-gateway', { refundTimeoutCount: 3, refundFailCount: 3, createTimeoutMs: 6000 });
      // the slow payers' money reaches the bank while the key is being revised: each of their batches is decided exactly once, either by the publication
      // (their money had landed) or by their own payment (the keys service then decides it against the newest key at once)
      let paidLate = 0;
      const latePayments = mapPool(late, 6, async (f) => {
        const paid = await patient(() => sim.post(`/v1/orders/${f.orderId}/pay`, { outcome: 'success' }));
        if ((paid as { status?: string }).status === 'FAILED') throw new Error(`the bank refused ${f.orderId}`);
        paidLate++;
      });
      latePayments.catch(() => undefined); // awaited (and so reported) below
      if (late.length > 0) await until('a quarter of the slow payers have paid at the bank', async () => (paidLate >= Math.ceil(late.length / 4) ? true : undefined), { timeoutMs: 300_000, everyMs: 200 });
      const armNext = async (k: number): Promise<void> => {
        if (k === 0) await crashAfterMessages(ctx, worker, 2, 'after-handler');
        else if (k === 1 && expectedUpheld >= 6) await crashAfterMessages(ctx, worker, 3, 'before-handler');
        else if (k === 2 && expectedUpheld >= 12) await w.stack.chaos.call(worker, 'crash-now');
      };
      await armNext(0);
      const r = await patient(() => w.staff.keyExpert.post(`${exam}/keys/versions`, { changes, reason: 'Revised after objections', status: 'REVISED' }));
      const body = r.body as { version: number; decisions: { decided: number; upheld: number; rejected: number } | null };
      let polls = 0;
      let nudges = 0;
      await probe.drive({
        done: async () => {
          // retries (a refund the bank refused, a killed worker) wait on the EXAM clock: tell the system time passes instead of sitting through it
          if (++polls % 12 === 0 && nudges++ < 60) await advanceExamClock(ctx, 30);
          const p = await paymentsSummary(w);
          return (p.refunds.byStatus.PROCESSED?.count ?? 0) === expectedUpheld && !p.refunds.byStatus.PENDING?.count;
        },
        onRestart: armNext,
        timeoutMs: 20 * 60_000,
      });
      await latePayments;
      return body;
    });
    const refundMs = Date.now() - tRev;
    ctx.check(
      'the publication decided every objection that was FILED at that moment (all the paid ones, and those slow payers whose money had already landed), upheld exactly where the oracle says',
      pub.version === 2 &&
        !!pub.decisions &&
        pub.decisions.decided >= nEarlyObjections &&
        pub.decisions.decided <= nObjections &&
        pub.decisions.upheld >= earlyUpheld &&
        pub.decisions.upheld <= expectedUpheld &&
        pub.decisions.decided === pub.decisions.upheld + pub.decisions.rejected,
      { pub, nEarlyObjections, earlyUpheld, expectedUpheld },
    );
    ctx.check('the payments worker really was killed while refunds were processed', probe.kills.length >= 1 || expectedUpheld === 0, { kills: probe.kills });
    ctx.log(`refunds: ${expectedUpheld} upheld objections refunded in ${(refundMs / 1000).toFixed(1)}s = ${rate(expectedUpheld, refundMs)} refunds/s (3 refund calls timed out after being issued, 3 got 503, ${probe.kills.length} worker kill(s)); ${late.length} slow payers paid during the publication (the publication itself decided ${pub.decisions?.decided} of ${nObjections})`);

    await ctx.step('the slow payers\' money is captured once and each of their objections is decided exactly once', async () => {
      const s = await until(`all ${nObjections} objections decided`, async () => {
        const r = (await patient(() => w.staff.keyExpert.get(`${exam}/objections/summary`))).body as { byStatus: Record<string, number> };
        return (r.byStatus.UPHELD ?? 0) + (r.byStatus.REJECTED ?? 0) === nObjections ? r : undefined;
      }, { timeoutMs: 600_000, everyMs: 1000 });
      ctx.eq('nothing is left awaiting payment, filed or undecided', [s.byStatus.AWAITING_PAYMENT ?? 0, s.byStatus.FILED ?? 0], [0, 0]);
      const p = await until('every batch is captured', async () => {
        const x = await paymentsSummary(w);
        return x.intents.byPurposeAndStatus.OBJECTION_FEE?.CAPTURED === nBatches ? x : undefined;
      }, { timeoutMs: 300_000, everyMs: 1000 });
      ctx.eq('payments: one captured payment per batch, none failed or disputed, ₹100 per question charged', [p.intents.byPurposeAndStatus.OBJECTION_FEE, p.ledger.objectionFee.chargedPaise, p.disputes.open], [{ CAPTURED: nBatches }, nObjections * FEE, 0]);
    });

    /* ------------------------------------------------------------ late duplicates, re-decision, forced reconciliation: nothing changes */
    const before = await paymentsSummary(w);
    await ctx.step('an hour later the duplicate callbacks arrive; the decision is asked for again; reconciliation is forced', async () => {
      await advanceExamClock(ctx, 2 * 3600);
      await until('every duplicate callback was delivered', async () => {
        const p = await paymentsSummary(w);
        return p.callbacks.duplicateDeliveries >= p.callbacks.received && p.callbacks.received > 0 ? p : undefined;
      }, { timeoutMs: 180_000, everyMs: 1000 });
      for (let i = 0; i < 2; i++) {
        const again = await patient(() => w.staff.keyExpert.post(`${exam}/objections/decide`, { keyVersion: 2 }));
        ctx.eq(`asking for the decision again (${i + 1}) decides nothing`, [again.body.decided, again.body.upheld], [0, 0]);
        await patient(() => w.staff.finance.post(`${exam}/payments/reconcile`, {}));
      }
      await sleep(3000);
    });
    const after = await paymentsSummary(w);
    ctx.eq('late duplicates, re-decision and reconciliation changed no money (charged, refunded, refund counts)', [after.ledger.objectionFee, after.refunds.byStatus], [before.ledger.objectionFee, before.refunds.byStatus]);

    /* ------------------------------------------------------------ the verdict: every objection, every paisa */
    const objs = await listObjections(w);
    const key = (o: { shift: number; q: number }) => `${o.shift}:${o.q}`;
    const upheld = objs.filter((o) => o.status === 'UPHELD');
    const rejected = objs.filter((o) => o.status === 'REJECTED');
    await ctx.step('decisions equal the oracle: upheld iff the contested question\'s key entry changed', async () => {
      const wrong = objs.filter((o) => (o.status === 'UPHELD') !== changed.has(key(o)));
      ctx.check(`all ${objs.length} objections are decided and each decision matches the key diff`, objs.length === nObjections && upheld.length + rejected.length === nObjections && wrong.length === 0, { wrong: wrong.slice(0, 3), undecided: objs.length - upheld.length - rejected.length });
      ctx.check('every decision names the version and says what happened to the question', objs.every((o) => o.decidedInVersion === 2 && !!o.note && o.note.startsWith(`Q${o.q} `)), objs.slice(0, 2));
      ctx.eq('upheld count equals the oracle', upheld.length, expectedUpheld);
    });

    await ctx.step('every upheld objection has exactly one refund of ₹100 in the ledger; rejected ones none', async () => {
      const charges = await ledger(w, 'CHARGE');
      const refunds = await ledger(w, 'REFUND');
      const byBatch = new Map(filings.map((f) => [f.batchId!, f]));
      ctx.eq('one CHARGE per batch, for the batch amount, no other charge', [charges.length, new Set(charges.map((c) => c.intentId)).size, charges.every((c) => c.purpose === 'OBJECTION_FEE' && c.amountPaise === byBatch.get(c.refId ?? '')?.amountPaise)], [nBatches, nBatches, true]);
      const upheldIds = new Set(upheld.map((o) => o.objectionId));
      const refundOf = new Map<string, LedgerLine[]>();
      for (const r of refunds) (refundOf.get(r.ref) ?? refundOf.set(r.ref, []).get(r.ref)!).push(r);
      ctx.eq('REFUND entries: exactly one per upheld objection, for -₹100, none for rejected ones', [refunds.length, [...upheldIds].every((id) => refundOf.get(`refund:objection:${id}`)?.length === 1), refunds.every((r) => r.amountPaise === -FEE && r.reason === 'OBJECTION_UPHELD' && upheldIds.has(r.ref.replace('refund:objection:', '')))], [expectedUpheld, true, true]);
      ctx.eq('the refunds go to the candidates who objected (per candidate: refunds = upheld objections x ₹100)', (() => {
        const per = new Map<string, number>();
        for (const r of refunds) per.set(r.candidateId, (per.get(r.candidateId) ?? 0) - r.amountPaise);
        const want = new Map<string, number>();
        for (const o of upheld) want.set(o.candidateId, (want.get(o.candidateId) ?? 0) + FEE);
        return [...want].every(([c, v]) => per.get(c) === v) && per.size === want.size;
      })(), true);
      const chargedPaise = charges.reduce((s, c) => s + c.amountPaise, 0);
      const refundedPaise = -refunds.reduce((s, r) => s + r.amountPaise, 0);
      ctx.eq('ledger: charged ₹100 x objections, refunded ₹100 x upheld, net the rest, to the paisa', [chargedPaise, refundedPaise, chargedPaise - refundedPaise], [nObjections * FEE, expectedUpheld * FEE, (nObjections - expectedUpheld) * FEE]);

      // the bank is the ground truth of money that really moved
      const stats = (await sim.stats()) as { receipts: Record<string, { captures: number; capturedPaise: number; refundedPaise: number }>; refunds: Record<string, { amountPaise: number; issued: number; calls: number }> };
      const mine = filings.map((f) => stats.receipts[f.intentId!]);
      ctx.check('the bank captured each receipt exactly once, for the batch amount (nobody was charged twice)', mine.every((r, i) => r?.captures === 1 && r.capturedPaise === filings[i]!.amountPaise), mine.filter((r, i) => r?.captures !== 1 || r.capturedPaise !== filings[i]!.amountPaise).slice(0, 3));
      const refundCalls = [...upheldIds].map((id) => stats.refunds[`objection:${id}`]);
      ctx.check('the bank issued each upheld refund exactly once, ₹100, however many calls it took', refundCalls.every((r) => r?.issued === 1 && r.amountPaise === FEE), refundCalls.filter((r) => r?.issued !== 1).slice(0, 3));
      ctx.check('the bank issued no refund for a rejected objection', rejected.every((o) => stats.refunds[`objection:${o.objectionId}`] === undefined), rejected.filter((o) => stats.refunds[`objection:${o.objectionId}`]).slice(0, 3).map((o) => o.objectionId));
      const bankCaptured = mine.reduce((s, r) => s + (r?.capturedPaise ?? 0), 0);
      const bankRefunded = refundCalls.reduce((s, r) => s + (r && r.issued === 1 ? r.amountPaise : 0), 0);
      ctx.eq('the ledger reconciles with the bank to the paisa: charged, refunded and net', [chargedPaise, refundedPaise, chargedPaise - refundedPaise], [bankCaptured, bankRefunded, bankCaptured - bankRefunded]);
      const multi = refundCalls.filter((r) => (r?.calls ?? 0) > 1).length;
      ctx.log(`the bank was asked more than once for ${multi} refund(s) (timeouts, 503s, redelivered jobs) and issued each only once`);
      // the first calls of a refund time out after the bank issued it and are asked again with the same reference: that is the fault, and it must have happened
      ctx.check('the faults were really injected: the bank was asked for at least one refund more than once (late answers, redelivered jobs) and still issued it once', expectedUpheld < 4 || multi >= 1, { multi, expectedUpheld });
    });

    await ctx.step('the history agrees: each objection decided once, each payment captured once, each refund announced once', async () => {
      const filedEv = await ledgerEvents<{ items: Array<{ objectionId: string }> }>(w, ['objection.filed']);
      const filedIds = filedEv.flatMap((e) => e.payload.items.map((i) => i.objectionId));
      ctx.eq('objection.filed: every objection once', [filedIds.length, new Set(filedIds).size], [nObjections, nObjections]);
      const decidedEv = await ledgerEvents<{ items: Array<{ objectionId: string; upheld: boolean; refundPaise: number }> }>(w, ['objection.decided']);
      const decided = decidedEv.flatMap((e) => e.payload.items);
      ctx.eq('objection.decided: every objection decided exactly once (the repeated requests announced nothing)', [decided.length, new Set(decided.map((i) => i.objectionId)).size], [nObjections, nObjections]);
      const upheldSet = new Set(upheld.map((o) => o.objectionId));
      ctx.check('... upheld exactly where the oracle says, refund ₹100 for those and 0 for the others', decided.every((d) => d.upheld === upheldSet.has(d.objectionId) && d.refundPaise === (d.upheld ? FEE : 0)), decided.slice(0, 2));
      const captured = await ledgerEvents<{ intentId: string }>(w, ['payment.captured']);
      ctx.eq('payment.captured: once per payment despite every callback arriving twice', [captured.length, new Set(captured.map((e) => e.payload.intentId)).size], [nBatches, nBatches]);
      const refunded = await ledgerEvents<{ refundRef: string; amountPaise: number; reason: string }>(w, ['payment.refunded']);
      ctx.eq('payment.refunded: once per upheld objection', [refunded.length, new Set(refunded.map((e) => e.payload.refundRef)).size], [expectedUpheld, expectedUpheld]);
      ctx.check('... ₹100 each, for the right reason', refunded.every((e) => e.payload.amountPaise === FEE && e.payload.reason === 'OBJECTION_UPHELD'), refunded.slice(0, 2));
    });

    await ctx.step('candidates see their own decisions and refunds', async () => {
      const sample = ctx.rng.shuffle(filings.filter((f) => f.questions.some((x) => changed.has(`${f.shift}:${x.q}`)))).slice(0, 8).concat(filings.filter((f) => !f.questions.some((x) => changed.has(`${f.shift}:${x.q}`))).slice(0, 4));
      const wrong: string[] = [];
      for (const f of sample) {
        const up = f.questions.filter((x) => changed.has(`${f.shift}:${x.q}`)).length;
        const mine = (await patient(() => http(f).get(`${exam}/objections/me`))).body as { objections: Array<{ status: string; refundPaise: number }> };
        const pay = (await patient(() => http(f).get(`${exam}/payments/me`))).body as { totals: { chargedPaise: number; refundedPaise: number; netPaidPaise: number }; refunds: Array<{ status: string; amountPaise: number }> };
        if (mine.objections.filter((o) => o.status === 'UPHELD').length !== up || mine.objections.reduce((s, o) => s + o.refundPaise, 0) !== up * FEE) wrong.push(`${f.rollNo}: objections`);
        if (pay.totals.chargedPaise !== f.amountPaise || pay.totals.refundedPaise !== up * FEE || pay.totals.netPaidPaise !== f.amountPaise! - up * FEE || pay.refunds.length !== up || pay.refunds.some((r) => r.status !== 'PROCESSED' || r.amountPaise !== FEE)) wrong.push(`${f.rollNo}: payments`);
      }
      ctx.check(`${sample.length} candidates see decisions, refunds and net paid consistent with the oracle`, wrong.length === 0, wrong);
    });
  },
};
