/**
 * Scenario 1 - An applicant pays; the gateway times out and repeats its success callback an hour later.
 *
 * Purpose
 *   Finance: "The payment gateway times out and sends the same callback twice. Each applicant pays the exam fee once."
 *   (Invariant 1.) Last year some applicants were charged twice. Six real applicants (the candidate's own flow: sign in, profile,
 *   photo, submit, pay at the simulated bank), six ways for the network and the bank to go wrong. At the end every rupee the
 *   platform booked is reconciled with what the SIMULATED BANK says it really did (its `_stats` ground truth), not with what the
 *   platform says about itself.
 *
 * Faults injected (payment-gateway simulator switches; each is armed just before it is needed and released at once, because the
 * simulator is shared with every scenario running on the stack; everything is restored on cleanup)
 *   A  the answer to "create order" is lost (createTimeoutCount: the order EXISTS at the bank, the platform never hears of it), the
 *      applicant clicks pay again, pays, and the bank sends its success callback TWICE (callbacksPerCapture 2): one now, one an hour
 *      later (the exam clock is advanced by 3,601 s);
 *   B  twenty concurrent "pay" clicks of one applicant (fifteen with distinct Idempotency-Keys, five repeating one key), the first
 *      order creation timing out as well;
 *   C  callback says "paid", status query says "failed" (callback_success_status_failed): the intent must end DISPUTED, never
 *      charged; finance cannot force a CAPTURE the bank does not confirm; FAIL lets the applicant pay again, exactly once;
 *   D  the callback says "failed" while the money really was captured (callback_failed_status_success): the status query is the
 *      authority, so the payment is captured, and a further click cannot start a second payment;
 *   E  the applicant pays twice at the bank (doubleCapture): the second capture is a DUPLICATE and is refunded exactly once;
 *   F  the callback arrives at once but the status query still says PENDING for five minutes (statusLagSec): the payment stays
 *      pending (a lag is "unknown", never "failed", never charged early) and is captured when the query catches up.
 *
 * What is checked
 *   - the bank holds exactly ONE order per receipt (the retry after the timeout and the 20 clicks never created a second one);
 *   - exactly one CHARGE of 50,000 paise in the ledger, one `payment.captured` event (history) and a COMPLETE application per applicant;
 *   - the late duplicate callback is recorded as a second DELIVERY of the same event (finance view) and changes nothing;
 *   - C: DISPUTED (+ `payment.disputed`), no CHARGE, the bank captured nothing, a forced CAPTURE is refused (409 NOT_CONFIRMED),
 *     FAIL then a new attempt gives one charge; D: captured despite the failure callback; E: CHARGE, duplicate CHARGE and one REFUND,
 *     one `payment.refunded` event, the bank's refund issued once; F: PENDING without a charge while the query lags, captured once after;
 *   - reconciliation: for every applicant, charged / refunded paise in the ledger equal what the bank captured / refunded; the finance
 *     summary of the exam adds up; no dispute is left open.
 *   Afterwards the runner checks every service invariant (PAY-1..PAY-5 among them).
 *
 * Scale: six applicants at every scale (the exam is isolated; the point is the faults, not the volume). Volume of payments is the
 *   subject of scenario 9 (12,000 objection fees) and of the payments service's own throughput tests.
 */
import { sleep, uuid } from '@ph/kernel';
import { until } from '../lib/http';
import type { Scenario, ScenarioCtx } from '../lib/runner';
import { adm, advanceExamClock, applyCandidate, clickPayFee, createExam, historyEvents, ledgerOf, mapPool, payAtBank, paymentsOf, setSim } from '../lib/world';
import type { PaymentIntentView, RealApplicant } from '../lib/world';

const FEE = 50_000;

interface IntentFull extends PaymentIntentView {
  attempt: number;
  message?: string;
}

async function obligationReady(ctx: ScenarioCtx, who: RealApplicant): Promise<void> {
  await until(`fee obligation of ${who.rollNo}`, async () => (await paymentsOf(who, ctx.examId)).obligations.some((o: { purpose: string }) => o.purpose === 'EXAM_FEE'), { timeoutMs: 90_000, everyMs: 300 });
}

