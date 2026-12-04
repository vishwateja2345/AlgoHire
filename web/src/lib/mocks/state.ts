/* The one candidate the mock "is": a journey that advances by what the candidate does and by time, so polling screens visibly move. */
import { DAY, HOUR, STAGES, newTraceId, scn } from './core';
import type { Stage } from './core';
import { ME, T0 } from './world';

export interface Profile {
  name: string;
  dob: string;
  phone: string;
  email: string;
  category: string;
  needs: { groundFloor: boolean; scribe: boolean };
  districtPrefs: string[];
  postPrefs: string[];
  waiverClaim: { category: string; certificateNo: string } | null;
}
export interface Intent {
  id: string;
  purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
  refId: string | null;
  status: 'CREATED' | 'PENDING' | 'CAPTURED' | 'WAIVED' | 'FAILED' | 'EXPIRED' | 'DISPUTED';
  amountPaise: number;
  orderId: string | null;
  createdAt: string;
  updatedAt: string;
  /** mock bookkeeping: when a PENDING intent resolves */
  resolveAt?: number;
}
export interface LedgerLine {
  id: string;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  amountPaise: number;
  ref: string;
  intentId: string | null;
  createdAt: string;
}
export interface ObjectionRow {
  objectionId: string;
  batchId: string;
  shift: number;
  q: number;
  claimed: string;
  reason: string;
  status: 'AWAITING_PAYMENT' | 'FILED' | 'UPHELD' | 'REJECTED';
  filedAgainstVersion: number;
  decidedInVersion?: number;
  note?: string;
  refundPaise?: number;
  createdAt: string;
}

export const ceilMinute = (ms: number): number => Math.ceil(ms / 60_000) * 60_000;

export const defaultProfile = (): Profile => ({
  name: ME.name,
  dob: ME.dob,
  phone: ME.phone,
  email: ME.email,
  category: ME.category,
  needs: { groundFloor: false, scribe: false },
  districtPrefs: ['D01', 'D02', 'D05'],
  postPrefs: ['dept-04-P1', 'dept-01-P2', 'dept-07-P1'],
  waiverClaim: null,
});

export const CARD = { ordinal: 4210, total: 900_000, ratePerSec: 24, speed: 6 };

export const W = {
  stage: scn.journey as Stage,
  stageAt: Date.now(),
  /** natural flow: payments verify, seats are allotted and cards generate by themselves */
  auto: false,
  profile: null as Profile | null,
  photoVersion: 0,
  photoSeed: 'meghana',
  rollNo: null as string | null,
  signedUpAs: null as { sub: string; name: string; email: string } | null,
  submittedAt: null as number | null,
  intents: [] as Intent[],
  ledger: [] as LedgerLine[],
  objections: [] as ObjectionRow[],
  cardVersion: 1,
  cardGenStart: 0,
  cardGenFrom: 0,
  /** which centre the current card names (changes when it is replaced) */
  centreIdx: 0,
  publishAt: ceilMinute(T0 + 120_000),
  keyDeadline: T0 + 3 * DAY,
  orderSeq: 0,
};

const idx = (s: Stage): number => STAGES.indexOf(s);
export const atLeast = (s: Stage): boolean => idx(W.stage) >= idx(s);

export function newIntent(p: Partial<Intent> & Pick<Intent, 'purpose' | 'amountPaise' | 'status'>): Intent {
  const n = ++W.orderSeq;
  const now = new Date().toISOString();
  return { id: `int_${n.toString(36)}${newTraceId().slice(5, 11)}`, refId: null, orderId: p.status === 'CREATED' ? `ord_${newTraceId().slice(5, 15)}` : null, createdAt: now, updatedAt: now, ...p };
}

