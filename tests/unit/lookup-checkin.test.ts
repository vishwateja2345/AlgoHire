import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { cardFactsOf, centreBodyOf, decideByRoll, decideByToken } from '../../services/lookup/checkin';
import type { CardFacts, CardRow, CheckinBody } from '../../services/lookup/checkin';

const X = 'ex-1';
const SHIFT = { id: 2, label: 'Shift 2', date: '2027-02-02', startTime: '14:30', endTime: '17:30' };
const HERE = { id: 'C-001', name: 'Tirupati Engineering College 1', district: 'Tirupati' };
const ELSEWHERE = { id: 'C-009', name: 'Kurnool Polytechnic', district: 'Kurnool' };
const claims = { candidateId: 'c-1', version: 1 };

const card = (over: Partial<CardFacts> = {}): CardFacts => ({
  candidateId: 'c-1',
  rollNo: 'SG26000001',
  version: 1,
  status: 'VALID',
  reason: null,
  invalidatedAtMs: null,
  centre: HERE,
  shift: SHIFT,
  seatNo: 17,
  ...over,
});
const here = { centreId: 'C-001' };

describe('exam-day check-in: the decision at the door', () => {
  it('admits a valid card of this centre and shift with the roll number and seat to compare with the printed card', () => {
    const b = decideByToken(X, claims, card(), { ...here, shift: 2 });
    expect(b).toMatchObject({ decision: 'ADMIT', admit: true, rollNo: 'SG26000001', seatNo: 17, cardVersion: 1, centre: HERE, shift: SHIFT });
    expect(b.message).toContain('seat 17');
  });

  it('accepts any shift of the centre when the desk has not chosen one', () => {
    expect(decideByToken(X, claims, card(), here).decision).toBe('ADMIT');
  });

  it('a card of another centre is refused with that centre named and nothing about the holder', () => {
    const b = decideByToken(X, claims, card({ centre: ELSEWHERE }), here);
    expect(b.decision).toBe('WRONG_CENTRE');
    expect(b.admit).toBe(false);
    expect(b.centre).toEqual({ name: ELSEWHERE.name, district: ELSEWHERE.district });
    expect(b.message).toContain('Kurnool Polytechnic');
    for (const field of ['rollNo', 'seatNo', 'cardVersion']) expect(b).not.toHaveProperty(field);
  });

  it('a card for another shift of this centre is refused, and says which shift it is for', () => {
    const b = decideByToken(X, claims, card(), { ...here, shift: 1 });
    expect(b).toMatchObject({ decision: 'WRONG_SHIFT', admit: false, rollNo: 'SG26000001', seatNo: 17, shift: SHIFT });
    expect(b.message).toContain('Shift 2');
  });

  it('a replaced card says when and why, and shows the roll number only at its own centre', () => {
    const replaced = card({ status: 'SUPERSEDED', reason: 'SEAT_CHANGED', invalidatedAtMs: Date.parse('2027-01-20T10:00:00Z') });
    const own = decideByToken(X, claims, replaced, here);
    expect(own).toMatchObject({ decision: 'REPLACED', admit: false, reason: 'SEAT_CHANGED', invalidatedAt: '2027-01-20T10:00:00.000Z', rollNo: 'SG26000001' });
    expect(own.message).toContain('replaced');
    const other = decideByToken(X, claims, { ...replaced, centre: ELSEWHERE }, here);
    expect(other.decision).toBe('REPLACED');
    for (const field of ['rollNo', 'seatNo']) expect(other).not.toHaveProperty(field);
    expect(other.centre).toEqual({ name: ELSEWHERE.name, district: ELSEWHERE.district });
  });

  it('a withdrawn application is a different answer from a replaced card', () => {
    const b = decideByToken(X, claims, card({ status: 'WITHDRAWN', reason: 'WITHDRAWN', invalidatedAtMs: 1 }), here);
    expect(b).toMatchObject({ decision: 'WITHDRAWN', admit: false, reason: 'WITHDRAWN' });
    expect(b.message).toContain('withdrawn');
  });

  it('a forged token, an unprojected card and a token that does not belong to its row all look the same', () => {
    const forged = decideByToken(X, null, card(), here);
    const unprojected = decideByToken(X, claims, null, here);
    const mismatched = decideByToken(X, { candidateId: 'c-2', version: 1 }, card(), here);
    const stale = decideByToken(X, { candidateId: 'c-1', version: 2 }, card(), here);
    for (const b of [forged, unprojected, mismatched, stale]) expect(b).toEqual({ examId: X, decision: 'NOT_RECOGNISED', admit: false, message: forged.message });
  });

  it('a card the read model holds no centre or shift for cannot admit anybody', () => {
    expect(decideByToken(X, claims, card({ centre: null }), here).decision).toBe('NOT_RECOGNISED');
    expect(decideByToken(X, claims, card({ shift: null }), here).decision).toBe('NOT_RECOGNISED');
  });

  it('by roll number: an unknown roll, a roll seated elsewhere and a card that is no longer valid get ONE identical answer', () => {
    const unknown = decideByRoll(X, null, here);
    const elsewhere = decideByRoll(X, card({ centre: ELSEWHERE }), here);
    const replaced = decideByRoll(X, card({ status: 'SUPERSEDED', reason: 'REISSUED' }), here);
    expect(unknown).toMatchObject({ decision: 'NOT_RECOGNISED', admit: false });
    expect(elsewhere).toEqual(unknown);
    expect(replaced).toEqual(unknown);
    expect(decideByRoll(X, card(), { ...here, shift: 2 }).decision).toBe('ADMIT');
    expect(decideByRoll(X, card(), { ...here, shift: 3 }).decision).toBe('WRONG_SHIFT');
  });

  it('PROPERTY: whatever the card and the desk, only an admit-able card admits, and nobody learns a roll number or seat of another centre', () => {
    const centreArb = fc.constantFrom(HERE, ELSEWHERE, null);
    const cardArb = fc.record({
      status: fc.constantFrom('VALID', 'SUPERSEDED', 'WITHDRAWN') as fc.Arbitrary<CardFacts['status']>,
      reason: fc.constantFrom(null, 'SEAT_CHANGED', 'PHOTO_UPDATED', 'REISSUED', 'WITHDRAWN') as fc.Arbitrary<CardFacts['reason']>,
      centre: centreArb,
      shift: fc.constantFrom(SHIFT, { ...SHIFT, id: 1, label: 'Shift 1' }, null),
      seatNo: fc.option(fc.integer({ min: 1, max: 1200 }), { nil: null }),
      invalidatedAtMs: fc.option(fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }), { nil: null }),
    });
    const queryArb = fc.record({ centreId: fc.constantFrom('C-001', 'C-009', 'C-404'), shift: fc.option(fc.constantFrom(1, 2, 3), { nil: undefined }) });
    fc.assert(
      fc.property(cardArb, queryArb, fc.boolean(), (over, q, byToken) => {
        const c = card(over);
        const query = q.shift === undefined ? { centreId: q.centreId } : { centreId: q.centreId, shift: q.shift };
        const b: CheckinBody = byToken ? decideByToken(X, claims, c, query) : decideByRoll(X, c, query);
        const ownCentre = c.centre !== null && c.centre.id === q.centreId;
        const shiftOk = q.shift === undefined || (c.shift !== null && c.shift.id === q.shift);
        // admits exactly when the card is valid, is for this centre, and for the chosen shift
        expect(b.admit).toBe(b.decision === 'ADMIT');
        expect(b.admit).toBe(c.status === 'VALID' && ownCentre && c.shift !== null && shiftOk);
        // a roll number or seat leaves only for a card of the caller's own centre
        if (b.rollNo !== undefined || b.seatNo !== undefined) expect(ownCentre).toBe(true);
        // an answer carries only these fields: no candidate id, name, photo, date of birth, contact details or accommodations
        const allowed = new Set(['examId', 'decision', 'admit', 'message', 'rollNo', 'seatNo', 'cardVersion', 'centre', 'shift', 'reason', 'invalidatedAt']);
        for (const key of Object.keys(b)) expect(allowed.has(key), key).toBe(true);
        for (const key of Object.keys(b.centre ?? {})) expect(['id', 'name', 'district']).toContain(key);
        for (const key of Object.keys(b.shift ?? {})) expect(['id', 'label', 'date', 'startTime', 'endTime']).toContain(key);
        expect(JSON.stringify(b)).not.toContain(c.candidateId);
        expect(b.message.length).toBeGreaterThan(0);
      }),
      { numRuns: 400 },
    );
  });
});

