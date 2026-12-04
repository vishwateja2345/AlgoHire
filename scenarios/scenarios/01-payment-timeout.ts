import { until } from '../lib/http';
import type { Scenario } from '../lib/runner';
import { advanceExamClock, applyCandidate, clickPayFee, createExam, gatewayTruth, payAtBank, paymentsOf, setSim } from '../lib/world';

export const scenario01: Scenario = {
  id: 1,
  slug: 'payment-timeout',
  title: 'The gateway times out and repeats a successful callback an hour later',
  invariants: [1, 10],
  level: 'minimum',
  async run(ctx) {
    const { stack, examId } = ctx;
    await createExam(ctx, { window: 'open' });
    const candidate = await applyCandidate(ctx, 1);
    const examPath = `/api/v1/exams/${examId}`;
    const sim = stack.sim('payment-gateway');
    await until('fee obligation is available', async () => {
      const payments = await paymentsOf(candidate, examId);
      return payments.obligations.some((item: { purpose: string }) => item.purpose === 'EXAM_FEE');
    });

    const initial = await ctx.step('lose the gateway response and retry the payment', async () => {
      await setSim(ctx, 'payment-gateway', {
        createTimeoutCount: 1,
        createTimeoutMs: 8000,
        callbacksPerCapture: 2,
        duplicateDelaySec: 3600,
      });
      const first = await clickPayFee(candidate, examId);
      ctx.eq('a timed-out order remains pending verification', [first.httpStatus, first.intent.status], [202, 'PENDING']);
      const retry = await clickPayFee(candidate, examId);
      ctx.eq('a fresh click reuses the same intent', retry.intent.id, first.intent.id);
      return first.intent;
    });

    const orderId = await until<string>('the verifier recovers the bank order', async () => {
      const payments = await paymentsOf(candidate, examId);
      return payments.intents.find((item: { id: string }) => item.id === initial.id)?.orderId;
    });
    const baseline = (await sim.stats()).callbacks.delivered as number;

    await ctx.step('pay once and observe the first callback', async () => {
      const payment = await payAtBank(ctx, orderId);
      ctx.eq('the simulated bank accepted the payment', payment.status, 200);
      await until('the callback is delivered', async () => (await sim.stats()).callbacks.delivered >= baseline + 1);
      await until('the application is complete', async () => (await candidate.http.get(`${examPath}/applications/me`)).body.status === 'COMPLETE');
    });

    await ctx.step('deliver the duplicate callback an hour later', async () => {
      ctx.eq('only the first callback has arrived', (await sim.stats()).callbacks.delivered - baseline, 1);
      await advanceExamClock(ctx, 3601);
      await until('the duplicate callback is delivered', async () => (await sim.stats()).callbacks.delivered >= baseline + 2);
      const bank = await gatewayTruth(ctx, initial.id);
      ctx.eq('the bank confirms one order and one ₹500 charge', [bank.orders, bank.captures, bank.capturedPaise], [[orderId], 1, 50_000]);

      const final = await paymentsOf(candidate, examId);
      ctx.eq('one captured intent remains', final.intents.map((item: { id: string; status: string }) => [item.id, item.status]), [[initial.id, 'CAPTURED']]);
      const charges = final.ledger.filter((entry: { kind: string }) => entry.kind === 'CHARGE');
      ctx.eq('one ₹500 charge remains in the ledger', charges.map((entry: { amountPaise: number }) => entry.amountPaise), [50_000]);
      const history = await stack.admin.get('/api/v1/history/events', { query: { examId, types: 'payment.captured', limit: 20 } });
      ctx.eq('history contains one payment.captured event', history.body.events.length, 1);
    });
  },
};
