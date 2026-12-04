/* Candidate-portal mock refinements, for the pages in pages/portal/.

   Registered BEFORE portal.ts (see lib/mock.ts), and the router answers with the first matching handler, so the handlers below
   take precedence over portal.ts's for the same method and path; everything not redefined here is still answered by portal.ts.
   They share its state (W, scn), so the MockPanel keeps driving them. Nothing here imports portal.ts, which would run it first.

   What is added: withdrawing an application, the candidate's timeline (admit-card versions), payments with refunds and obligations
   in the shape the payments service really returns, an admit-card status that carries reason/message/token, and a fuller inbox.

   Extra switch (remembered for the browser session; `?pay=` with nothing clears it), combine it with the MockPanel's journey:
     ?pay=failed         journey submitted: an earlier payment attempt failed, a new one is possible
     ?pay=disputed       journey submitted: the bank's callback and status check disagree; finance is reviewing
     ?pay=duplicate      journey paid or later: the bank took a second payment; it was recorded and refunded once
     ?pay=refundpending  keys=final: the refund for the upheld objection is requested but not yet processed */
import { DAY, HOUR, MIN, err, hex, iso, mockNow, reg, rng, scn } from './core';
import { CARD, W, advance, atLeast, cardPosition, daysAgo, hoursAgo } from './state';
import type { Intent, LedgerLine } from './state';
import { ME, SHIFT_DEFS, T0, centres, DEFAULT_EXAM } from './world';
import { cardToken, gate, resultDocFor } from './public';

const CAND = ['candidate'] as const;
const EXAM = DEFAULT_EXAM;

/* ------------------------------------------------------------------ switches and private bookkeeping */
const PAY_KEY = 'ph.mock.pay';
function loadPay(): string {
  try {
    const q = new URLSearchParams(location.search).get('pay');
    if (q !== null) {
      if (q) sessionStorage.setItem(PAY_KEY, q);
      else sessionStorage.removeItem(PAY_KEY);
      return q;
    }
    return sessionStorage.getItem(PAY_KEY) ?? '';
  } catch {
    return '';
  }
}
const PAY = loadPay();
/** `?msgs=rich` puts a spread of delivery outcomes in the inbox (failed then WhatsApp, still waiting, no receipt then in-app); remembered like `?pay=`. */
const MSGS = ((): string => {
  try {
    const q = new URLSearchParams(location.search).get('msgs');
    if (q !== null) {
      if (q) sessionStorage.setItem('ph.mock.msgs', q);
      else sessionStorage.removeItem('ph.mock.msgs');
      return q;
    }
    return sessionStorage.getItem('ph.mock.msgs') ?? '';
  } catch {
    return '';
  }
})();

type Reason = 'SEAT_CHANGED' | 'PHOTO_UPDATED';
const X = {
  withdrawnAt: 0,
  withdrawReason: '',
  /** the profile object the withdrawal belongs to; a fresh session builds a new one, which un-withdraws */
  withdrawnFor: null as unknown,
  /** the photograph version when the card was last seen READY; a different one at REPLACED means the photo caused it */
  photoAtReady: undefined as number | undefined,
  /** version -> why that version was replaced */
  reasons: {} as Record<number, Reason>,
};
const isWithdrawn = (): boolean => X.withdrawnAt > 0 && X.withdrawnFor === W.profile && atLeast('submitted');

/** Called by every handler that reports card state: keeps `reasons` right whichever one the page happens to ask first. */
function noteCard(): void {
  advance();
  if (W.stage === 'ready') X.photoAtReady = W.photoVersion;
  if (W.stage === 'replaced' && !X.reasons[W.cardVersion]) X.reasons[W.cardVersion] = W.photoVersion !== (X.photoAtReady ?? W.photoVersion) ? 'PHOTO_UPDATED' : 'SEAT_CHANGED';
}