/** Put the journey in a stage and make every derived thing (profile, payments, seat) agree with it. */
export function setStage(stage: Stage, auto = false): void {
  W.stage = stage;
  W.stageAt = Date.now();
  W.auto = auto;
  const i = idx(stage);
  if (i >= idx('draft') && !W.profile) W.profile = defaultProfile();
  if (stage === 'new') {
    W.profile = null;
    W.photoVersion = 0;
  } else if (!W.photoVersion && i >= idx('draft')) {
    W.photoVersion = 1;
  }
  if (i >= idx('submitted')) {
    W.rollNo = W.rollNo ?? ME.rollNo;
    W.submittedAt = W.submittedAt ?? T0 - 21 * DAY;
  } else {
    W.rollNo = null;
    W.submittedAt = null;
  }
  const waived = !!W.profile?.waiverClaim;
  const fee = 50_000;
  if (i < idx('submitted') || stage === 'submitted') {
    W.intents = W.intents.filter((x) => x.purpose !== 'EXAM_FEE');
    W.ledger = W.ledger.filter((x) => !x.ref.startsWith('charge:int_') && !x.ref.startsWith('waiver:'));
  } else if (stage === 'pending') {
    W.intents = [newIntent({ purpose: 'EXAM_FEE', amountPaise: fee, status: 'PENDING', resolveAt: Date.now() + 9000 })];
    W.ledger = [];
  } else if (waived) {
    const it = newIntent({ purpose: 'EXAM_FEE', amountPaise: 0, status: 'WAIVED' });
    W.intents = [it];
    W.ledger = [{ id: `led_${it.id}`, kind: 'WAIVER', amountPaise: 0, ref: `waiver:${ME.candidateId.slice(0, 8)}`, intentId: it.id, createdAt: new Date(T0 - 20 * DAY).toISOString() }];
  } else if (!W.intents.some((x) => x.purpose === 'EXAM_FEE' && x.status === 'CAPTURED')) {
    const it = newIntent({ purpose: 'EXAM_FEE', amountPaise: fee, status: 'CAPTURED' });
    it.createdAt = it.updatedAt = new Date(T0 - 20 * DAY).toISOString();
    W.intents = [it];
    W.ledger = [{ id: `led_${it.id}`, kind: 'CHARGE', amountPaise: fee, ref: `charge:${it.id}`, intentId: it.id, createdAt: it.createdAt }];
  }
  if (stage === 'generating') {
    W.cardGenStart = Date.now();
    W.cardGenFrom = 600;
  }
  if (stage === 'replaced') {
    W.cardVersion = Math.max(W.cardVersion, 1);
  }
}

/** Timed transitions of the natural flow. Called by every portal handler. */
export function advance(): void {
  const age = Date.now() - W.stageAt;
  const pend = W.intents.find((x) => x.status === 'PENDING' && x.resolveAt && x.resolveAt <= Date.now());
  if (pend) {
    pend.status = 'CAPTURED';
    pend.updatedAt = new Date().toISOString();
    W.ledger.push({ id: `led_${pend.id}`, kind: 'CHARGE', amountPaise: pend.amountPaise, ref: `charge:${pend.id}`, intentId: pend.id, createdAt: pend.updatedAt });
    if (pend.purpose === 'EXAM_FEE' && (W.stage === 'pending' || W.stage === 'submitted')) setStage('paid', true);
  }
  if (!W.auto) {
    if (W.stage === 'generating' && cardPosition().ahead <= 0) setStage('ready');
    return;
  }
  if (W.stage === 'paid' && age > 5000) setStage('seated', true);
  else if (W.stage === 'queued' && age > 9000) setStage('generating', true);
  else if (W.stage === 'generating' && cardPosition().ahead <= 0) setStage('ready', true);
  else if (W.stage === 'replaced' && age > 8000) {
    W.cardVersion += 1;
    W.centreIdx += 1;
    setStage('ready', true);
  }
}

export function cardPosition(): { runDone: number; ahead: number; rate: number; eta: number } {
  if (W.stage === 'queued') return { runDone: 0, ahead: CARD.ordinal, rate: CARD.ratePerSec, eta: Math.ceil(CARD.ordinal / CARD.ratePerSec) };
  const rate = CARD.ratePerSec * CARD.speed;
  const done = Math.min(CARD.ordinal, W.cardGenFrom + ((Date.now() - W.cardGenStart) / 1000) * rate);
  const ahead = Math.max(0, CARD.ordinal - Math.floor(done));
  return { runDone: Math.floor(done), ahead, rate, eta: Math.ceil(ahead / rate) };
}

/** a fresh session for a given account */
export function startSession(kind: 'demo' | 'registered', who?: { sub: string; name: string; email: string }): void {
  W.intents = [];
  W.ledger = [];
  W.objections = [];
  W.cardVersion = 1;
  W.centreIdx = 0;
  W.photoVersion = 0;
  W.profile = null;
  W.rollNo = null;
  W.signedUpAs = kind === 'registered' ? (who ?? null) : null;
  if (kind === 'registered') {
    setStage('new', true);
    W.auto = true;
  } else {
    setStage(scn.journey, scn.journey === 'new' || scn.journey === 'draft' || scn.journey === 'submitted' ? true : false);
    if (scn.journey === 'queued' || scn.journey === 'replaced' || scn.journey === 'pending' || scn.journey === 'paid') W.auto = true;
  }
}

export const hoursAgo = (h: number): string => new Date(T0 - h * HOUR).toISOString();
export const daysAgo = (d: number): string => new Date(T0 - d * DAY).toISOString();

// the demo candidate's journey starts where the scenario says
startSession('demo');