async function intentsOf(ctx: ScenarioCtx, who: RealApplicant): Promise<IntentFull[]> {
  return (await paymentsOf(who, ctx.examId)).intents as IntentFull[];
}

async function waitStatus(ctx: ScenarioCtx, who: RealApplicant, intentId: string, status: string): Promise<IntentFull> {
  return until(`payment ${intentId.slice(0, 8)} of ${who.rollNo} is ${status}`, async () => (await intentsOf(ctx, who)).find((i) => i.id === intentId && i.status === status) ?? false, { timeoutMs: 90_000, everyMs: 400 });
}

async function orderOf(ctx: ScenarioCtx, who: RealApplicant, intentId: string, label: string): Promise<string> {
  return until<string>(`${label}: the bank order of the payment is known to the platform`, async () => (await intentsOf(ctx, who)).find((i) => i.id === intentId)?.orderId ?? false, { timeoutMs: 90_000, everyMs: 300 });
}

const complete = async (ctx: ScenarioCtx, who: RealApplicant): Promise<boolean> => (await who.http.get(`/api/v1/exams/${ctx.examId}/applications/me`)).body.status === 'COMPLETE';

export const scenario01: Scenario = {
  id: 1,
  slug: 'payment-timeout',
  title: 'The gateway times out and repeats a successful callback an hour later: one charge, one event, and the bank agrees',
  invariants: [1, 10],
  level: 'minimum',
  async run(ctx) {
    const { stack, examId } = ctx;
    const root = `/api/v1/exams/${examId}`;
    const sim = stack.sim('payment-gateway');

    await ctx.step('an exam with an open application window and six applicants (their own flow)', async () => createExam(ctx, { window: 'open' }));
    const people: RealApplicant[] = [];
    for (let i = 1; i <= 6; i++) people.push(await applyCandidate(ctx, i));
    const [A, B, C, D, E, F] = people as [RealApplicant, RealApplicant, RealApplicant, RealApplicant, RealApplicant, RealApplicant];
    await ctx.step('every applicant has an exam-fee obligation', async () => void (await Promise.all(people.map((p) => obligationReady(ctx, p)))));

    /* ================================================================================== A: lost answer, two callbacks, one an hour late */
    const intentA = await ctx.step('A: the gateway loses the answer to "create order"; the applicant clicks again', async () => {
      await setSim(ctx, 'payment-gateway', { createTimeoutCount: 1, createTimeoutMs: 8000 });
      const first = await clickPayFee(A, examId);
      ctx.eq('A: a timed-out order creation is reported as "pending verification", not as a failure', [first.httpStatus, first.intent.status], [202, 'PENDING']);
      const again = await clickPayFee(A, examId);
      ctx.eq('A: a fresh click (new Idempotency-Key) returns the same payment, not a second one', again.intent.id, first.intent.id);
      return first.intent;
    });
    const orderA = await orderOf(ctx, A, intentA.id, 'A');

    await ctx.step('A: pays at the bank; the bank sends its success callback twice, the second one an hour later', async () => {
      await setSim(ctx, 'payment-gateway', { callbacksPerCapture: 2, duplicateDelaySec: 3600 });
      const paid = await payAtBank(ctx, orderA);
      await sim.configure({ callbacksPerCapture: 1 }); // the switch only matters at the moment of payment: do not leak it to other scenarios
      ctx.eq('A: the simulated bank accepted the payment', paid.status, 200);
      await waitStatus(ctx, A, intentA.id, 'CAPTURED');
      await until('A: the application is complete', () => complete(ctx, A), { timeoutMs: 90_000, everyMs: 300 });
      const detail = (await adm(ctx).get(`${root}/payments/intents/${intentA.id}`)).body;
      ctx.eq('A: finance sees one success callback, delivered once so far', detail.callbacks.map((c: { type: string; deliveries: number }) => [c.type, c.deliveries]), [['payment.captured', 1]]);
    });

    await ctx.step('A: an hour passes (exam clock +3,601 s): the duplicate callback arrives', async () => {
      await advanceExamClock(ctx, 3601);
      const late = await until('A: the late duplicate callback is delivered', async () => {
        const detail = (await adm(ctx).get(`${root}/payments/intents/${intentA.id}`)).body;
        return detail.callbacks[0]?.deliveries >= 2 ? detail : false;
      }, { timeoutMs: 120_000, everyMs: 500 });
      ctx.eq('A: the late callback is the SAME event delivered a second time (one callback row, two deliveries)', late.callbacks.map((c: { deliveries: number }) => c.deliveries), [2]);
      ctx.eq('A: the late duplicate changed nothing (still CAPTURED, one ledger line)', [late.intent.status, late.ledger.map((l: { kind: string; amountPaise: number }) => [l.kind, l.amountPaise])], ['CAPTURED', [['CHARGE', FEE]]]);
    });

    /* ================================================================================== B: twenty concurrent clicks */
    const intentB = await ctx.step('B: twenty concurrent "pay" clicks while the gateway times out on the first order creation', async () => {
      await setSim(ctx, 'payment-gateway', { createTimeoutCount: 1, createTimeoutMs: 6000 });
      const sharedKey = uuid();
      const calls = Array.from({ length: 20 }, (_, i) => B.http.post(`${root}/payments/fee`, {}, { headers: { 'idempotency-key': i >= 15 ? sharedKey : uuid() }, ok: [409] }));
      const answers = await Promise.all(calls);
      await sim.configure({ createTimeoutCount: 0 }); // release the switch if somebody else consumed the creation
      const intents = answers.filter((r) => r.status !== 409).map((r) => r.body.intent as IntentFull);
      ctx.check('B: every click was answered with a payment (the only refusals are the repeated Idempotency-Key still running)', intents.length >= 15 && answers.every((r) => [200, 201, 202, 409].includes(r.status)), answers.map((r) => r.status));
      ctx.eq('B: all twenty clicks resolve to ONE payment', new Set(intents.map((i) => i.id)).size, 1);
      ctx.check('B: the repeated Idempotency-Key was either refused while running or replayed, never executed twice', answers.slice(15).filter((r) => r.status === 409).every((r) => r.body?.error?.code === 'IDEMPOTENCY_IN_PROGRESS'), answers.slice(15).map((r) => r.body?.error?.code ?? r.status));
      return intents[0]!;
    });
    const orderB = await orderOf(ctx, B, intentB.id, 'B');
    ctx.eq('B: the applicant has exactly one payment', (await intentsOf(ctx, B)).length, 1);
    await ctx.step('B: pays at the bank (two payments at the same moment: the bank takes one)', async () => {
      const [first, second] = await Promise.all([payAtBank(ctx, orderB), payAtBank(ctx, orderB)]);
      ctx.eq('B: exactly one of two simultaneous payments is accepted, the other finds the order paid (409)', [first.status, second.status].sort(), [200, 409]);
      await waitStatus(ctx, B, intentB.id, 'CAPTURED');
      await until('B: the application is complete', () => complete(ctx, B), { timeoutMs: 90_000, everyMs: 300 });
    });

    /* ================================================================================== C: callback says paid, the query says failed */
    const intentC = (await clickPayFee(C, examId)).intent;
    const orderC = await orderOf(ctx, C, intentC.id, 'C');
    await ctx.step('C: the callback claims success, the status query says the order FAILED -> DISPUTED, nothing charged', async () => {
      await setSim(ctx, 'payment-gateway', { statusDisagree: 'callback_success_status_failed' });
      const paid = await payAtBank(ctx, orderC);
      await sim.configure({ statusDisagree: 'none' });
      ctx.eq('C: the bank processed the payment attempt', paid.status, 200);
      const disputed = await waitStatus(ctx, C, intentC.id, 'DISPUTED');
      ctx.check('C: the candidate is told it is under review, not "paid"', typeof disputed.message === 'string' && disputed.message.length > 0, disputed);
      const view = await paymentsOf(C, examId);
      ctx.eq('C: no CHARGE was booked for the disputed payment', view.ledger.filter((l: { kind: string }) => l.kind === 'CHARGE').length, 0);
      ctx.eq('C: the obligation shows UNDER_REVIEW', view.obligations.map((o: { status: string }) => o.status), ['UNDER_REVIEW']);
      ctx.check('C: the application is NOT complete', !(await complete(ctx, C)));
      const disputes = (await adm(ctx).get(`${root}/payments/disputes`)).body.disputes as Array<{ intent: { id: string }; detail: string; successCallbacks: number }>;
      const mine = disputes.find((d) => d.intent.id === intentC.id);
      ctx.check('C: finance sees the dispute with the reason (callback claimed success, query reports FAILED)', Boolean(mine) && /callback claimed success/i.test(mine!.detail) && mine!.successCallbacks === 1, mine);

      const force = await adm(ctx).post(`${root}/payments/disputes/${intentC.id}/resolve`, { decision: 'CAPTURE', note: 'scenario: trying to force a capture the bank does not confirm' }, { ok: [409] });
      ctx.check('C: finance cannot CAPTURE what the bank does not confirm (409 NOT_CONFIRMED)', force.status === 409 && force.body?.error?.code === 'NOT_CONFIRMED', force.body);
      ctx.eq('C: ... and the payment is still disputed, still uncharged', [(await intentsOf(ctx, C))[0]!.status, (await paymentsOf(C, examId)).totals.chargedPaise], ['DISPUTED', 0]);
      const failed = await adm(ctx).post(`${root}/payments/disputes/${intentC.id}/resolve`, { decision: 'FAIL', note: 'scenario: the bank never captured it' });
      ctx.eq('C: finance resolves it as FAILED', failed.body.result, 'FAILED');
    });
    const intentC2 = await ctx.step('C: the applicant pays again (a new attempt) and is charged exactly once', async () => {
      const retry = await clickPayFee(C, examId);
      ctx.check('C: a new payment attempt, other than the failed one', retry.intent.id !== intentC.id && retry.httpStatus === 201, retry);
      const order = await orderOf(ctx, C, retry.intent.id, 'C (second attempt)');
      ctx.eq('C: the bank accepts the payment', (await payAtBank(ctx, order)).status, 200);
      await waitStatus(ctx, C, retry.intent.id, 'CAPTURED');
      await until('C: the application is complete', () => complete(ctx, C), { timeoutMs: 90_000, everyMs: 300 });
      return retry.intent;
    });

    /* ================================================================================== D: callback says failed, the money was captured */
    const intentD = (await clickPayFee(D, examId)).intent;
    const orderD = await orderOf(ctx, D, intentD.id, 'D');
    await ctx.step('D: the callback says the payment FAILED but the bank really took the money -> captured (the query is the authority)', async () => {
      await setSim(ctx, 'payment-gateway', { statusDisagree: 'callback_failed_status_success' });
      const paid = await payAtBank(ctx, orderD);
      await sim.configure({ statusDisagree: 'none' });
      ctx.eq('D: the bank processed the payment', paid.status, 200);
      await waitStatus(ctx, D, intentD.id, 'CAPTURED');
      await until('D: the application is complete', () => complete(ctx, D), { timeoutMs: 90_000, everyMs: 300 });
      const again = await clickPayFee(D, examId);
      ctx.eq('D: another click cannot start a second payment (200, the same captured intent)', [again.httpStatus, again.intent.id, again.intent.status], [200, intentD.id, 'CAPTURED']);
    });

    /* ================================================================================== E: the applicant pays twice at the bank */
    const intentE = (await clickPayFee(E, examId)).intent;
    const orderE = await orderOf(ctx, E, intentE.id, 'E');
    await ctx.step('E: the applicant pays twice at the bank -> the second capture is refunded, once', async () => {
      await setSim(ctx, 'payment-gateway', { doubleCapture: true });
      const first = await payAtBank(ctx, orderE);
      await waitStatus(ctx, E, intentE.id, 'CAPTURED');
      const second = await payAtBank(ctx, orderE);
      await sim.configure({ doubleCapture: false });
      ctx.eq('E: the bank took the money twice (both payments accepted)', [first.status, second.status], [200, 200]);
      await until('E: the duplicate charge is refunded', async () => {
        const v = await paymentsOf(E, examId);
        return v.refunds.some((r: { status: string }) => r.status === 'PROCESSED') ? v : false;
      }, { timeoutMs: 120_000, everyMs: 500 });
      await until('E: the application is complete', () => complete(ctx, E), { timeoutMs: 90_000, everyMs: 300 });
    });

    /* ================================================================================== F: the status query lags behind the callback */
    const intentF = (await clickPayFee(F, examId)).intent;
    const orderF = await orderOf(ctx, F, intentF.id, 'F');
    await ctx.step('F: the callback arrives at once, the status query still says PENDING for five minutes -> pending, never failed, never charged early', async () => {
      await setSim(ctx, 'payment-gateway', { statusLagSec: 300 });
      const paid = await payAtBank(ctx, orderF);
      await sim.configure({ statusLagSec: 0 });
      ctx.eq('F: the bank took the payment', paid.status, 200);
      await until('F: the callback reached the platform', async () => ((await adm(ctx).get(`${root}/payments/intents/${intentF.id}`)).body.callbacks as unknown[]).length >= 1, { timeoutMs: 90_000, everyMs: 300 });
      // a negative has to be observed for a while: the platform verifies on arrival of the callback and must keep the payment pending
      const seen: string[] = [];
      let charged = 0;
      for (let i = 0; i < 12; i++) {
        const view = await paymentsOf(F, examId);
        seen.push(view.intents[0].status);
        charged += view.totals.chargedPaise;
        await sleep(500);
      }
      ctx.check('F: while the query lags the payment stays PENDING (not FAILED, not CAPTURED) and nothing is charged', seen.every((s) => s === 'PENDING') && charged === 0, { seen, charged });
      ctx.check('F: the application is not complete yet', !(await complete(ctx, F)));
      await advanceExamClock(ctx, 301);
      await waitStatus(ctx, F, intentF.id, 'CAPTURED');
      await until('F: the application is complete', () => complete(ctx, F), { timeoutMs: 90_000, everyMs: 300 });
    });

    /* ================================================================================== the books and the bank */
    const bank = await ctx.step('the simulated bank tells what it really did (_stats ground truth)', () => until('the bank answers its ground truth', () => sim.stats(), { timeoutMs: 180_000, everyMs: 3000 }));
    type Truth = { orders: string[]; captures: number; capturedPaise: number; refundedPaise: number };
    const truth = (receipt: string): Truth => (bank.receipts as Record<string, Truth>)[receipt] ?? { orders: [], captures: 0, capturedPaise: 0, refundedPaise: 0 };
    const events = await historyEvents(ctx, ['payment.captured', 'payment.refunded', 'payment.disputed']);
    const eventsOf = (type: string, candidate: RealApplicant) => events.filter((e) => e.type === type && e.payload.candidateId === candidate.candidateId);

    ctx.eq('A: the bank has exactly one order for the receipt, the one whose answer was lost (no second order after the retry)', truth(intentA.id).orders, [orderA]);
    ctx.eq('A: the bank captured once, ₹500', [truth(intentA.id).captures, truth(intentA.id).capturedPaise, truth(intentA.id).refundedPaise], [1, FEE, 0]);
    ctx.eq('B: the bank has exactly one order after twenty clicks, captured once', [truth(intentB.id).orders, truth(intentB.id).captures], [[orderB], 1]);
    ctx.eq('C: the failed attempt moved no money at the bank; the second attempt moved ₹500 once', [truth(intentC.id).captures, truth(intentC2.id).captures, truth(intentC2.id).capturedPaise], [0, 1, FEE]);
    ctx.eq('D: the bank captured once (the callback lied, not the money)', [truth(intentD.id).captures, truth(intentD.id).capturedPaise], [1, FEE]);
    ctx.eq('E: the bank captured twice (₹1,000) under two orders of one receipt and refunded ₹500', [truth(intentE.id).orders.length, truth(intentE.id).captures, truth(intentE.id).capturedPaise, truth(intentE.id).refundedPaise], [2, 2, 2 * FEE, FEE]);
    ctx.eq('F: the bank captured once, ₹500, right at the payment (only its status answer lagged)', [truth(intentF.id).captures, truth(intentF.id).capturedPaise, truth(intentF.id).refundedPaise], [1, FEE, 0]);
    const refundsOfE = Object.values(bank.refunds as Record<string, { orderId: string; amountPaise: number; status: string; issued: number }>).filter((r) => truth(intentE.id).orders.includes(r.orderId));
    ctx.eq('E: the bank issued the refund exactly once (one refund reference, processed)', refundsOfE.map((r) => [r.amountPaise, r.status, r.issued]), [[FEE, 'PROCESSED', 1]]);

    const books = await mapPool(people, 6, async (p) => ({ p, view: await paymentsOf(p, examId), ledger: await ledgerOf(ctx, p.candidateId), complete: await complete(ctx, p) }));
    for (const { p, view, ledger, complete: done } of books) {
      const who = `applicant ${p.index}`;
      const receipts = (view.intents as IntentFull[]).map((i) => i.id);
      const bankCaptured = receipts.reduce((s, r) => s + truth(r).capturedPaise, 0);
      const bankRefunded = receipts.reduce((s, r) => s + truth(r).refundedPaise, 0);
      ctx.eq(`${who}: the ledger's charges and refunds equal what the bank captured and refunded (${bankCaptured} / ${bankRefunded} paise)`, [view.totals.chargedPaise, view.totals.refundedPaise], [bankCaptured, bankRefunded]);
      ctx.eq(`${who}: the candidate's own view and the finance ledger agree line by line`, view.ledger.map((l: { ref: string }) => l.ref).sort(), ledger.map((l) => l.ref).sort());
      ctx.eq(`${who}: exactly ₹500 net paid: one fee`, view.totals.netPaidPaise, FEE);
      ctx.eq(`${who}: the obligation is PAID and the application COMPLETE`, [view.obligations.map((o: { status: string }) => o.status), done], [['PAID'], true]);
      ctx.eq(`${who}: exactly one payment.captured event`, eventsOf('payment.captured', p).length, 1);
    }
    const ledgerOfPerson = (p: RealApplicant) => books.find((b) => b.p === p)!.ledger;
    ctx.eq('A, B, C, D, F: one CHARGE of ₹500 each in the ledger', [A, B, C, D, F].map((p) => ledgerOfPerson(p).filter((l) => l.kind === 'CHARGE').map((l) => l.amountPaise)), [[FEE], [FEE], [FEE], [FEE], [FEE]]);
    ctx.eq('E: two CHARGE lines (the real capture and the duplicate) and one REFUND of the duplicate', [ledgerOfPerson(E).filter((l) => l.kind === 'CHARGE').length, ledgerOfPerson(E).filter((l) => l.kind === 'REFUND').map((l) => [l.amountPaise, l.reason])], [2, [[-FEE, 'DUPLICATE_CHARGE']]]);
    ctx.eq('E: the duplicate was refunded exactly once (one payment.refunded event, reason DUPLICATE_CHARGE)', eventsOf('payment.refunded', E).map((e) => [e.payload.amountPaise, e.payload.reason]), [[FEE, 'DUPLICATE_CHARGE']]);
    ctx.eq('C: exactly one payment.disputed event, for the first attempt only', eventsOf('payment.disputed', C).map((e) => e.payload.intentId), [intentC.id]);
    ctx.eq('nobody else was ever disputed or refunded (one dispute and one refund in the whole exam)', [events.filter((e) => e.type === 'payment.disputed').length, events.filter((e) => e.type === 'payment.refunded').length], [1, 1]);

    const summary = (await adm(ctx).get(`${root}/payments/summary`)).body;
    ctx.eq('finance summary: seven charges of ₹500 (six fees and one duplicate), ₹500 refunded, ₹3,000 net = six fees', [summary.ledger.examFee.chargedPaise, summary.ledger.examFee.refundedPaise, summary.ledger.examFee.netPaise], [7 * FEE, FEE, 6 * FEE]);
    ctx.eq('finance summary: no dispute left open, no success claim left unresolved', [summary.disputes.open, summary.callbacks.unresolvedSuccessClaims], [0, 0]);
    ctx.check('finance summary: the repeated callbacks were recorded as extra deliveries, not as extra payments', summary.callbacks.duplicateDeliveries >= 1, summary.callbacks);
    ctx.log(`bank (whole simulator): ${JSON.stringify(bank.totals)}; callbacks ${JSON.stringify(bank.callbacks)}`);
  },
};