/** Seat of card version `v`: the seat only moves for versions that replaced a card because the seat changed. */
function seatFor(v: number) {
  let idx = 0;
  for (let k = 2; k <= v; k++) if ((X.reasons[k - 1] ?? 'SEAT_CHANGED') === 'SEAT_CHANGED') idx++;
  const ce = centres()[idx === 0 ? 0 : idx + 1]!;
  const sh = SHIFT_DEFS[ME.shift - 1]!;
  return { centre: { id: ce.centreId, name: ce.name, district: ce.district, address: ce.address }, shift: { ...sh }, seatNo: 214 + idx * 17, accommodations: { groundFloor: !!W.profile?.needs.groundFloor, scribe: !!W.profile?.needs.scribe } };
}
/* An admit card is issued before the examination it admits to: when a scenario puts the exam a week in the past, the card (and the seat
   it names) are a week and a bit in the past too. Before the exam the anchor is "now", as before. */
const FIRST_START = Math.min(...SHIFT_DEFS.map((s) => Date.parse(`${s.date}T${s.startTime}:00+05:30`)));
const ANCHOR = Math.min(T0, FIRST_START - 12 * HOUR);
const issuedAtOf = (v: number): number => ANCHOR - (v > 1 ? 5 * HOUR + (W.cardVersion - v) * HOUR : 52 * HOUR);

/* ------------------------------------------------------------------ application */
function windowOf() {
  const now = mockNow();
  const o = Date.parse(EXAM.applicationOpensAt);
  const c = Date.parse(EXAM.applicationClosesAt);
  return { opensAt: EXAM.applicationOpensAt, closesAt: EXAM.applicationClosesAt, state: now < o ? 'NOT_OPEN' : now >= c ? 'CLOSED' : 'OPEN' };
}

reg('GET', '/api/v1/exams/:examId/applications/me', CAND, () => {
  advance();
  const submitted = atLeast('submitted');
  const complete = atLeast('paid');
  const withdrawn = isWithdrawn();
  const status = withdrawn ? 'WITHDRAWN' : !submitted ? 'DRAFT' : complete ? 'COMPLETE' : 'SUBMITTED';
  const waived = complete && !!W.profile?.waiverClaim;
  const win = windowOf();
  return {
    examId: EXAM.id,
    candidateId: ME.candidateId,
    status,
    rollNo: submitted ? W.rollNo : null,
    feeStatus: complete ? (waived ? 'WAIVED' : 'PAID') : 'PENDING',
    waived,
    feeDue: !submitted ? null : { amountPaise: status === 'SUBMITTED' ? EXAM.feePaise : 0 },
    profile: W.profile ?? {},
    photo: W.photoVersion ? { key: `photos/${EXAM.id}/${ME.candidateId}/v${W.photoVersion}.png`, version: W.photoVersion, sha256: hex(rng(`photo:${W.photoVersion}`), 64) } : null,
    submittedAt: submitted ? new Date(W.submittedAt ?? T0).toISOString() : null,
    completedAt: complete ? daysAgo(20) : null,
    withdrawnAt: withdrawn ? new Date(X.withdrawnAt).toISOString() : null,
    withdrawReason: withdrawn ? X.withdrawReason : null,
    applicationClosesAt: EXAM.applicationClosesAt,
    window: win,
    profileEditable: status === 'DRAFT' && win.state !== 'CLOSED',
  };
});

reg('POST', '/api/v1/exams/:examId/applications/me/withdraw', CAND, (c) => {
  advance();
  if (!atLeast('submitted')) throw err(422, 'NOT_SUBMITTED', 'only a submitted application can be withdrawn; an unsubmitted draft is simply abandoned');
  const reason = String((c.body as { reason?: string }).reason ?? '').trim() || 'withdrawn by the candidate';
  const already = isWithdrawn();
  if (!already) {
    X.withdrawnAt = mockNow();
    X.withdrawReason = reason;
    X.withdrawnFor = W.profile;
  }
  return { candidateId: ME.candidateId, rollNo: W.rollNo, status: 'WITHDRAWN', reason: already ? X.withdrawReason : reason, alreadyWithdrawn: already };
});

/* ------------------------------------------------------------------ admit card: status as the lookup service answers it */
const REASON_TEXT: Record<string, string> = { SEAT_CHANGED: 'your seat or centre changed', PHOTO_UPDATED: 'your photo was updated' };

