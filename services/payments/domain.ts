/**
 * The payment state machine as PURE functions: no I/O, no clock, no database. The database-backed service (settle.ts)
 * gathers the facts, asks `decideVerification`, and executes the decision in ONE transaction; the property tests run the
 * same functions against random event sequences, so what is proven here is what runs in production.
 *
 * The rules (they are the answers to last year's double charges):
 *  1. the callback is only a trigger; the gateway's status QUERY is the authority;
 *  2. the first CONFIRMED capture of a (candidate, purpose, ref) slot is "the payment"; every other confirmed capture is a
 *     DUPLICATE: it is recorded (the money really moved) and refunded exactly once;
 *  3. a failure is never inferred from a timeout; FAILED/EXPIRED needs a definitive gateway answer;
 *  4. money states (CAPTURED, WAIVED, DUPLICATE) are final: a late FAILED callback cannot undo a capture;
 *  5. when callback and query disagree in a way we cannot settle (callback claimed success, query says failed; wrong amount;
 *     wrong receipt) nothing moves automatically: DISPUTED, finance decides.
 */

export const PURPOSES = ['EXAM_FEE', 'OBJECTION_FEE'] as const;
export type Purpose = (typeof PURPOSES)[number];

export const INTENT_STATUSES = ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED', 'FAILED', 'EXPIRED', 'DUPLICATE'] as const;
export type IntentStatus = (typeof INTENT_STATUSES)[number];

/** Statuses covered by the partial unique index: at most one intent per slot may be in one of them. */
export const LIVE_STATUSES: readonly IntentStatus[] = ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'];
/** Intents still waiting for the gateway to settle. */
export const OPEN_STATUSES: readonly IntentStatus[] = ['CREATED', 'PENDING'];
/** Money states: once here, never left. */
export const FINAL_MONEY_STATUSES: readonly IntentStatus[] = ['CAPTURED', 'WAIVED', 'DUPLICATE'];

export const isLive = (s: IntentStatus): boolean => LIVE_STATUSES.includes(s);
export const isOpen = (s: IntentStatus): boolean => OPEN_STATUSES.includes(s);

/** Mirrors the intents_guard trigger of migration 0001 (the database refuses anything else). */
export const LEGAL_TRANSITIONS: Record<IntentStatus, readonly IntentStatus[]> = {
  CREATED: ['PENDING', 'CAPTURED', 'FAILED', 'EXPIRED', 'DISPUTED', 'DUPLICATE'],
  PENDING: ['CAPTURED', 'FAILED', 'EXPIRED', 'DISPUTED', 'DUPLICATE'],
  DISPUTED: ['CAPTURED', 'FAILED', 'DUPLICATE'],
  FAILED: ['CAPTURED', 'DUPLICATE'],
  EXPIRED: ['CAPTURED', 'DUPLICATE'],
  CAPTURED: [],
  WAIVED: [],
  DUPLICATE: [],
};
export const canTransition = (from: IntentStatus, to: IntentStatus): boolean => from === to || LEGAL_TRANSITIONS[from].includes(to);

/* ------------------------------------------------------------------ what the gateway tells us */

export type GatewayStatus = 'CREATED' | 'PENDING' | 'CAPTURED' | 'FAILED' | 'EXPIRED';

export interface GatewayOrder {
  orderId: string;
  status: GatewayStatus;
  amountPaise: number;
  capturedAmountPaise: number;
  /** the merchant receipt; we always send the intent id */
  receipt: string;
  examId: string;
  captures: number;
}

export type Observation = { kind: 'order'; order: GatewayOrder } | { kind: 'not_found' };

/* ------------------------------------------------------------------ decisions */

export interface IntentFacts {
  id: string;
  examId: string;
  status: IntentStatus;
  amountPaise: number;
  /** seconds since the intent was created (exam clock) */
  ageSec: number;
}

export interface SlotFacts {
  /** another intent of the same slot already holds a CAPTURED or WAIVED payment */
  otherSettled: boolean;
  /** another intent of the same slot is live (open or disputed) */
  otherLive: boolean;
}

export interface VerifyInput {
  intent: IntentFacts;
  slot: SlotFacts;
  observation: Observation;
  /** a signed callback told us this payment succeeded */
  claimedSuccess: boolean;
  unknownOrderHorizonSec: number;
  /** 'finance': a finance officer asked us to re-check a DISPUTED intent (automatic verification never settles a dispute) */
  mode?: 'auto' | 'finance';
}

export type Decision =
  | { kind: 'noop'; reason: string }
  | { kind: 'retry_later'; reason: string }
  | { kind: 'capture'; late: boolean }
  | { kind: 'duplicate'; reason: string }
  | { kind: 'fail'; status: 'FAILED' | 'EXPIRED'; reason: string }
  | { kind: 'dispute'; detail: string };

const noop = (reason: string): Decision => ({ kind: 'noop', reason });

/** Is this observation a confirmed capture that is exactly this intent's payment? */
export function isExactCapture(intent: IntentFacts, o: GatewayOrder): boolean {
  return o.status === 'CAPTURED' && o.receipt === intent.id && o.examId === intent.examId && o.amountPaise === intent.amountPaise && o.capturedAmountPaise === intent.amountPaise;
}

