import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { FINAL_MONEY_STATUSES, INTENT_STATUSES, canTransition, decideExtraOrder, decideVerification, isExactCapture, isOpen, refundsThatFit, waiverApplies } from '../../services/payments/domain';
import type { GatewayStatus, IntentStatus, Observation } from '../../services/payments/domain';
import { FEE, FakeGateway, RETRY_TAIL, ReferenceModel, actionArb, checkInvariants, hasLiveIntent, monotonicViolations } from './payments-model';
import type { Action, MI, Snapshot } from './payments-model';

/*
 * The payment state machine, pure. Two layers of properties:
 *  1. the decision table (decideVerification / decideExtraOrder) against thousands of random facts;
 *  2. random SEQUENCES of everything the gateway and the customer can do (capture callback, duplicate callback, late callback,
 *     status says PENDING / CAPTURED / FAILED, retry initiate, double capture, refund, refund duplicate...) run through an
 *     independent reference model: net charged <= fee, <= 1 payment.captured, a refund at most once per reference.
 * The same sequences run against the real PostgreSQL implementation in payments-db-statemachine.test.ts.
 */

/* ------------------------------------------------------------------ 1. the decision table */

const gwStatus = fc.constantFrom<GatewayStatus>('CREATED', 'PENDING', 'CAPTURED', 'FAILED', 'EXPIRED');
const observation: fc.Arbitrary<Observation> = fc.oneof(
  fc.constant<Observation>({ kind: 'not_found' }),
  fc.record({
    kind: fc.constant('order' as const),
    order: fc.record({
      orderId: fc.constant('o-1'),
      status: gwStatus,
      amountPaise: fc.constantFrom(FEE, 40_000),
      capturedAmountPaise: fc.constantFrom(0, FEE, 40_000, 2 * FEE),
      receipt: fc.constantFrom('i-1', 'someone-else'),
      examId: fc.constantFrom('e-1', 'e-2'),
      captures: fc.constantFrom(0, 1, 2),
    }),
  }),
);
const input = fc.record({
  intent: fc.record({ id: fc.constant('i-1'), examId: fc.constant('e-1'), status: fc.constantFrom(...INTENT_STATUSES), amountPaise: fc.constant(FEE), ageSec: fc.nat(300_000) }),
  slot: fc.record({ otherSettled: fc.boolean(), otherLive: fc.boolean() }),
  observation,
  claimedSuccess: fc.boolean(),
  unknownOrderHorizonSec: fc.constant(86_400),
  mode: fc.constantFrom<'auto' | 'finance' | undefined>('auto', 'finance', undefined),
});

