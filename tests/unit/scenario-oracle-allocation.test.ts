import { describe, expect, it } from 'vitest';
import { auditAllocation, diffSeats } from '../../scenarios/lib/oracle-allocation';
import type { OracleApplicant, OracleCentre, OracleSeat } from '../../scenarios/lib/oracle-allocation';

/**
 * The scenario runner trusts the allocation oracle, so the oracle itself must be able to FAIL: each rule is shown to fire on a board that
 * breaks it (and to stay quiet on the legal neighbour of that board).
 */
const centre = (centreId: string, district: string, seatsPerShift: number, groundSeats = 1, scribeSlots = 1, status = 'ACTIVE'): OracleCentre => ({ centreId, district, status, seatsPerShift, groundSeats, scribeSlots });
const person = (n: number, prefs: string[], needs: { groundFloor?: boolean; scribe?: boolean } = {}): OracleApplicant => ({
  candidateId: `c${n}`,
  rollNo: `SG26${String(n).padStart(6, '0')}`,
  submittedAt: `2026-11-0${n}T10:00:00.000Z`,
  prefs,
  groundFloor: needs.groundFloor ?? false,
  scribe: needs.scribe ?? false,
});
const seat = (candidateId: string, centreId: string, seatNo: number, o: Partial<OracleSeat & { assignmentVersion: number }> = {}): OracleSeat & { assignmentVersion: number } => ({
  candidateId,
  centreId,
  shift: 1,
  seatNo,
  ground: false,
  scribe: false,
  fallback: false,
  assignmentVersion: 1,
  ...o,
});
const rules = (r: { violations: Array<{ rule: string }> }): string[] => r.violations.map((v) => v.rule.split(':')[0]!);

describe('auditAllocation can fail', () => {
  const centres = [centre('C-1', 'D01', 3, 1, 1)];
  const people = [person(1, ['D01']), person(2, ['D01']), person(3, ['D01', 'D02'])];
  const legal = [seat('c1', 'C-1', 2), seat('c2', 'C-1', 3), seat('c3', 'C-1', 1)];
  const audit = (over: { seats?: typeof legal; applicants?: OracleApplicant[]; centres?: OracleCentre[]; replayGeneral?: boolean } = {}) =>
    auditAllocation({ applicants: over.applicants ?? people, centres: over.centres ?? centres, shifts: [1], seats: over.seats ?? legal, replayGeneral: over.replayGeneral ?? false });

  it('accepts a legal board', () => {
    expect(audit().violations).toEqual([]);
  });

  it('flags an overfilled slot, a reused seat number and a seat in a cancelled centre', () => {
    const over = audit({ seats: [...legal, seat('c4', 'C-1', 4)], applicants: [...people, person(4, ['D01'])] });
    expect(rules(over)).toEqual(expect.arrayContaining(['CAPACITY', 'SEAT_NUMBER_RANGE']));
    expect(rules(audit({ seats: [seat('c1', 'C-1', 2), seat('c2', 'C-1', 2), seat('c3', 'C-1', 1)] }))).toContain('SEAT_NUMBER_REUSED');
    expect(rules(audit({ centres: [centre('C-1', 'D01', 3, 1, 1, 'CANCELLED')] }))).toContain('CANCELLED_CENTRE');
  });

  it('flags a ground-floor need on an upper-floor seat and a scribe need without a scribe unit', () => {
    const needy = [person(1, ['D01'], { groundFloor: true }), person(2, ['D01'], { scribe: true }), people[2]!];
    expect(rules(audit({ applicants: needy }))).toEqual(expect.arrayContaining(['GROUND_NEED', 'SCRIBE_NEED']));
    expect(rules(audit({ applicants: needy, seats: [seat('c1', 'C-1', 1), seat('c2', 'C-1', 2, { scribe: true }), seat('c3', 'C-1', 3)] }))).toEqual([]);
  });

  it('an accessibility need may stay unmet only when no slot has the ground seat / scribe unit free', () => {
    const lane = [person(1, ['D01'], { groundFloor: true }), person(2, ['D01'])];
    const oneGround = [centre('C-1', 'D01', 3, 1, 0)];
    // the ground seat (seat 1) is free and the needy candidate has no seat at all: a violation
    expect(rules(audit({ applicants: lane, centres: oneGround, seats: [seat('c2', 'C-1', 2)] }))).toContain('ACCESSIBILITY_UNMET');
    // a general candidate sits on the only ground seat: nothing can serve the need any more, so nothing is flagged (a top-up cannot reshuffle)
    expect(rules(audit({ applicants: lane, centres: oneGround, seats: [seat('c2', 'C-1', 1)] }))).not.toContain('ACCESSIBILITY_UNMET');
    // both needs in ONE slot: a free ground seat in one slot and a free scribe unit only in another does not serve a candidate who needs both
    const both = [person(1, ['D01'], { groundFloor: true, scribe: true })];
    const split = [centre('C-1', 'D01', 2, 1, 0), centre('C-2', 'D01', 2, 0, 1)];
    expect(rules(audit({ applicants: both, centres: split, seats: [] }))).not.toContain('ACCESSIBILITY_UNMET');
    expect(rules(audit({ applicants: both, centres: [centre('C-1', 'D01', 2, 1, 1)], seats: [] }))).toContain('ACCESSIBILITY_UNMET');
  });

  it('maximality: a general candidate is never left unseated while a seat is free', () => {
    expect(rules(audit({ seats: [seat('c1', 'C-1', 2), seat('c2', 'C-1', 3)] }))).toContain('MAXIMALITY');
  });

  it('preference fairness and the replay judge a FULL result only (replayGeneral false skips them)', () => {
    // c3 prefers D01 first but sits in D02 while D01 has a free seat: wrong for a FULL result, irrelevant after a cancellation
    const two = [centre('C-1', 'D01', 3, 1, 1), centre('C-2', 'D02', 3, 1, 1)];
    const seats = [seat('c1', 'C-1', 2), seat('c2', 'C-1', 3), seat('c3', 'C-2', 1)];
    expect(rules(audit({ centres: two, seats, replayGeneral: true }))).toEqual(expect.arrayContaining(['PREFERENCE']));
    expect(rules(audit({ centres: two, seats, replayGeneral: false }))).not.toContain('PREFERENCE');
  });
});

