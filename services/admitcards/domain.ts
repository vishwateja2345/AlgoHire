/**
 * The admit card lifecycle as a PURE function: given what we know about a candidate, their seat and their
 * live card (if any), what must happen to the card? No I/O here, so the rules are unit- and property-tested
 * exhaustively; reissue.ts applies the decision with set-based SQL under a per-candidate lock.
 *
 * A candidate has at most one live card (QUEUED or ISSUED). Every other version is SUPERSEDED or WITHDRAWN
 * and therefore invalid - including its QR code.
 */

export type CardStatus = 'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN';
export type LiveStatus = 'QUEUED' | 'ISSUED';
export type InvalidReason = 'SEAT_CHANGED' | 'PHOTO_UPDATED' | 'WITHDRAWN' | 'REISSUED';

export interface SeatSnapshot {
  centreId: string;
  shift: number;
  seatNo: number;
  ground: boolean;
  scribe: boolean;
}

export interface CandidateState {
  status: 'ACTIVE' | 'WITHDRAWN';
  /** false while we only know the candidate from an out-of-order photo/withdrawal event */
  completed: boolean;
  photoKey: string | null;
  photoVersion: number;
}

export interface SeatState extends SeatSnapshot {
  released: boolean;
  centreCancelled: boolean;
}

export interface LiveCard {
  version: number;
  status: LiveStatus;
  seat: SeatSnapshot;
  photoVersion: number;
}

export type Decision =
  | { kind: 'KEEP' }
  /** no live card and the candidate is entitled to one: queue version last+1 */
  | { kind: 'CREATE' }
  /** the live card must stop being valid and nothing replaces it (withdrawn, seat gone) */
  | { kind: 'INVALIDATE'; status: 'SUPERSEDED' | 'WITHDRAWN'; reason: InvalidReason }
  /** the live card stops being valid and a new version (seat + photo as of now) is queued */
  | { kind: 'REPLACE'; reason: InvalidReason };

export interface DecideOptions {
  /** the candidate has had a card before (any version): events may then re-create one without a release */
  hasHistory: boolean;
  /** called by the planner: a candidate that is entitled to a card and has none gets one */
  planning: boolean;
  /** operator/heal-driven: replace the live card even if it looks current */
  force?: InvalidReason;
  /** how to record the loss of the seat (a seat.released that says the candidate withdrew is a WITHDRAWN card) */
  seatLostAs?: 'WITHDRAWN' | 'SEAT_CHANGED';
}

export const sameSeat = (a: SeatSnapshot, b: SeatSnapshot): boolean =>
  a.centreId === b.centreId && a.shift === b.shift && a.seatNo === b.seatNo && a.ground === b.ground && a.scribe === b.scribe;

/** Entitled to a card right now: a known, active candidate with a photo and a valid (non-released, non-cancelled-centre) seat. */
export function eligible(c: CandidateState, seat: SeatState | null): boolean {
  return c.status === 'ACTIVE' && c.completed && c.photoKey !== null && seat !== null && !seat.released && !seat.centreCancelled;
}

export function decide(c: CandidateState, seat: SeatState | null, live: LiveCard | null, o: DecideOptions): Decision {
  if (!live) {
    if (!eligible(c, seat)) return { kind: 'KEEP' };
    return o.planning || o.hasHistory ? { kind: 'CREATE' } : { kind: 'KEEP' };
  }
  if (c.status === 'WITHDRAWN') return { kind: 'INVALIDATE', status: 'WITHDRAWN', reason: 'WITHDRAWN' };
  // the seat is gone: the card stops being valid; a later seat.assigned re-creates one (hasHistory)
  if (!seat || seat.released || seat.centreCancelled) {
    return o.seatLostAs === 'WITHDRAWN'
      ? { kind: 'INVALIDATE', status: 'WITHDRAWN', reason: 'WITHDRAWN' }
      : { kind: 'INVALIDATE', status: 'SUPERSEDED', reason: 'SEAT_CHANGED' };
  }
  if (!eligible(c, seat)) return { kind: 'INVALIDATE', status: 'SUPERSEDED', reason: o.force ?? 'REISSUED' };
  if (o.force) return { kind: 'REPLACE', reason: o.force };
  if (!sameSeat(live.seat, seat)) return { kind: 'REPLACE', reason: 'SEAT_CHANGED' };
  if (live.photoVersion !== c.photoVersion) return { kind: 'REPLACE', reason: 'PHOTO_UPDATED' };
  return { kind: 'KEEP' };
}

/** Next card version for a candidate: strictly increasing, never reused. */
export const nextVersion = (lastVersion: number): number => lastVersion + 1;

/**
 * The reason recorded for a seat.released: a withdrawal is a WITHDRAWN card, any other loss of the seat
 * is a SEAT_CHANGED one.
 */
export function releaseReason(candidateWithdrawn: boolean, releaseText: string): 'WITHDRAWN' | 'SEAT_CHANGED' {
  return candidateWithdrawn || /withdr|disqual/i.test(releaseText) ? 'WITHDRAWN' : 'SEAT_CHANGED';
}