describe('payment decision table (pure)', () => {
  const run = (p: fc.IPropertyWithHooks<[Parameters<typeof decideVerification>[0]]>) => fc.assert(p, { numRuns: 3_000 });

  it('money states are final: CAPTURED, WAIVED and DUPLICATE answer every observation with "nothing to do"', () => {
    run(fc.property(input, (i) => {
      if (FINAL_MONEY_STATUSES.includes(i.intent.status)) expect(decideVerification(i).kind).toBe('noop');
    }));
  });

  it('only a confirmed capture of exactly this intent (amount, receipt, exam) is ever "the payment"; and only if nothing else holds the slot', () => {
    run(fc.property(input, (i) => {
      const d = decideVerification(i);
      if (d.kind !== 'capture') return;
      expect(i.observation.kind).toBe('order');
      if (i.observation.kind !== 'order') return;
      expect(isExactCapture(i.intent, i.observation.order)).toBe(true);
      expect(i.slot.otherSettled).toBe(false);
      if (i.intent.status === 'FAILED' || i.intent.status === 'EXPIRED') expect(i.slot.otherLive).toBe(false); // a late capture never displaces anyone
      if (i.intent.status === 'DISPUTED') expect(i.mode).toBe('finance'); // disputes are settled by a human, not by a re-check
    }));
  });

  it('a duplicate is always real money (a confirmed capture); a failure always needs a definitive gateway answer and no success claim', () => {
    run(fc.property(input, (i) => {
      const d = decideVerification(i);
      if (d.kind === 'duplicate') {
        expect(i.observation.kind === 'order' && i.observation.order.status === 'CAPTURED' && i.observation.order.capturedAmountPaise > 0).toBe(true);
      }
      if (d.kind === 'fail') {
        expect(isOpen(i.intent.status)).toBe(true);
        expect(i.claimedSuccess).toBe(false);
        expect(i.observation.kind === 'order' ? ['FAILED', 'EXPIRED'].includes(i.observation.order.status) : i.intent.ageSec > i.unknownOrderHorizonSec).toBe(true);
      }
    }));
  });

  it('callback and query disagreeing is never settled automatically: a success claim against FAILED / EXPIRED / NOT_FOUND is DISPUTED, wrong amount or receipt is DISPUTED', () => {
    run(fc.property(input, (i) => {
      const d = decideVerification(i);
      if (d.kind !== 'dispute') return;
      expect(isOpen(i.intent.status)).toBe(true);
      const o = i.observation;
      const mismatchedCapture = o.kind === 'order' && o.order.status === 'CAPTURED';
      const claimVsNoMoney = i.claimedSuccess && !mismatchedCapture;
      expect(mismatchedCapture || claimVsNoMoney).toBe(true);
    }));
    // and the direct statement of the rule
    const base = { intent: { id: 'i-1', examId: 'e-1', status: 'PENDING' as IntentStatus, amountPaise: FEE, ageSec: 5 }, slot: { otherSettled: false, otherLive: false }, unknownOrderHorizonSec: 86_400 };
    for (const status of ['FAILED', 'EXPIRED'] as const) {
      const obs: Observation = { kind: 'order', order: { orderId: 'o', status, amountPaise: FEE, capturedAmountPaise: 0, receipt: 'i-1', examId: 'e-1', captures: 0 } };
      expect(decideVerification({ ...base, observation: obs, claimedSuccess: true }).kind).toBe('dispute');
      expect(decideVerification({ ...base, observation: obs, claimedSuccess: false })).toMatchObject({ kind: 'fail', status });
    }
    expect(decideVerification({ ...base, observation: { kind: 'not_found' }, claimedSuccess: true }).kind).toBe('dispute');
  });

  it('a timeout is not a failure: while the gateway has not said FAILED/EXPIRED the intent is never failed or disputed, claim or no claim', () => {
    run(fc.property(input, (i) => {
      const o = i.observation;
      if (!isOpen(i.intent.status) || o.kind !== 'order' || !['CREATED', 'PENDING'].includes(o.order.status)) return;
      expect(decideVerification(i).kind).toBe('retry_later');
    }));
  });

  it('every decision is a legal transition of the state machine (the same table the database trigger enforces)', () => {
    run(fc.property(input, (i) => {
      const d = decideVerification(i);
      const from = i.intent.status;
      if (d.kind === 'capture') expect(canTransition(from, 'CAPTURED')).toBe(true);
      if (d.kind === 'duplicate') expect(canTransition(from, 'DUPLICATE')).toBe(true);
      if (d.kind === 'fail') expect(canTransition(from, d.status)).toBe(true);
      if (d.kind === 'dispute') expect(canTransition(from, 'DISPUTED')).toBe(true);
    }));
  });

  it('extra orders (the user paid twice) are duplicates only when really captured, and are retried while still pending', () => {
    fc.assert(
      fc.property(observation, (o) => {
        const d = decideExtraOrder({ id: 'i-1', examId: 'e-1' }, o);
        if (d.kind === 'duplicate') expect(o.kind === 'order' && o.order.status === 'CAPTURED' && o.order.receipt === 'i-1' && o.order.examId === 'e-1' && o.order.capturedAmountPaise > 0).toBe(true);
        if (o.kind === 'order' && o.order.receipt === 'i-1' && o.order.examId === 'e-1' && ['PENDING', 'CREATED'].includes(o.order.status)) expect(d.kind).toBe('retry_later');
        if (o.kind === 'order' && ['FAILED', 'EXPIRED'].includes(o.order.status)) expect(['noop']).toContain(d.kind);
      }),
      { numRuns: 2_000 },
    );
  });

  it('refund caps: the total of accepted refunds never exceeds the charge, whatever order they arrive in', () => {
    fc.assert(
      fc.property(fc.nat(60_000), fc.option(fc.integer({ min: 10_000, max: 50_000 }), { nil: null }), fc.array(fc.integer({ min: 1, max: 20_000 }), { maxLength: 12 }), (used, cap, asks) => {
        const fits = refundsThatFit(used, cap, asks);
        const accepted = asks.filter((_, n) => fits[n]).reduce((a, b) => a + b, 0);
        if (cap !== null) expect(used + accepted <= Math.max(cap, used)).toBe(true);
        else expect(fits.every(Boolean)).toBe(true);
      }),
    );
  });

  it('waiver categories compare case-insensitively and a missing claim never waives', () => {
    fc.assert(
      fc.property(fc.constantFrom('BPL', 'bpl', ' Pwd ', 'EX_SERVICEMAN', 'OBC', 'GEN', ''), (c) => {
        expect(waiverApplies(c, ['BPL', 'PWD', 'EX_SERVICEMAN'])).toBe(['BPL', 'PWD', 'EX_SERVICEMAN'].includes(c.trim().toUpperCase()));
      }),
    );
    expect(waiverApplies(null, ['BPL'])).toBe(false);
    expect(waiverApplies(undefined, ['BPL'])).toBe(false);
  });
});

