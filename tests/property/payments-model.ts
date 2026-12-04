import fc from 'fast-check';
import { FINAL_MONEY_STATUSES, decideExtraOrder, decideVerification, duplicateRefundRef, isOpen } from '../../services/payments/domain';
import type { GatewayOrder, IntentStatus } from '../../services/payments/domain';
import type { CreateOrderResult, GatewayClient, OrderQueryResult, RefundResult } from '../../services/payments/gateway';

/*
 * Shared by the property tests: a deterministic in-memory payment gateway with every fault the brief lists, a random action
 * language, an INDEPENDENT reference model of the payment flow (an executable spec built on the pure decision functions), and
 * the invariant checker that both the model and the real database-backed service must satisfy after every action.
 */

export const FEE = 50_000;
export const EXAM = 'exam-prop';

/* ------------------------------------------------------------------ fake gateway */

export interface FakeOrder {
  id: string;
  receipt: string;
  amount: number;
  status: 'CREATED' | 'CAPTURED' | 'FAILED' | 'EXPIRED';
}

export interface GatewayModes {
  create: 'ok' | 'timeout' | 'fail';
  query: 'ok' | 'timeout';
  /** captured orders are reported PENDING while this is on (the status query lags behind the callback) */
  lag: boolean;
  refund: 'ok' | 'timeout' | 'pending' | 'fail';
}

export class FakeGateway implements GatewayClient {
  readonly orders: FakeOrder[] = [];
  readonly refunds = new Map<string, { orderId: string; amount: number; calls: number; processed: boolean }>();
  readonly modes: GatewayModes = { create: 'ok', query: 'ok', lag: false, refund: 'ok' };
  private readonly idem = new Map<string, string>();
  private seq = 0;

  constructor(readonly examId: string = EXAM) {}

  private make(receipt: string): FakeOrder {
    // order ids are globally unique at a real gateway: namespace them so separate fake gateways never collide in one database
    const o: FakeOrder = { id: `${this.examId}/ord-${++this.seq}`, receipt, amount: FEE, status: 'CREATED' };
    this.orders.push(o);
    return o;
  }

  async createOrder(i: { amountPaise: number; receipt: string; idempotencyKey: string }): Promise<CreateOrderResult> {
    await Promise.resolve();
    if (this.modes.create === 'fail') return { kind: 'unknown', reason: 'http_5xx', httpStatus: 503 };
    let id = this.idem.get(i.idempotencyKey);
    if (!id) {
      id = this.make(i.receipt).id;
      this.idem.set(i.idempotencyKey, id);
    }
    // timeout: the order EXISTS, the answer never arrives
    if (this.modes.create === 'timeout') return { kind: 'unknown', reason: 'timeout' };
    return { kind: 'created', orderId: id, checkoutUrl: null, status: 'CREATED' };
  }

  async getOrder(orderId: string): Promise<OrderQueryResult> {
    await Promise.resolve();
    if (this.modes.query === 'timeout') return { kind: 'unknown', reason: 'timeout' };
    const o = this.orders.find((x) => x.id === orderId);
    if (!o) return { kind: 'not_found' };
    const lagging = o.status === 'CAPTURED' && this.modes.lag;
    const order: GatewayOrder = {
      orderId: o.id,
      status: lagging ? 'PENDING' : o.status,
      amountPaise: o.amount,
      capturedAmountPaise: o.status === 'CAPTURED' && !lagging ? o.amount : 0,
      receipt: o.receipt,
      examId: this.examId,
      captures: o.status === 'CAPTURED' && !lagging ? 1 : 0,
    };
    return { kind: 'order', order };
  }