reg('GET', '/api/v1/exams/:examId/cards/me/status', CAND, () => {
  noteCard();
  if (isWithdrawn()) return { state: 'NOT_RELEASED', reason: 'APPLICATION_WITHDRAWN', message: 'The application was withdrawn, so the admit card has been cancelled.' };
  const s = W.stage;
  if (!atLeast('seated') || s === 'seated') return { state: 'NOT_RELEASED', message: 'Admit cards have not been released for this roll number yet.' };
  if (s === 'queued' || s === 'generating') {
    const p = cardPosition();
    return {
      state: s === 'queued' ? 'QUEUED' : 'GENERATING',
      position: { ordinal: CARD.ordinal, aheadOfYou: p.ahead, runDone: p.runDone, runTotal: CARD.total, etaSeconds: p.eta, ratePerSec: p.rate },
      message: s === 'queued' ? 'Your admit card is waiting to be generated.' : 'Your admit card is being generated.',
    };
  }
  if (s === 'replaced') {
    const reason = X.reasons[W.cardVersion] ?? 'SEAT_CHANGED';
    return { state: 'REPLACED', version: W.cardVersion, reason, message: `Your previous admit card (v${W.cardVersion}) is no longer valid because ${REASON_TEXT[reason]}. A new card is being generated; do not use the old one.` };
  }
  return { state: 'READY', version: W.cardVersion, token: cardToken(W.cardVersion), message: 'Your admit card is ready.', downloadUrl: `/api/v1/exams/${EXAM.id}/cards/me/download`, ...seatFor(W.cardVersion), issuedAt: new Date(issuedAtOf(W.cardVersion)).toISOString() };
});