/* ------------------------------------------------------------------ 2. random sequences through the reference model */

async function runSequence(actions: Action[], make: (gw: FakeGateway) => ReferenceModel = (gw) => new ReferenceModel(gw)): Promise<string[]> {
  const gw = new FakeGateway();
  const world = make(gw);
  const seen = new Map<string, IntentStatus>();
  for (const [n, a] of actions.entries()) {
    await world.act(a);
    const snap = await world.snapshot();
    const bad = [...checkInvariants(snap, gw, { quiescent: false }), ...monotonicViolations(seen, snap)];
    if (bad.length) return [`after action #${n} ${JSON.stringify(a)}: ${bad.join('; ')}`];
  }
  await world.quiesce();
  if (!hasLiveIntent(await world.snapshot())) {
    for (const a of RETRY_TAIL) await world.act(a);
    await world.quiesce();
  }
  const snap = await world.snapshot();
  return [...checkInvariants(snap, gw, { quiescent: true }), ...monotonicViolations(seen, snap)];
}

const sequences = fc.array(actionArb, { minLength: 1, maxLength: 45 });

describe('payment state machine under random sequences (reference model)', () => {
  it('whatever happens: <= 1 payment.captured, net charge <= fee, one refund per reference, books equal the bank once settled', async () => {
    await fc.assert(
      fc.asyncProperty(sequences, async (actions) => {
        const bad = await runSequence(actions);
        expect(bad, JSON.stringify(actions)).toEqual([]);
      }),
      { numRuns: 400 },
    );
  });

  it('the generator is not vacuous: random sequences reach captures, duplicates with processed refunds, disputes, failed attempts and retries', async () => {
    const reached = { captured: 0, duplicateRefunded: 0, disputed: 0, failedThenRetried: 0, expired: 0, pendingAtEnd: 0, timeoutCreated: 0 };
    for (const actions of fc.sample(sequences, { numRuns: 400, seed: 42 })) {
      const gw = new FakeGateway();
      const world = new ReferenceModel(gw);
      for (const a of actions) await world.act(a);
      await world.quiesce();
      if (!hasLiveIntent(await world.snapshot())) {
        for (const a of RETRY_TAIL) await world.act(a);
        await world.quiesce();
      }
      const s = await world.snapshot();
      const status = (st: IntentStatus) => s.intents.filter((i) => i.status === st).length;
      if (status('CAPTURED')) reached.captured++;
      if (status('DUPLICATE') && s.refunds.some((r) => r.status === 'PROCESSED')) reached.duplicateRefunded++;
      if (status('DISPUTED')) reached.disputed++;
      if ((status('FAILED') || status('EXPIRED')) && s.intents.length > 1) reached.failedThenRetried++;
      if (status('EXPIRED')) reached.expired++;
      if (status('PENDING')) reached.pendingAtEnd++;
      if (actions.some((a) => a.t === 'initiate' && a.create === 'timeout') && status('CAPTURED')) reached.timeoutCreated++;
    }
    expect(reached.captured).toBeGreaterThan(40);
    expect(reached.duplicateRefunded).toBeGreaterThan(10);
    expect(reached.disputed).toBeGreaterThan(3);
    expect(reached.failedThenRetried).toBeGreaterThan(3);
    expect(reached.timeoutCreated).toBeGreaterThan(5);
  });

  it('the money is accounted for in the classic bad days (hand-picked sequences)', async () => {
    const days: Record<string, Action[]> = {
      'timeout, customer pays, callback twice, one late': [
        { t: 'initiate', create: 'timeout' },
        { t: 'pay', order: 0 },
        { t: 'callback', order: 0, kind: 'captured', dup: false },
        { t: 'callback', order: 0, kind: 'captured', dup: true },
        { t: 'drain' },
        { t: 'callback', order: 0, kind: 'captured', dup: true },
        { t: 'drain' },
      ],
      'pays twice, the duplicate is announced before the payment is verified': [
        { t: 'initiate', create: 'ok' },
        { t: 'pay', order: 0 },
        { t: 'payAgain', order: 0 },
        { t: 'callback', order: 0, kind: 'captured', dup: false }, // the NEW (duplicate) order first...
        { t: 'callback', order: 1, kind: 'captured', dup: false }, // ...then the payment's own
        { t: 'drain' },
      ],
      'status lags behind the callback, then catches up': [
        { t: 'lag', on: true },
        { t: 'initiate', create: 'ok' },
        { t: 'pay', order: 0 },
        { t: 'callback', order: 0, kind: 'captured', dup: false },
        { t: 'drain' },
        { t: 'lag', on: false },
        { t: 'sweep' },
      ],
      'failed callback for a payment that really went through': [
        { t: 'initiate', create: 'ok' },
        { t: 'pay', order: 0 },
        { t: 'callback', order: 0, kind: 'failed', dup: false },
        { t: 'drain' },
        { t: 'callback', order: 0, kind: 'failed', dup: true },
      ],
      'abandoned attempt, then a second attempt that is paid twice': [
        { t: 'initiate', create: 'ok' },
        { t: 'expire', order: 0 },
        { t: 'sweep' },
        { t: 'initiate', create: 'ok' },
        { t: 'pay', order: 0 },
        { t: 'payAgain', order: 0 },
        { t: 'refundMode', mode: 'timeout' },
        { t: 'sweep' },
        { t: 'refundMode', mode: 'pending' },
        { t: 'sweep' },
      ],
    };
    for (const [name, actions] of Object.entries(days)) expect(await runSequence(actions), name).toEqual([]);
  });
});