  async refund(orderId: string, i: { amountPaise: number; refundRef: string }): Promise<RefundResult> {
    await Promise.resolve();
    if (this.modes.refund === 'fail') return { kind: 'unknown', reason: 'http_5xx', httpStatus: 503 };
    let r = this.refunds.get(i.refundRef);
    if (!r) {
      const o = this.orders.find((x) => x.id === orderId);
      const refunded = [...this.refunds.values()].filter((x) => x.orderId === orderId).reduce((s, x) => s + x.amount, 0);
      if (!o || o.status !== 'CAPTURED' || refunded + i.amountPaise > o.amount) return { kind: 'rejected', httpStatus: 422, body: 'refund exceeds capture' };
      r = { orderId, amount: i.amountPaise, calls: 0, processed: this.modes.refund !== 'pending' };
      this.refunds.set(i.refundRef, r);
    }
    r.calls++;
    if (this.modes.refund === 'timeout') return { kind: 'unknown', reason: 'timeout' };
    if (!r.processed && this.modes.refund !== 'pending') r.processed = true;
    return { kind: 'ok', refundId: `rf-${i.refundRef}`, status: r.processed ? 'PROCESSED' : 'PENDING' };
  }

  /** Orders are addressed latest-first (0 = the newest), so random actions usually hit the attempt that is actually live. */
  at(index: number): FakeOrder | undefined {
    return this.orders[this.orders.length - 1 - (index % Math.max(this.orders.length, 1))];
  }

  /* what the customer / the bank does */
  pay(index: number): FakeOrder | null {
    const o = this.at(index);
    if (!o || o.status !== 'CREATED') return null;
    o.status = 'CAPTURED';
    return o;
  }
  payAgain(index: number): FakeOrder | null {
    const o = this.at(index);
    if (!o || o.status !== 'CAPTURED') return null;
    const extra = this.make(o.receipt);
    extra.status = 'CAPTURED';
    return extra;
  }
  bankFail(index: number): boolean {
    const o = this.at(index);
    if (!o || o.status !== 'CREATED') return false;
    o.status = 'FAILED';
    return true;
  }
  expire(index: number): boolean {
    const o = this.at(index);
    if (!o || o.status !== 'CREATED') return false;
    o.status = 'EXPIRED';
    return true;
  }
  capturedTotal(): number {
    return this.orders.filter((o) => o.status === 'CAPTURED').reduce((s, o) => s + o.amount, 0);
  }
  refundedTotal(): number {
    return [...this.refunds.values()].filter((r) => r.processed).reduce((s, r) => s + r.amount, 0);
  }
  normalise(): void {
    this.modes.create = 'ok';
    this.modes.query = 'ok';
    this.modes.lag = false;
    this.modes.refund = 'ok';
  }
}

/* ------------------------------------------------------------------ actions */

export type Action =
  | { t: 'initiate'; create: 'ok' | 'timeout' | 'fail' }
  | { t: 'pay'; order: number }
  | { t: 'payAgain'; order: number }
  | { t: 'bankFail'; order: number }
  | { t: 'expire'; order: number }
  | { t: 'callback'; order: number; kind: 'captured' | 'failed'; dup: boolean }
  | { t: 'verify'; intent: number; hint: number | null }
  | { t: 'drain' }
  | { t: 'sweep' }
  | { t: 'lag'; on: boolean }
  | { t: 'query'; mode: 'ok' | 'timeout' }
  | { t: 'refundMode'; mode: 'ok' | 'timeout' | 'pending' | 'fail' };

export const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('initiate' as const), create: fc.constantFrom('ok' as const, 'ok' as const, 'timeout' as const, 'fail' as const) }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('pay' as const), order: fc.nat(2) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('payAgain' as const), order: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('bankFail' as const), order: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('expire' as const), order: fc.nat(2) }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('callback' as const), order: fc.nat(2), kind: fc.constantFrom('captured' as const, 'captured' as const, 'failed' as const), dup: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('verify' as const), intent: fc.nat(2), hint: fc.option(fc.nat(2), { nil: null }) }) },
  { weight: 3, arbitrary: fc.constant({ t: 'drain' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'sweep' as const }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('lag' as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('query' as const), mode: fc.constantFrom('ok' as const, 'timeout' as const) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('refundMode' as const), mode: fc.constantFrom('ok' as const, 'timeout' as const, 'pending' as const, 'fail' as const) }) },
);