describe('exam-day check-in: rows to facts', () => {
  const row = (over: Partial<CardRow> = {}): CardRow => ({
    candidate_id: 'c-1',
    roll_no: 'SG26000001',
    version: 2,
    status: 'VALID',
    reason: null,
    invalidated_at: null,
    superseded_at: null,
    centre: { id: 'C-001', name: 'Tirupati Engineering College 1', district: 'D01', address: '167, Temple Street' },
    shift: SHIFT,
    seat_no: 1,
    ...over,
  });

  it('keeps only what a decision needs from the stored card', () => {
    const f = cardFactsOf(row());
    // the stored district code is turned into the name a person reads
    expect(f).toEqual({ candidateId: 'c-1', rollNo: 'SG26000001', version: 2, status: 'VALID', reason: null, invalidatedAtMs: null, centre: { id: 'C-001', name: 'Tirupati Engineering College 1', district: 'Tirupati' }, shift: SHIFT, seatNo: 1 });
    expect(JSON.stringify(f)).not.toContain('Temple Street');
  });

  it('a replaced card is dated by its invalidation, or by the newer card that superseded it', () => {
    const at = new Date('2027-01-20T10:00:00Z');
    expect(cardFactsOf(row({ status: 'SUPERSEDED', reason: 'SEAT_CHANGED', invalidated_at: at })).invalidatedAtMs).toBe(at.getTime());
    expect(cardFactsOf(row({ status: 'SUPERSEDED', superseded_at: at })).invalidatedAtMs).toBe(at.getTime());
  });

  it('tolerates a card issued before the read model learned its centre or shift', () => {
    const f = cardFactsOf(row({ centre: null, shift: { id: 'x' }, seat_no: 'A1' }));
    expect(f).toMatchObject({ centre: null, shift: null, seatNo: null });
  });

  it('the centre header names an exam the read model has not seen by its id, with no shifts', () => {
    const r = { centre_id: 'C-001', name: 'Tirupati Engineering College 1', district: 'D01', address: '167, Temple Street', exam_name: null, shifts: null };
    expect(centreBodyOf(X, r)).toEqual({ examId: X, centre: { id: 'C-001', name: 'Tirupati Engineering College 1', district: 'Tirupati', address: '167, Temple Street' }, exam: { name: X, shifts: [] } });
    expect(centreBodyOf(X, { ...r, district: 'Somewhere Else' }).centre.district).toBe('Somewhere Else');
    expect(centreBodyOf(X, { ...r, exam_name: 'Combined Recruitment Examination', shifts: [SHIFT, { id: 'bad' }] }).exam).toEqual({ name: 'Combined Recruitment Examination', shifts: [SHIFT] });
  });
});