/* ------------------------------------------------------------------ 3. the properties have teeth */

describe('the invariant checker catches the classic bugs (mutation tests)', () => {
  const snap = (over: Partial<Snapshot>): Snapshot => ({ intents: [], ledger: [], capturedEvents: [], refundEvents: [], refunds: [], ...over });
  const gw = new FakeGateway();

  it('flags a double charge, a double event, two live intents and an excessive refund when they are present', () => {
    const charged = (id: string) => ({ kind: 'CHARGE' as const, amount: FEE, ref: `charge:${id}`, intentId: id, reason: null });
    const twoCharges = snap({ intents: [{ id: 'a', status: 'CAPTURED', orderId: 'o1' }, { id: 'b', status: 'CAPTURED', orderId: 'o2' }], ledger: [charged('a'), charged('b')], capturedEvents: ['a', 'b'] });
    const bad = checkInvariants(twoCharges, gw, { quiescent: false }).join(' | ');
    expect(bad).toContain('live intents');
    expect(bad).toContain('payment.captured emitted 2x');
    expect(bad).toContain('exceeds the fee');
    const twice = snap({ intents: [{ id: 'a', status: 'CAPTURED', orderId: 'o1' }], ledger: [charged('a')], capturedEvents: ['a', 'a'] });
    expect(checkInvariants(twice, gw, { quiescent: false }).join()).toContain('emitted twice');
    const noLine = snap({ intents: [{ id: 'a', status: 'CAPTURED', orderId: 'o1' }], capturedEvents: ['a'] });
    expect(checkInvariants(noLine, gw, { quiescent: false }).join()).toContain('0 CHARGE line');
    const overRefund = snap({
      intents: [{ id: 'a', status: 'CAPTURED', orderId: 'o1' }],
      ledger: [charged('a'), { kind: 'REFUND', amount: -FEE, ref: 'refund:x', intentId: 'a', reason: 'OBJECTION_UPHELD' }, { kind: 'REFUND', amount: -FEE, ref: 'refund:y', intentId: 'a', reason: 'OBJECTION_UPHELD' }],
      capturedEvents: ['a'],
      refunds: [{ ref: 'x', status: 'PROCESSED', amount: FEE, intentId: 'a' }, { ref: 'y', status: 'PROCESSED', amount: FEE, intentId: 'a' }],
      refundEvents: ['x', 'y'],
    });
    expect(checkInvariants(overRefund, gw, { quiescent: false }).join()).toContain('refunded');
  });

  it('a service that forgets to refund duplicates is caught by random sequences', async () => {
    class NoRefund extends ReferenceModel {
      protected override recordDuplicate(dup: MI, amount: number): void {
        this.ledger.push({ kind: 'CHARGE', amount, ref: `charge:${dup.id}`, intentId: dup.id, reason: null });
      }
    }
    const r = await fc.check(fc.asyncProperty(sequences, async (actions) => (await runSequence(actions, (g) => new NoRefund(g))).length === 0), { numRuns: 400 });
    expect(r.failed).toBe(true);
  });

  it('a service that moves money on the callback alone (without asking the gateway) is caught', async () => {
    class TrustCallback extends ReferenceModel {
      protected override ingest(a: Extract<Action, { t: 'callback' }>): void {
        super.ingest(a);
        if (a.kind !== 'captured' || this.gw.orders.length === 0) return;
        const order = this.gw.at(a.order)!;
        const i = this.intents.find((x) => x.id === order.receipt);
        if (i && i.status !== 'CAPTURED' && i.status !== 'DUPLICATE') {
          i.status = 'CAPTURED';
          this.capturedEvents.push(i.id);
          this.ledger.push({ kind: 'CHARGE', amount: FEE, ref: `charge:${i.id}`, intentId: i.id, reason: null });
        }
      }
    }
    const r = await fc.check(fc.asyncProperty(sequences, async (actions) => (await runSequence(actions, (g) => new TrustCallback(g))).length === 0), { numRuns: 400 });
    expect(r.failed).toBe(true);
  });

  it('a snapshot sequence that leaves a money state (a late FAILED undoing a capture) is flagged as non-monotonic', () => {
    const only = (status: IntentStatus): Snapshot => ({ intents: [{ id: 'a', status, orderId: 'o' }], ledger: [], capturedEvents: [], refundEvents: [], refunds: [] });
    const seen = new Map<string, IntentStatus>();
    expect(monotonicViolations(seen, only('PENDING'))).toEqual([]);
    expect(monotonicViolations(seen, only('CAPTURED'))).toEqual([]);
    expect(monotonicViolations(seen, only('CAPTURED'))).toEqual([]);
    expect(monotonicViolations(seen, only('FAILED'))).toHaveLength(1);
  });
});