/** Latest-first selection from a creation-ordered list (0 = the newest), shared by every world. */
export const latest = <T>(xs: readonly T[], index: number): T | undefined => xs[xs.length - 1 - (index % Math.max(xs.length, 1))];

/* ------------------------------------------------------------------ a world: either the model or the real service */

export interface Snapshot {
  intents: Array<{ id: string; status: IntentStatus; orderId: string | null }>;
  ledger: Array<{ kind: 'CHARGE' | 'REFUND' | 'WAIVER'; amount: number; ref: string; intentId: string; reason: string | null }>;
  capturedEvents: string[];
  refundEvents: string[];
  refunds: Array<{ ref: string; status: string; amount: number; intentId: string | null }>;
}

export interface World {
  /** perform one action (the world looks after its own job queue) */
  act(a: Action): Promise<void>;
  /** the gateway has recovered and every capture has been announced at least once: settle everything */
  quiesce(): Promise<void>;
  snapshot(): Promise<Snapshot>;
  gw: FakeGateway;
}

const LIVE: IntentStatus[] = ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'];

/** After everything settled, a candidate who has no live payment comes back and pays (so failed-then-retried flows are always exercised). */
export const RETRY_TAIL: Action[] = [{ t: 'initiate', create: 'ok' }, { t: 'pay', order: 0 }, { t: 'callback', order: 0, kind: 'captured', dup: false }, { t: 'drain' }];
export const hasLiveIntent = (s: Snapshot): boolean => s.intents.some((i) => LIVE.includes(i.status));

