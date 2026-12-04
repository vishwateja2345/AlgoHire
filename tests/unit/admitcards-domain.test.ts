import { describe, expect, it } from 'vitest';
import { decide, eligible, nextVersion, releaseReason, sameSeat } from '../../services/admitcards/domain';
import type { CandidateState, DecideOptions, LiveCard, SeatState } from '../../services/admitcards/domain';

const cand = (o: Partial<CandidateState> = {}): CandidateState => ({ status: 'ACTIVE', completed: true, photoKey: 'photos/a-v1.png', photoVersion: 1, ...o });
const seat = (o: Partial<SeatState> = {}): SeatState => ({ centreId: 'C-001', shift: 1, seatNo: 10, ground: false, scribe: false, released: false, centreCancelled: false, ...o });
const live = (o: Partial<LiveCard> = {}): LiveCard => ({ version: 1, status: 'ISSUED', seat: { centreId: 'C-001', shift: 1, seatNo: 10, ground: false, scribe: false }, photoVersion: 1, ...o });
const opts = (o: Partial<DecideOptions> = {}): DecideOptions => ({ hasHistory: false, planning: false, ...o });

describe('admit card state machine (pure)', () => {
  it('keeps a card that matches the candidate, their seat and their photo', () => {
    expect(decide(cand(), seat(), live(), opts())).toEqual({ kind: 'KEEP' });
    expect(decide(cand(), seat(), live({ status: 'QUEUED' }), opts())).toEqual({ kind: 'KEEP' });
  });

  describe('reissue on seat change', () => {
    it.each([
      ['another seat number', seat({ seatNo: 11 })],
      ['another centre', seat({ centreId: 'C-002' })],
      ['another shift', seat({ shift: 2 })],
      ['ground-floor need added', seat({ ground: true })],
      ['scribe need added', seat({ scribe: true })],
    ])('%s -> REPLACE (SEAT_CHANGED)', (_n, s) => {
      expect(decide(cand(), s, live(), opts())).toEqual({ kind: 'REPLACE', reason: 'SEAT_CHANGED' });
    });
    it('a QUEUED (never issued) card is replaced the same way', () => {
      expect(decide(cand(), seat({ seatNo: 99 }), live({ status: 'QUEUED' }), opts())).toEqual({ kind: 'REPLACE', reason: 'SEAT_CHANGED' });
    });
  });

  it('reissue on a newer photo -> REPLACE (PHOTO_UPDATED); an older/equal one is KEEP', () => {
    expect(decide(cand({ photoVersion: 2 }), seat(), live({ photoVersion: 1 }), opts())).toEqual({ kind: 'REPLACE', reason: 'PHOTO_UPDATED' });
    expect(decide(cand({ photoVersion: 1 }), seat(), live({ photoVersion: 1 }), opts())).toEqual({ kind: 'KEEP' });
  });

  it('seat change wins over photo change when both differ (one replacement either way)', () => {
    expect(decide(cand({ photoVersion: 3 }), seat({ seatNo: 5 }), live(), opts())).toEqual({ kind: 'REPLACE', reason: 'SEAT_CHANGED' });
  });

  describe('invalidation without replacement', () => {
    it('withdrawn candidate: card is WITHDRAWN', () => {
      expect(decide(cand({ status: 'WITHDRAWN' }), seat(), live(), opts())).toEqual({ kind: 'INVALIDATE', status: 'WITHDRAWN', reason: 'WITHDRAWN' });
    });
    it('withdrawal beats every other difference', () => {
      expect(decide(cand({ status: 'WITHDRAWN', photoVersion: 9 }), seat({ seatNo: 1 }), live(), opts())).toEqual({ kind: 'INVALIDATE', status: 'WITHDRAWN', reason: 'WITHDRAWN' });
    });
    it.each([
      ['no seat any more', null],
      ['seat released', seat({ released: true })],
      ['centre cancelled', seat({ centreCancelled: true })],
    ])('%s: card is SUPERSEDED (SEAT_CHANGED), nothing replaces it', (_n, s) => {
      expect(decide(cand(), s, live(), opts())).toEqual({ kind: 'INVALIDATE', status: 'SUPERSEDED', reason: 'SEAT_CHANGED' });
    });
    it('a seat released because the candidate withdrew is recorded as WITHDRAWN', () => {
      expect(decide(cand(), seat({ released: true }), live(), opts({ seatLostAs: 'WITHDRAWN' }))).toEqual({ kind: 'INVALIDATE', status: 'WITHDRAWN', reason: 'WITHDRAWN' });
      expect(releaseReason(true, 'whatever')).toBe('WITHDRAWN');
      expect(releaseReason(false, 'Candidate WITHDRAWN')).toBe('WITHDRAWN');
      expect(releaseReason(false, 'disqualified')).toBe('WITHDRAWN');
      expect(releaseReason(false, 'centre closed')).toBe('SEAT_CHANGED');
    });
  });

  describe('no live card', () => {
    it('events never create a first card (a release does): no history -> KEEP', () => {
      expect(decide(cand(), seat(), null, opts())).toEqual({ kind: 'KEEP' });
    });
    it('a candidate who had a card and now has a (new) seat gets a new one from the event', () => {
      expect(decide(cand(), seat(), null, opts({ hasHistory: true }))).toEqual({ kind: 'CREATE' });
    });
    it('the planner creates cards for every entitled candidate', () => {
      expect(decide(cand(), seat(), null, opts({ planning: true }))).toEqual({ kind: 'CREATE' });
    });
    it.each([
      ['withdrawn', cand({ status: 'WITHDRAWN' }), seat()],
      ['application not completed', cand({ completed: false }), seat()],
      ['no photo', cand({ photoKey: null }), seat()],
      ['no seat', cand(), null],
      ['seat released', cand(), seat({ released: true })],
      ['centre cancelled', cand(), seat({ centreCancelled: true })],
    ])('%s: never entitled to a card, even when planning', (_n, c, s) => {
      expect(eligible(c, s)).toBe(false);
      expect(decide(c, s, null, opts({ planning: true, hasHistory: true }))).toEqual({ kind: 'KEEP' });
    });
  });

  it('force (operator heal / printed details changed) replaces even a current card', () => {
    expect(decide(cand(), seat(), live(), opts({ force: 'REISSUED' }))).toEqual({ kind: 'REPLACE', reason: 'REISSUED' });
  });

  it('seat equality covers centre, shift, seat number and both accommodations', () => {
    const s = { centreId: 'C-001', shift: 1, seatNo: 10, ground: false, scribe: false };
    expect(sameSeat(s, { ...s })).toBe(true);
    for (const patch of [{ centreId: 'x' }, { shift: 2 }, { seatNo: 11 }, { ground: true }, { scribe: true }]) expect(sameSeat(s, { ...s, ...patch })).toBe(false);
  });

  it('versions only ever go up', () => {
    expect(nextVersion(0)).toBe(1);
    expect(nextVersion(7)).toBe(8);
  });
});