export function decideVerification(i: VerifyInput): Decision {
  const { intent, slot, observation: obs } = i;
  if (FINAL_MONEY_STATUSES.includes(intent.status)) return noop(`intent is ${intent.status} (final): a late answer cannot change it`);

  const dead = intent.status === 'FAILED' || intent.status === 'EXPIRED';
  const disputed = intent.status === 'DISPUTED';
  if (disputed && i.mode !== 'finance') return noop('disputed: only finance can settle it');

  if (obs.kind === 'order' && obs.order.status === 'CAPTURED') {
    const o = obs.order;
    if (o.capturedAmountPaise <= 0) return disputed || dead ? noop('gateway says CAPTURED with no amount') : { kind: 'dispute', detail: `gateway reports order ${o.orderId} CAPTURED with a zero captured amount` };
    const exact = isExactCapture(intent, o);
    if (dead) {
      // the gateway contradicted its own earlier failure. The money is real: it is "the payment" only if nothing else
      // settled or is in flight for the slot, otherwise it is a duplicate and goes back.
      return exact && !slot.otherSettled && !slot.otherLive ? { kind: 'capture', late: true } : { kind: 'duplicate', reason: 'capture reported for an attempt that had already failed' };
    }
    if (slot.otherSettled) return { kind: 'duplicate', reason: 'the slot was already settled by another capture' };
    if (exact) return { kind: 'capture', late: false };
    if (disputed) return noop('still disputed: the captured amount or receipt does not match');
    return {
      kind: 'dispute',
      detail:
        o.receipt !== intent.id || o.examId !== intent.examId
          ? `order ${o.orderId} is CAPTURED but carries receipt ${o.receipt}/${o.examId}, expected ${intent.id}/${intent.examId}`
          : `gateway captured ${o.capturedAmountPaise} paise on an order of ${o.amountPaise}, the intent is ${intent.amountPaise}`,
    };
  }

  if (dead) return noop(`intent is ${intent.status}`);
  if (disputed) return noop('disputed: waiting for finance');

  // CREATED / PENDING and the gateway does not say CAPTURED
  const status = obs.kind === 'order' ? obs.order.status : 'NOT_FOUND';
  if (status === 'FAILED' || status === 'EXPIRED' || status === 'NOT_FOUND') {
    if (i.claimedSuccess) return { kind: 'dispute', detail: `a callback claimed success but the status query reports ${status}` };
    if (status === 'NOT_FOUND') {
      return intent.ageSec > i.unknownOrderHorizonSec ? { kind: 'fail', status: 'EXPIRED', reason: 'the gateway has no such order' } : { kind: 'retry_later', reason: 'the gateway does not know the order (yet)' };
    }
    return { kind: 'fail', status, reason: `gateway reports ${status}` };
  }
  return { kind: 'retry_later', reason: `gateway reports ${status}` };
}

/**
 * An order we did not create for this intent but that carries its receipt (the user paid twice; the bank captured under a
 * second order). Only a confirmed capture matters; it is never "the payment" (that is the intent's own order): refund it.
 */
export function decideExtraOrder(base: { id: string; examId: string }, obs: Observation): Decision {
  if (obs.kind === 'not_found') return noop('the gateway does not know this order');
  const o = obs.order;
  if (o.receipt !== base.id || o.examId !== base.examId) return noop('the order belongs to another receipt');
  if (o.status === 'CAPTURED') return o.capturedAmountPaise > 0 ? { kind: 'duplicate', reason: 'second capture under a new order of the same receipt' } : noop('captured with no amount');
  if (o.status === 'PENDING' || o.status === 'CREATED') return { kind: 'retry_later', reason: `extra order is ${o.status}` };
  return noop(`extra order is ${o.status}: no money moved`);
}

/* ------------------------------------------------------------------ pure helpers shared with the tests */

export interface LedgerLine {
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  /** signed paise: CHARGE > 0, REFUND < 0, WAIVER = 0 */
  amountPaise: number;
  ref: string;
}

export const chargeRef = (intentId: string): string => `charge:${intentId}`;
export const refundLedgerRef = (refundRef: string): string => `refund:${refundRef}`;
export const waiverRef = (examId: string, candidateId: string): string => `waiver:${examId}:${candidateId}`;
export const duplicateRefundRef = (intentId: string): string => `dup:${intentId}`;
export const objectionRefundRef = (objectionId: string): string => `objection:${objectionId}`;

/** Money the candidate is really out of for one slot: charges minus refunds (waivers move no cash). */
export const netPaid = (lines: LedgerLine[]): number => lines.reduce((s, l) => s + (l.kind === 'WAIVER' ? 0 : l.amountPaise), 0);

/** Which waiver category (if any) makes this applicant pay nothing? Categories compare case-insensitively. */
export function waiverApplies(claimCategory: string | null | undefined, policyCategories: string[]): boolean {
  if (!claimCategory) return false;
  const c = claimCategory.trim().toUpperCase();
  return policyCategories.some((p) => p.trim().toUpperCase() === c);
}

/** Capping rule for objection refunds: the batch charge is the ceiling for everything refunded against it. */
export function refundsThatFit(alreadyCommittedPaise: number, chargePaise: number | null, requested: number[]): boolean[] {
  let used = alreadyCommittedPaise;
  return requested.map((amount) => {
    if (chargePaise === null) return true;
    if (used + amount > chargePaise) return false;
    used += amount;
    return true;
  });
}