/** Returns a list of violations (empty = all invariants hold). `quiescent` adds the checks that only hold once everything settled. */
export function checkInvariants(s: Snapshot, gw: FakeGateway, o: { quiescent: boolean }): string[] {
  const bad: string[] = [];
  const live = s.intents.filter((i) => LIVE.includes(i.status));
  if (live.length > 1) bad.push(`${live.length} live intents in one slot`);
  if (s.intents.filter((i) => i.status === 'CAPTURED' || i.status === 'WAIVED').length > 1) bad.push('more than one settled intent');

  // payment.captured: at most once per intent, at most once per slot, only for CAPTURED intents
  if (new Set(s.capturedEvents).size !== s.capturedEvents.length) bad.push('payment.captured emitted twice for one intent');
  if (s.capturedEvents.length > 1) bad.push(`payment.captured emitted ${s.capturedEvents.length}x for one candidate`);
  for (const id of s.capturedEvents) if (s.intents.find((i) => i.id === id)?.status !== 'CAPTURED') bad.push(`payment.captured for non-CAPTURED intent ${id}`);

  // a CHARGE line exists iff the intent is CAPTURED (or DUPLICATE: charged and refunded)
  for (const i of s.intents) {
    const charges = s.ledger.filter((l) => l.kind === 'CHARGE' && l.intentId === i.id).length;
    const want = i.status === 'CAPTURED' || i.status === 'DUPLICATE' ? 1 : 0;
    if (charges !== want) bad.push(`intent ${i.id} is ${i.status} with ${charges} CHARGE line(s)`);
  }

  // refunds: once per ref (ledger, event, gateway), never more than the charge
  const refundLines = s.ledger.filter((l) => l.kind === 'REFUND');
  if (new Set(refundLines.map((l) => l.ref)).size !== refundLines.length) bad.push('a refund ref has two ledger lines');
  if (new Set(s.refundEvents).size !== s.refundEvents.length) bad.push('payment.refunded emitted twice for one ref');
  for (const l of refundLines) {
    const req = s.refunds.find((r) => `refund:${r.ref}` === l.ref);
    if (!req || req.status !== 'PROCESSED') bad.push(`REFUND line ${l.ref} without a PROCESSED request`);
    if (!s.refundEvents.includes(l.ref.slice('refund:'.length))) bad.push(`REFUND line ${l.ref} without its payment.refunded event`);
  }
  for (const r of s.refunds) {
    if (r.status === 'PROCESSED' && !refundLines.some((l) => l.ref === `refund:${r.ref}`)) bad.push(`PROCESSED refund ${r.ref} without ledger line`);
  }
  // the gateway only ever refunds what we asked for, once per reference
  for (const ref of gw.refunds.keys()) if (!s.refunds.some((r) => r.ref === ref)) bad.push(`the gateway holds a refund ${ref} we never requested`);
  for (const i of s.intents) {
    const charged = s.ledger.filter((l) => l.kind === 'CHARGE' && l.intentId === i.id).reduce((a, l) => a + l.amount, 0);
    const refunded = refundLines.filter((l) => l.intentId === i.id).reduce((a, l) => a - l.amount, 0);
    if (refunded > charged) bad.push(`intent ${i.id}: refunded ${refunded} > charged ${charged}`);
  }

  // PAY-1: net charge (CHARGE + REFUND) never exceeds the fee, except for refunds that are requested and in flight
  const net = s.ledger.reduce((a, l) => a + (l.kind === 'WAIVER' ? 0 : l.amount), 0);
  const inFlight = s.refunds.filter((r) => r.status === 'PENDING').reduce((a, r) => a + r.amount, 0);
  if (net - inFlight > FEE) bad.push(`net charge ${net} (minus ${inFlight} refunds in flight) exceeds the fee ${FEE}`);
  if (s.intents.filter((i) => i.status === 'CAPTURED' && s.ledger.some((l) => l.intentId === i.id && l.kind === 'CHARGE')).length > 1) bad.push('two non-duplicate charges');

  if (o.quiescent) {
    if (inFlight !== 0) bad.push(`${inFlight} paise of refunds still pending after quiescence`);
    // the books equal the bank: what the gateway holds net is exactly what the ledger says, and it is one fee at most
    const gatewayNet = gw.capturedTotal() - gw.refundedTotal();
    if (net !== gatewayNet) bad.push(`ledger net ${net} differs from the gateway's net ${gatewayNet}`);
    if (gatewayNet !== (gw.capturedTotal() > 0 ? FEE : 0)) bad.push(`gateway net ${gatewayNet} is not one fee (captured ${gw.capturedTotal()})`);
    if (gw.capturedTotal() > 0 && s.intents.filter((i) => i.status === 'CAPTURED').length !== 1) bad.push('money was captured but no (or several) intents are CAPTURED');
  }
  return bad;
}

/** Statuses that must never be left once reached (checked by the runners across snapshots). */
export function monotonicViolations(prev: Map<string, IntentStatus>, now: Snapshot): string[] {
  const bad: string[] = [];
  for (const i of now.intents) {
    const was = prev.get(i.id);
    if (was && FINAL_MONEY_STATUSES.includes(was) && was !== i.status) bad.push(`intent ${i.id} left final state ${was} for ${i.status}`);
    prev.set(i.id, i.status);
  }
  return bad;
}

/* ------------------------------------------------------------------ the reference model (executable spec) */

export interface MI {
  id: string;
  status: IntentStatus;
  orderId: string | null;
  attempt: number;
  claimed: boolean;
}
interface MCallback {
  eventId: string;
  orderId: string;
  intentId: string;
  type: 'payment.captured' | 'payment.failed';
  resolved: boolean;
}
type Job = { intentId: string; hint: string | null; eventId: string | null };

/**
 * An independent, in-memory implementation of the payment flow written straight from the rules (no SQL, no leases, no clock):
 * the real service must end every action sequence in the same state. It reuses only the pure decision functions.
 */