describe('diffSeats can fail: nobody else moves', () => {
  const before = [seat('a', 'C-1', 1), seat('b', 'C-1', 2), seat('c', 'C-2', 1)];
  const moved = (over: Array<ReturnType<typeof seat>>) => before.map((s) => over.find((o) => o.candidateId === s.candidateId) ?? s);

  it('accepts an untouched board and an allowed move with the version raised by one', () => {
    expect(diffSeats({ before, after: before })).toMatchObject({ ok: true, unchanged: 3, moved: 0 });
    const ok = diffSeats({ before, after: moved([seat('a', 'C-2', 2, { assignmentVersion: 2 })]), mayMove: (id) => id === 'a' });
    expect(ok).toMatchObject({ ok: true, unchanged: 2, moved: 1 });
  });

  it('flags a candidate who was moved without permission', () => {
    expect(rules(diffSeats({ before, after: moved([seat('b', 'C-2', 2, { assignmentVersion: 2 })]), mayMove: (id) => id === 'a' }))).toEqual(['DISTURBED']);
  });

  it('flags an untouched candidate whose row was rewritten (a new assignment version) and a mover whose version did not grow by one', () => {
    expect(rules(diffSeats({ before, after: moved([seat('b', 'C-1', 2, { assignmentVersion: 2 })]) }))).toEqual(['REWRITTEN']);
    expect(rules(diffSeats({ before, after: moved([seat('a', 'C-2', 2, { assignmentVersion: 3 })]), mayMove: () => true }))).toEqual(['VERSION']);
  });

  it('flags a lost seat and a seat nobody was allowed to get, and accepts both when the operation may do them', () => {
    const lost = before.filter((s) => s.candidateId !== 'a');
    expect(rules(diffSeats({ before, after: lost }))).toEqual(['LOST_SEAT']);
    expect(diffSeats({ before, after: lost, mayLose: (id) => id === 'a' }).ok).toBe(true);
    const gained = [...before, seat('z', 'C-2', 2)];
    expect(rules(diffSeats({ before, after: gained }))).toEqual(['NEW_SEAT']);
    expect(diffSeats({ before, after: gained, maySeat: (id) => id === 'z' })).toMatchObject({ ok: true, newlySeated: 1 });
  });
});