/* ------------------------------------------------------------------ the candidate's timeline */
interface Entry {
  at: string;
  kind: string;
  title: string;
  detail: Record<string, unknown>;
  traceId: string;
}
reg('GET', '/api/v1/exams/:examId/timeline/me', CAND, () => {
  noteCard();
  const out: Entry[] = [];
  const add = (atMs: number, kind: string, title: string, detail: Record<string, unknown> = {}) => out.push({ at: new Date(atMs).toISOString(), kind, title, detail, traceId: `mock-${hex(rng(`${kind}:${atMs}`), 12)}` });
  if (atLeast('submitted')) {
    const sub = W.submittedAt ?? T0 - 21 * DAY;
    add(sub, 'APPLICATION_SUBMITTED', W.profile?.waiverClaim ? 'Application submitted (fee waiver claimed)' : 'Application submitted', { rollNo: W.rollNo });
    if (atLeast('paid')) {
      add(sub + 4 * MIN, W.profile?.waiverClaim ? 'PAYMENT_WAIVED' : 'PAYMENT_CAPTURED', W.profile?.waiverClaim ? 'Exam fee waived' : `Exam fee of ₹${(EXAM.feePaise / 100).toFixed(2)} received`);
      add(sub + 5 * MIN, 'APPLICATION_COMPLETED', W.profile?.waiverClaim ? 'Application completed (fee waived)' : 'Application completed (fee paid)', { rollNo: W.rollNo });
    }
  }
  if (atLeast('seated') && !isWithdrawn()) {
    const first = seatFor(1);
    add(ANCHOR - 4 * DAY, 'SEAT_ASSIGNED', `Seat assigned: ${first.centre.name} (shift ${ME.shift}, seat ${first.seatNo})`, { shift: ME.shift, seatNo: first.seatNo });
    const issued = atLeast('ready');
    const last = W.cardVersion;
    if (issued) {
      for (let v = 1; v <= last; v++) {
        const seat = seatFor(v);
        const prev = v > 1 ? seatFor(v - 1) : null;
        const at = issuedAtOf(v);
        if (prev && (X.reasons[v - 1] ?? 'SEAT_CHANGED') === 'SEAT_CHANGED') {
          add(at - 20 * MIN, 'SEAT_MOVED', `Seat moved from ${prev.centre.name} (shift ${ME.shift}, seat ${prev.seatNo}) to ${seat.centre.name} (shift ${ME.shift}, seat ${seat.seatNo})`, { previous: { centreId: prev.centre.id, shift: ME.shift, seatNo: prev.seatNo }, centreId: seat.centre.id, shift: ME.shift, seatNo: seat.seatNo });
        }
        // every version but the newest was replaced when the next one was queued; the newest only while a replacement is under way
        if (v < last || W.stage === 'replaced') {
          const reason = X.reasons[v] ?? 'SEAT_CHANGED';
          add(v < last ? issuedAtOf(v + 1) - 18 * MIN : T0 - 2 * MIN, 'CARD_INVALIDATED', `Admit card v${v} invalidated – ${reason === 'SEAT_CHANGED' ? 'seat changed' : 'photo updated'}`, { version: v, reason });
        }
        add(at, 'CARD_ISSUED', `Admit card v${v} issued – ${seat.centre.name}, ${seat.shift.label} (${seat.shift.date} ${seat.shift.startTime}), seat ${seat.seatNo}`, {
          version: v,
          centre: { id: seat.centre.id, name: seat.centre.name, district: seat.centre.district },
          shift: { label: seat.shift.label, date: seat.shift.date, startTime: seat.shift.startTime },
          seatNo: seat.seatNo,
          urgent: v > 1,
        });
      }
      if (W.stage === 'replaced' && (X.reasons[last] ?? 'SEAT_CHANGED') === 'SEAT_CHANGED') {
        const from = seatFor(last);
        const to = seatFor(last + 1);
        add(T0 - 3 * MIN, 'SEAT_MOVED', `Seat moved from ${from.centre.name} (shift ${ME.shift}, seat ${from.seatNo}) to ${to.centre.name} (shift ${ME.shift}, seat ${to.seatNo})`, { previous: { centreId: from.centre.id, shift: ME.shift, seatNo: from.seatNo }, centreId: to.centre.id, shift: ME.shift, seatNo: to.seatNo });
      }
    }
  }
  if (scn.keys === 'final' && atLeast('ready')) {
    add(T0 - 8 * DAY, 'OBJECTION_FILED', 'Objection filed for 2 questions: Q41, Q64', { batchId: 'b_seed1', questions: [41, 64] });
    add(T0 - 6 * DAY + 2 * HOUR, 'OBJECTION_DECIDED', 'Objections decided against key v2: Q41 upheld, Q64 rejected; refund ₹100.00', { keyVersion: 2 });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return { rollNo: W.rollNo, count: out.length, entries: out };
});

/* ------------------------------------------------------------------ payments, in the shape the payments service returns */
interface IntentRec {
  id: string;
  purpose: string;
  refId: string | null;
  status: string;
  amountPaise: number;
  attempt: number;
  orderId: string | null;
  checkoutUrl: string | null;
  capturedAmountPaise: number | null;
  failReason: string | null;
  createdAt: string;
  capturedAt: string | null;
  message?: string;
}
const PENDING_MSG = 'payment pending verification – do not pay again';
const DISPUTE_MSG = 'payment is under review by finance – do not pay again';

function view(i: Intent, attempt: number): IntentRec {
  const noOrder = (i.status === 'CREATED' || i.status === 'PENDING') && !i.orderId;
  return {
    id: i.id,
    purpose: i.purpose,
    refId: i.refId,
    status: i.status,
    amountPaise: i.amountPaise,
    attempt,
    orderId: i.orderId,
    checkoutUrl: i.orderId ? `http://localhost:8201/checkout/${i.orderId}` : null,
    capturedAmountPaise: i.status === 'CAPTURED' ? i.amountPaise : null,
    failReason: null,
    createdAt: i.createdAt,
    capturedAt: i.status === 'CAPTURED' ? i.updatedAt : null,
    ...(noOrder ? { message: PENDING_MSG } : {}),
  };
}

function paymentsView() {
  advance();
  const intents: IntentRec[] = [];
  const nth = new Map<string, number>();
  for (const i of W.intents) {
    const key = `${i.purpose}:${i.refId ?? ''}`;
    nth.set(key, (nth.get(key) ?? 0) + 1);
    intents.push(view(i, nth.get(key)!));
  }
  const ledger: Array<LedgerLine & { purpose: string; refId: string | null; reason: string | null; seq: number }> = W.ledger.map((l) => ({ ...l, purpose: 'EXAM_FEE', refId: null, reason: null, seq: 0 }));
  const refunds: Array<Record<string, unknown>> = [];
  const submitted = atLeast('submitted');
  const feeIntent = W.intents.find((i) => i.purpose === 'EXAM_FEE' && ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'].includes(i.status));

  if (submitted && !atLeast('paid') && !feeIntent) {
    if (PAY === 'failed') {
      intents.push({ id: 'int_failed1', purpose: 'EXAM_FEE', refId: null, status: 'FAILED', amountPaise: EXAM.feePaise, attempt: 1, orderId: 'ord_failed1', checkoutUrl: null, capturedAmountPaise: null, failReason: 'the bank reported the payment as failed', createdAt: hoursAgo(26), capturedAt: null });
    }
    if (PAY === 'disputed') {
      intents.push({ id: 'int_disputed1', purpose: 'EXAM_FEE', refId: null, status: 'DISPUTED', amountPaise: EXAM.feePaise, attempt: 1, orderId: 'ord_disputed1', checkoutUrl: null, capturedAmountPaise: null, failReason: null, createdAt: hoursAgo(3), capturedAt: null, message: DISPUTE_MSG });
    }
  }
  if (PAY === 'duplicate' && atLeast('paid') && !W.profile?.waiverClaim) {
    const first = W.intents.find((i) => i.purpose === 'EXAM_FEE' && i.status === 'CAPTURED');
    const at = new Date(Date.parse(first?.createdAt ?? iso(T0 - 20 * DAY)) + 4 * MIN).toISOString();
    intents.push({ id: 'int_dup1', purpose: 'EXAM_FEE', refId: null, status: 'DUPLICATE', amountPaise: EXAM.feePaise, attempt: 2, orderId: 'ord_dup1', checkoutUrl: null, capturedAmountPaise: EXAM.feePaise, failReason: null, createdAt: at, capturedAt: at });
    ledger.push({ id: 'led_dup_c', kind: 'CHARGE', amountPaise: EXAM.feePaise, ref: 'charge:int_dup1', intentId: 'int_dup1', createdAt: at, purpose: 'EXAM_FEE', refId: null, reason: 'DUPLICATE_CHARGE', seq: 0 });
    const rat = new Date(Date.parse(at) + 40_000).toISOString();
    ledger.push({ id: 'led_dup_r', kind: 'REFUND', amountPaise: -EXAM.feePaise, ref: 'refund:dup:int_dup1', intentId: 'int_dup1', createdAt: rat, purpose: 'EXAM_FEE', refId: null, reason: 'DUPLICATE_CHARGE', seq: 0 });
    refunds.push({ refundRef: 'dup:int_dup1', reason: 'DUPLICATE_CHARGE', purpose: 'EXAM_FEE', refId: null, objectionId: null, amountPaise: EXAM.feePaise, status: 'PROCESSED', requestedAt: at, processedAt: rat });
  }

  // an objection batch the candidate already paid for in the "final key" scenario, with one upheld and one rejected objection
  if (scn.keys === 'final' && atLeast('ready')) {
    intents.push({ id: 'int_obj_seed', purpose: 'OBJECTION_FEE', refId: 'b_seed1', status: 'CAPTURED', amountPaise: 20_000, attempt: 1, orderId: 'ord_seed1', checkoutUrl: null, capturedAmountPaise: 20_000, failReason: null, createdAt: daysAgo(8), capturedAt: daysAgo(8) });
    ledger.push({ id: 'led_obj_c', kind: 'CHARGE', amountPaise: 20_000, ref: 'charge:int_obj_seed', intentId: 'int_obj_seed', createdAt: daysAgo(8), purpose: 'OBJECTION_FEE', refId: 'b_seed1', reason: null, seq: 0 });
    const pending = PAY === 'refundpending';
    if (!pending) ledger.push({ id: 'led_obj_r', kind: 'REFUND', amountPaise: -10_000, ref: 'refund:objection:o_seed_41', intentId: 'int_obj_seed', createdAt: daysAgo(5), purpose: 'OBJECTION_FEE', refId: 'b_seed1', reason: 'OBJECTION_UPHELD', seq: 0 });
    refunds.push({ refundRef: 'objection:o_seed_41', reason: 'OBJECTION_UPHELD', purpose: 'OBJECTION_FEE', refId: 'b_seed1', objectionId: 'o_seed_41', amountPaise: 10_000, status: pending ? 'PENDING' : 'PROCESSED', requestedAt: daysAgo(6), processedAt: pending ? null : daysAgo(5) });
  }

  // objections seeded by `?obj=filed` (paid, not decided yet): the payment they were filed with
  if (W.objections.some((o) => o.batchId === 'b_seed2' && o.status !== 'AWAITING_PAYMENT') && !intents.some((i) => i.refId === 'b_seed2')) {
    intents.push({ id: 'int_obj_seed2', purpose: 'OBJECTION_FEE', refId: 'b_seed2', status: 'CAPTURED', amountPaise: 20_000, attempt: 1, orderId: 'ord_seed2', checkoutUrl: null, capturedAmountPaise: 20_000, failReason: null, createdAt: hoursAgo(2), capturedAt: hoursAgo(2) });
    ledger.push({ id: 'led_obj_c2', kind: 'CHARGE', amountPaise: 20_000, ref: 'charge:int_obj_seed2', intentId: 'int_obj_seed2', createdAt: hoursAgo(2), purpose: 'OBJECTION_FEE', refId: 'b_seed2', reason: null, seq: 0 });
  }

  ledger.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  ledger.forEach((l, i) => (l.seq = i + 1));
  intents.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const live = intents.find((i) => i.purpose === 'EXAM_FEE' && ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'].includes(i.status));
  const feeStatus = live?.status === 'CAPTURED' ? 'PAID' : live?.status === 'WAIVED' ? 'WAIVED' : live?.status === 'DISPUTED' ? 'UNDER_REVIEW' : live ? 'IN_PROGRESS' : 'OPEN';
  const obligations = submitted && !isWithdrawn() ? [{ id: 'obl_fee', purpose: 'EXAM_FEE', refId: null, amountPaise: W.profile?.waiverClaim && atLeast('paid') ? 0 : EXAM.feePaise, status: feeStatus, createdAt: new Date(W.submittedAt ?? T0).toISOString() }] : [];
  const charged = ledger.filter((l) => l.kind === 'CHARGE').reduce((s, l) => s + l.amountPaise, 0);
  const refunded = ledger.filter((l) => l.kind === 'REFUND').reduce((s, l) => s - l.amountPaise, 0);
  return { examId: EXAM.id, candidateId: ME.candidateId, obligations, intents, ledger, refunds, totals: { chargedPaise: charged, refundedPaise: refunded, netPaidPaise: charged - refunded } };
}
reg('GET', '/api/v1/exams/:examId/payments/me', CAND, () => paymentsView());

/* ------------------------------------------------------------------ the inbox */
interface Msg {
  id: string;
  kind: string;
  text: string;
  state: string;
  createdAt: string;
  reachedAt: string | null;
  reachedChannel: string | null;
  channels: Array<{ channel: string; state: string; sentAt: string | null; receiptAt: string | null }>;
}
reg('GET', '/api/v1/exams/:examId/notifications/me', CAND, () => {
  noteCard();
  const out: Msg[] = [];
  const url = location.origin;
  const short = EXAM.shortName;
  const ch = (channel: string, state: string, sentMs: number | null, receiptMs: number | null = null) => ({ channel, state, sentAt: sentMs ? new Date(sentMs).toISOString() : null, receiptAt: receiptMs ? new Date(receiptMs).toISOString() : null });
  const put = (id: string, kind: string, atMs: number, text: string, channels: Msg['channels'], via: string | null) =>
    out.push({ id, kind, text, state: via ? 'REACHED' : 'PENDING', createdAt: new Date(atMs).toISOString(), reachedAt: via ? new Date(atMs + 90_000).toISOString() : null, reachedChannel: via, channels });

  if (atLeast('ready')) {
    const at1 = issuedAtOf(1) + 20_000;
    put('n_card_1', 'CARD_READY', at1, `${short}: Your admit card for ${W.rollNo} is ready. Download: ${url}`, [ch('SMS', 'DELIVERED', at1, at1 + 3_000)], 'SMS');
    for (let v = 2; v <= W.cardVersion; v++) {
      const seat = seatFor(v);
      const at = issuedAtOf(v) + 30_000;
      put(`n_card_${v}`, 'CARD_REISSUED', at, `${short}: New card v${v} ${W.rollNo}: ${seat.centre.name}, Shift ${ME.shift} ${seat.shift.date} ${seat.shift.startTime}, seat ${seat.seatNo}. Your earlier card is invalid. ${url}`, [ch('SMS', 'DELIVERED', at, at + 4_000)], 'SMS');
    }
    if (MSGS === 'rich') {
      const a = ANCHOR - 2 * DAY;
      put('n_x_fb', 'CARD_REISSUED', a, `${short}: New card v1 ${W.rollNo}: your seat was confirmed. Your earlier card is invalid. ${url}`, [ch('SMS', 'FAILED', a), ch('WHATSAPP', 'DELIVERED', a + 95_000, a + 99_000)], 'WHATSAPP');
      const b = ANCHOR - 30 * HOUR;
      put('n_x_wait', 'CARD_READY', b, `${short}: Your admit card for ${W.rollNo} is ready. Download: ${url}`, [ch('SMS', 'SENT', b)], null);
      const c = ANCHOR - 20 * HOUR;
      put('n_x_inapp', 'CARD_REISSUED', c, `${short}: New card v1 ${W.rollNo}: centre details updated. Your earlier card is invalid. ${url}`, [ch('SMS', 'UNKNOWN', c), ch('WHATSAPP', 'NO_RECEIPT', c + 60_000), { channel: 'INAPP', state: 'DELIVERED', sentAt: null, receiptAt: new Date(c + 400_000).toISOString() }], 'INAPP');
    }
  }
  if (scn.keys === 'final' && atLeast('ready')) {
    const at = T0 - 5 * DAY;
    if (PAY !== 'refundpending') put('n_ref41', 'REFUND_ISSUED', at, `${short}: Rs 100.00 refunded because your objection was upheld. Roll ${ME.rollNo}. Status: ${url}`, [ch('SMS', 'DELIVERED', at, at + 3_000)], 'SMS');
  }
  const g = gate();
  if (g.state === 'LIVE') {
    const d1 = resultDocFor(ME.rollNo, ME.name, true);
    const rev = g.revision ?? 1;
    const at1 = Date.parse(rev === 1 ? (g.publishedAt as string) : new Date(T0 - 26 * HOUR).toISOString());
    put('n_res1', 'RESULT', at1 + 20_000, `${short}: Result declared. Roll ${ME.rollNo}: score ${(11920 / 100).toFixed(2)}, rank 4210. See ${url}/results`, [ch('SMS', 'NO_RECEIPT', at1 + 20_000), ch('WHATSAPP', 'DELIVERED', at1 + 140_000, at1 + 162_000)], 'WHATSAPP');
    if (rev === 2) {
      const at2 = Date.parse(g.publishedAt as string);
      put('n_res2', 'RESULT_REVISED', at2 + 15_000, `${short}: Result REVISED (rev 2). Roll ${ME.rollNo}: score ${(d1.marks.normalisedX100 / 100).toFixed(2)} (was 119.20), rank ${d1.rank}, now SELECTED. See ${url}/results`, [ch('SMS', 'DELIVERED', at2 + 15_000, at2 + 19_000)], 'SMS');
    }
  }
  return { examId: EXAM.id, candidateId: ME.candidateId, notifications: out.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
});