export class ReferenceModel implements World {
  readonly intents: MI[] = [];
  readonly ledger: Snapshot['ledger'] = [];
  readonly capturedEvents: string[] = [];
  readonly refundEvents: string[] = [];
  readonly refunds = new Map<string, { status: 'PENDING' | 'PROCESSED'; amount: number; intentId: string }>();
  readonly callbacks = new Map<string, MCallback>();
  private jobs: Job[] = [];
  private refundJobs: string[] = [];
  private seq = 0;
  private cbSeq = 0;

  constructor(readonly gw: FakeGateway) {}

  private facts(i: MI) {
    return { id: i.id, examId: EXAM, status: i.status, amountPaise: FEE, ageSec: 0 };
  }
  private slotOf(i: MI) {
    const others = this.intents.filter((x) => x !== i);
    return { otherSettled: others.some((x) => x.status === 'CAPTURED' || x.status === 'WAIVED'), otherLive: others.some((x) => x.status === 'CREATED' || x.status === 'PENDING' || x.status === 'DISPUTED') };
  }

  async act(a: Action): Promise<void> {
    switch (a.t) {
      case 'initiate':
        this.gw.modes.create = a.create;
        return this.initiate();
      case 'pay':
        this.gw.pay(a.order);
        return;
      case 'payAgain':
        this.gw.payAgain(a.order);
        return;
      case 'bankFail':
        this.gw.bankFail(a.order);
        return;
      case 'expire':
        this.gw.expire(a.order);
        return;
      case 'callback':
        return this.ingest(a);
      case 'verify': {
        const i = latest(this.intents, a.intent);
        if (!i) return;
        const hint = a.hint === null ? null : (this.gw.at(a.hint)?.id ?? null);
        this.jobs.push({ intentId: i.id, hint, eventId: null });
        return;
      }
      case 'drain':
        return this.drain();
      case 'sweep':
        this.enqueueAllOpenWork();
        return this.drain();
      case 'lag':
        this.gw.modes.lag = a.on;
        return;
      case 'query':
        this.gw.modes.query = a.mode;
        return;
      case 'refundMode':
        this.gw.modes.refund = a.mode;
        return;
    }
  }

  private async initiate(): Promise<void> {
    let intent = this.intents.find((i) => LIVE.includes(i.status));
    if (intent && (!isOpen(intent.status) || intent.orderId)) return;
    if (!intent) {
      intent = { id: `m-${++this.seq}`, status: 'CREATED', orderId: null, attempt: this.intents.length + 1, claimed: false };
      this.intents.push(intent);
    }
    const res = await this.gw.createOrder({ amountPaise: FEE, receipt: intent.id, idempotencyKey: intent.id });
    if (res.kind === 'created') {
      intent.orderId = res.orderId;
      if (intent.status === 'CREATED') intent.status = 'PENDING';
      return;
    }
    // unknown: never failed. Stays PENDING and a verify job is queued
    if (intent.status === 'CREATED') intent.status = 'PENDING';
    this.jobs.push({ intentId: intent.id, hint: null, eventId: null });
  }

  protected ingest(a: Extract<Action, { t: 'callback' }>): void {
    const order = this.gw.at(a.order);
    if (!order) return;
    const type = a.kind === 'captured' ? 'payment.captured' : 'payment.failed';
    const existing = [...this.callbacks.values()].filter((c) => c.orderId === order.id && c.type === type);
    // a duplicate delivery reuses the eventId: stored once, no new work
    if (a.dup && existing.length > 0) return;
    const intent = this.intents.find((i) => i.id === order.receipt) ?? this.intents.find((i) => i.orderId === order.id);
    const cb: MCallback = { eventId: `evt-${++this.cbSeq}`, orderId: order.id, intentId: intent?.id ?? '', type, resolved: !(type === 'payment.captured' && intent) };
    this.callbacks.set(cb.eventId, cb);
    if (!intent) return;
    if (type === 'payment.captured') intent.claimed = true;
    this.jobs.push({ intentId: intent.id, hint: order.id, eventId: cb.eventId });
  }

  private enqueueAllOpenWork(): void {
    for (const i of this.intents) if (isOpen(i.status)) this.jobs.push({ intentId: i.id, hint: null, eventId: null });
    for (const c of this.callbacks.values()) if (!c.resolved && c.intentId) this.jobs.push({ intentId: c.intentId, hint: c.orderId, eventId: c.eventId });
    for (const [ref, r] of this.refunds) if (r.status === 'PENDING') this.refundJobs.push(ref);
  }

  async drain(): Promise<void> {
    for (let guard = 0; (this.jobs.length > 0 || this.refundJobs.length > 0) && guard < 200; guard++) {
      const j = this.jobs.shift();
      if (j) await this.verify(j);
      const r = this.refundJobs.shift();
      if (r) await this.runRefund(r);
    }
  }

  private mark(eventId: string | null, resolved: boolean): void {
    const cb = eventId ? this.callbacks.get(eventId) : undefined;
    if (cb && resolved) cb.resolved = true;
  }

  private async verify(job: Job): Promise<void> {
    let intent = this.intents.find((i) => i.id === job.intentId);
    if (!intent) return this.mark(job.eventId, true);
    const hint = job.hint;
    let resolved = true;

    if (isOpen(intent.status) && !intent.orderId) {
      let bound = false;
      if (hint) {
        const obs = await this.gw.getOrder(hint);
        if (obs.kind === 'unknown') return this.unknown(intent);
        if (obs.kind === 'order' && obs.order.receipt === intent.id && obs.order.amountPaise === FEE) {
          intent.orderId = hint;
          if (intent.status === 'CREATED') intent.status = 'PENDING';
          bound = true;
        }
      }
      if (!bound) {
        const c = await this.gw.createOrder({ amountPaise: FEE, receipt: intent.id, idempotencyKey: intent.id });
        if (c.kind === 'unknown') return this.unknown(intent);
        if (c.kind === 'created') {
          intent.orderId = c.orderId;
          if (intent.status === 'CREATED') intent.status = 'PENDING';
        }
      }
    }

    if (intent.orderId && !FINAL_MONEY_STATUSES.includes(intent.status) && intent.status !== 'DISPUTED') {
      const obs = await this.gw.getOrder(intent.orderId);
      if (obs.kind === 'unknown') {
        if (isOpen(intent.status)) intent.status = 'PENDING';
        resolved = false;
      } else {
        const wasDead = intent.status === 'FAILED' || intent.status === 'EXPIRED';
        const d = decideVerification({ intent: this.facts(intent), slot: this.slotOf(intent), observation: obs, claimedSuccess: intent.claimed, unknownOrderHorizonSec: Number.POSITIVE_INFINITY });
        this.apply(intent, d, obs);
        if (wasDead && obs.kind === 'order' && (obs.order.status === 'PENDING' || obs.order.status === 'CREATED')) resolved = false;
      }
    }

    if (hint && intent.orderId && hint !== intent.orderId) {
      const obs = await this.gw.getOrder(hint);
      if (obs.kind === 'unknown') resolved = false;
      else {
        const d = decideExtraOrder({ id: intent.id, examId: EXAM }, obs);
        if (d.kind === 'retry_later') resolved = false;
        if (d.kind === 'duplicate' && obs.kind === 'order' && !this.intents.some((i) => i.orderId === obs.order.orderId)) {
          const dup: MI = { id: `m-${++this.seq}`, status: 'DUPLICATE', orderId: obs.order.orderId, attempt: this.intents.length + 1, claimed: false };
          this.intents.push(dup);
          this.recordDuplicate(dup, obs.order.capturedAmountPaise);
        }
      }
    }
    this.mark(job.eventId, resolved);
  }

  private unknown(intent: MI): void {
    if (isOpen(intent.status)) intent.status = 'PENDING';
    // an unobtainable answer leaves the claim open
  }

  protected apply(i: MI, d: ReturnType<typeof decideVerification>, obs: { kind: 'order'; order: GatewayOrder } | { kind: 'not_found' }): void {
    switch (d.kind) {
      case 'capture':
        i.status = 'CAPTURED';
        this.capturedEvents.push(i.id);
        this.ledger.push({ kind: 'CHARGE', amount: FEE, ref: `charge:${i.id}`, intentId: i.id, reason: null });
        return;
      case 'duplicate':
        if (obs.kind !== 'order') return;
        i.status = 'DUPLICATE';
        i.orderId ??= obs.order.orderId;
        this.recordDuplicate(i, obs.order.capturedAmountPaise);
        return;
      case 'fail':
        i.status = d.status;
        return;
      case 'dispute':
        i.status = 'DISPUTED';
        return;
      case 'retry_later':
        if (i.status === 'CREATED' && i.orderId) i.status = 'PENDING';
        return;
      case 'noop':
        return;
    }
  }

  protected recordDuplicate(dup: MI, amount: number): void {
    this.ledger.push({ kind: 'CHARGE', amount, ref: `charge:${dup.id}`, intentId: dup.id, reason: null });
    const ref = duplicateRefundRef(dup.id);
    if (!this.refunds.has(ref)) {
      this.refunds.set(ref, { status: 'PENDING', amount, intentId: dup.id });
      this.refundJobs.push(ref);
    }
  }

  private async runRefund(ref: string): Promise<void> {
    const r = this.refunds.get(ref);
    if (!r || r.status !== 'PENDING') return;
    const charge = this.intents.find((i) => i.id === r.intentId)!;
    const res = await this.gw.refund(charge.orderId!, { amountPaise: r.amount, refundRef: ref });
    if (res.kind !== 'ok' || res.status !== 'PROCESSED') return;
    r.status = 'PROCESSED';
    this.refundEvents.push(ref);
    this.ledger.push({ kind: 'REFUND', amount: -r.amount, ref: `refund:${ref}`, intentId: charge.id, reason: 'DUPLICATE_CHARGE' });
  }

  async quiesce(): Promise<void> {
    this.gw.normalise();
    // the gateway announces every capture at least once (retries until acknowledged)
    for (const o of this.gw.orders) {
      if (o.status !== 'CAPTURED') continue;
      const known = [...this.callbacks.values()].some((c) => c.orderId === o.id && c.type === 'payment.captured');
      if (!known) this.ingest({ t: 'callback', order: this.gw.orders.length - 1 - this.gw.orders.indexOf(o), kind: 'captured', dup: false });
    }
    for (let round = 0; round < 8; round++) {
      this.enqueueAllOpenWork();
      await this.drain();
    }
  }

  async snapshot(): Promise<Snapshot> {
    return {
      intents: this.intents.map((i) => ({ id: i.id, status: i.status, orderId: i.orderId })),
      ledger: this.ledger.map((l) => ({ ...l })),
      capturedEvents: [...this.capturedEvents],
      refundEvents: [...this.refundEvents],
      refunds: [...this.refunds].map(([ref, r]) => ({ ref, status: r.status, amount: r.amount, intentId: r.intentId })),
    };
  }
}

/** Order-independent, id-independent comparison form of a snapshot (for the differential test). */
export function normalForm(s: Snapshot): unknown {
  const idx = new Map(s.intents.map((i, n) => [i.id, n]));
  return {
    intents: s.intents.map((i) => `${i.status}${i.orderId ? '+order' : ''}`),
    ledger: s.ledger.map((l) => `${l.kind}:${l.amount}:intent${idx.get(l.intentId)}`).sort(),
    capturedEvents: s.capturedEvents.map((id) => idx.get(id)),
    refundEvents: s.refundEvents.length,
    refunds: s.refunds.map((r) => `${r.status}:${r.amount}:intent${idx.get(r.intentId ?? '')}`).sort(),
  };
}
