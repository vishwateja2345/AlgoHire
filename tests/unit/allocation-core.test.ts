import { describe, expect, it } from 'vitest';
import { allocCheckResult, allocate, reallocate } from '@ph/domain';
import type { AllocApplicant, AllocAssignment, AllocSlot } from '@ph/domain';
import { ccode, dcode, makeApplicants, makeBoard, mulberry32, shuffled } from './allocation-helpers';

const app = (i: number, prefs: string[], extra: Partial<AllocApplicant> = {}): AllocApplicant => ({
  candidateId: `c${String(i).padStart(4, '0')}`,
  rollNo: `SG26${String(i).padStart(6, '0')}`,
  submittedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 1000).toISOString(),
  prefs,
  groundFloor: false,
  scribe: false,
  ...extra,
});
const slot = (centre: number, shift: number, district: string, capacity: number, ground = 0, scribe = 0): AllocSlot => ({
  centreId: ccode(centre),
  shift,
  district,
  capacity,
  groundCapacity: ground,
  scribeCapacity: scribe,
});
const byCand = (r: { assignments: AllocAssignment[] }) => new Map(r.assignments.map((a) => [a.candidateId, a]));

describe('allocation core: hard invariants', () => {
  it('never exceeds capacity, seats each candidate once and uses each seat once (random worlds)', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const rng = mulberry32(seed);
      const slots = makeBoard({ districts: 4, centresPerDistrict: 3, seats: (n, s) => 3 + ((n * 7 + s * 3 + seed) % 9), ground: 2, scribe: 1 });
      const applicants = makeApplicants({ n: 40 + Math.floor(rng() * 160), districts: 4, rng, groundRate: 0.04, scribeRate: 0.03, skew: 2 });
      const input = { applicants, slots, seed: `s${seed}` };
      const result = allocate(input);
      expect(allocCheckResult(input, result)).toEqual([]);
      expect(result.stats.assigned + result.stats.unallocated).toBe(applicants.length);
    }
  });

  it('is the single source of seat numbers: ground seats first, then ordinary', () => {
    const slots = [slot(1, 1, 'D01', 6, 2, 1)];
    const apps = [
      app(1, ['D01']), // general: ordinary seats start after the ground seats
      app(2, ['D01'], { groundFloor: true }),
      app(3, ['D01']),
      app(4, ['D01'], { groundFloor: true }),
      app(5, ['D01'], { scribe: true }),
    ];
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    const m = byCand(r);
    // lane first: the two ground-floor candidates take seats 1 and 2 (application order inside the lane)
    expect(m.get('c0002')!.seatNo).toBe(1);
    expect(m.get('c0004')!.seatNo).toBe(2);
    expect(m.get('c0002')!.ground && m.get('c0004')!.ground).toBe(true);
    // scribe-only candidate is in the lane too but does not need a ground seat: first ordinary seat
    expect(m.get('c0005')).toMatchObject({ seatNo: 3, ground: false, scribe: true });
    // general candidates continue with the next ordinary seats
    expect(m.get('c0001')!.seatNo).toBe(4);
    expect(m.get('c0003')!.seatNo).toBe(5);
    expect(allocCheckResult({ applicants: apps, slots, seed: 'x' }, r)).toEqual([]);
  });

  it('hands leftover ground seats to general candidates only after the ordinary seats ran out', () => {
    const slots = [slot(1, 1, 'D01', 5, 2, 0)];
    const apps = [1, 2, 3, 4, 5].map((i) => app(i, ['D01']));
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    const seats = r.assignments.map((a) => a.seatNo);
    expect(seats).toEqual([3, 4, 5, 1, 2]); // ordinary 3..5 first, then the leftover ground seats 1..2
    expect(r.assignments.slice(3).every((a) => a.ground)).toBe(true);
    expect(r.assignments.slice(0, 3).every((a) => !a.ground)).toBe(true);
  });
});

describe('allocation core: accessibility lane', () => {
  it('meets every need whenever supply exists, even when general candidates applied earlier and want the same seats', () => {
    // 1 slot per shift, 3 ground seats in total across the district, 3 early general candidates, 3 late ground-floor candidates
    const slots = [slot(1, 1, 'D01', 4, 1, 1), slot(1, 2, 'D01', 4, 1, 1), slot(1, 3, 'D01', 4, 1, 1)];
    const general = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => app(i, ['D01']));
    const needy = [10, 11, 12].map((i) => app(i, ['D01'], { groundFloor: true }));
    const input = { applicants: [...general, ...needy], slots, seed: 'x' };
    const r = allocate(input);
    expect(allocCheckResult(input, r)).toEqual([]);
    for (const c of needy) expect(byCand(r).get(c.candidateId)!.ground).toBe(true);
    expect(r.stats.lane).toEqual({ applicants: 3, assigned: 3, unmet: 0 });
    expect(r.stats.unallocated).toBe(0);
  });

  it('scribe and ground needs are independent and both are honoured', () => {
    const slots = [slot(1, 1, 'D01', 6, 2, 2), slot(2, 1, 'D01', 6, 0, 2)];
    const apps = [
      app(1, ['D01'], { groundFloor: true, scribe: true }),
      app(2, ['D01'], { scribe: true }),
      app(3, ['D01'], { groundFloor: true }),
      app(4, ['D01'], { scribe: true }),
    ];
    const input = { applicants: apps, slots, seed: 'x' };
    const r = allocate(input);
    expect(allocCheckResult(input, r)).toEqual([]);
    expect(r.stats.unallocated).toBe(0);
    const m = byCand(r);
    expect(m.get('c0001')).toMatchObject({ ground: true, scribe: true, centreId: ccode(1) }); // only centre 1 has ground seats
    expect(m.get('c0003')).toMatchObject({ ground: true, scribe: false, centreId: ccode(1) });
  });

  it('leaves a candidate unseated (and says why) when no slot can serve the need, instead of a useless seat', () => {
    const slots = [slot(1, 1, 'D01', 10, 1, 0)];
    const apps = [app(1, ['D01'], { groundFloor: true }), app(2, ['D01'], { groundFloor: true }), app(3, ['D01'])];
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    expect(r.assignments.map((a) => a.candidateId).sort()).toEqual(['c0001', 'c0003']);
    expect(r.unallocated).toEqual([{ candidateId: 'c0002', rollNo: 'SG26000002', reason: 'NO_ACCESSIBLE_SEAT' }]);
    expect(r.stats.lane).toEqual({ applicants: 2, assigned: 1, unmet: 1 });
  });

  it('sends a ground-floor candidate to another district when their own has no ground seat left', () => {
    const slots = [slot(1, 1, 'D01', 5, 0, 0), slot(2, 1, 'D02', 5, 1, 0)];
    const r = allocate({ applicants: [app(1, ['D01'], { groundFloor: true })], slots, seed: 'x' });
    expect(r.assignments[0]).toMatchObject({ centreId: ccode(2), ground: true, fallback: true, round: 4 });
  });
});

describe('allocation core: preference rounds', () => {
  it('preference rank beats application time: a late 1st preference outranks an early 2nd preference', () => {
    const slots = [slot(1, 1, 'D01', 1), slot(2, 1, 'D02', 0 + 1)];
    // X applied first and wants D02 then D01; Z fills D02 in round 1 before X; Y (late) wants D01 first.
    const x = app(1, ['D02', 'D01']);
    const z = app(0, ['D02']);
    const y = app(9, ['D01']);
    const r = allocate({ applicants: [x, y, z], slots, seed: 'x' });
    const m = byCand(r);
    expect(m.get(z.candidateId)).toMatchObject({ centreId: ccode(2), round: 1 });
    // round 1 gives D01 to Y (1st preference) even though X applied earlier and would take it in round 2
    expect(m.get(y.candidateId)).toMatchObject({ centreId: ccode(1), round: 1 });
    expect(m.has(x.candidateId)).toBe(false);
    expect(r.unallocated.map((u) => u.candidateId)).toEqual([x.candidateId]);
  });

  it('within a round application time decides (then roll number)', () => {
    const slots = [slot(1, 1, 'D01', 2)];
    const t = '2026-11-01T10:00:00Z';
    const apps = [
      { ...app(5, ['D01']), submittedAt: t },
      { ...app(3, ['D01']), submittedAt: t },
      { ...app(4, ['D01']), submittedAt: '2026-11-01T09:59:59Z' },
    ];
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    expect(r.assignments.map((a) => a.candidateId)).toEqual(['c0004', 'c0003']); // earliest, then lower roll number
    expect(r.unallocated.map((a) => a.candidateId)).toEqual(['c0005']);
  });

  it('round 2 and 3 use the 2nd and 3rd preference', () => {
    const slots = [slot(1, 1, 'D01', 1), slot(2, 1, 'D02', 1), slot(3, 1, 'D03', 1)];
    const apps = [app(1, ['D01', 'D02', 'D03']), app(2, ['D01', 'D02', 'D03']), app(3, ['D01', 'D02', 'D03'])];
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    expect(r.assignments.map((a) => [a.candidateId, a.centreId, a.round, a.fallback])).toEqual([
      ['c0001', ccode(1), 1, false],
      ['c0002', ccode(2), 2, false],
      ['c0003', ccode(3), 3, false],
    ]);
    expect(r.stats.rounds).toEqual([1, 1, 1, 0]);
  });

  it('round 4: unseated candidates go to the district with the most remaining capacity (ties by district code) and are flagged', () => {
    // D01 is the only preference and gets full; D02 and D03 keep room, D03 has more
    const slots = [slot(1, 1, 'D01', 1), slot(2, 1, 'D02', 2), slot(3, 1, 'D03', 3)];
    const apps = [app(1, ['D01']), app(2, ['D01']), app(3, ['D01']), app(4, ['D01']), app(5, ['D01'])];
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    const m = byCand(r);
    expect(m.get('c0001')).toMatchObject({ centreId: ccode(1), fallback: false });
    // fallback in application order, always to the roomiest district: D03 (3) -> D03 (2 vs 2: tie -> D02 by code)
    expect(['c0002', 'c0003', 'c0004', 'c0005'].map((c) => [m.get(c)!.centreId, m.get(c)!.fallback, m.get(c)!.round])).toEqual([
      [ccode(3), true, 4], // D03 has 3 left
      [ccode(2), true, 4], // D02 2, D03 2 -> tie -> D02 (smaller code)
      [ccode(3), true, 4], // D03 2, D02 1
      [ccode(2), true, 4], // D03 1, D02 1 -> tie -> D02
    ]);
    expect(r.stats.fallback).toBe(4);
    expect(r.stats.unallocated).toBe(0);
  });

  it('candidates with fewer than three preferences, or preferences without centres, fall back', () => {
    const slots = [slot(1, 1, 'D05', 5)];
    const apps = [app(1, []), app(2, ['D99']), app(3, ['D05'])];
    const r = allocate({ applicants: apps, slots, seed: 'x' });
    expect(r.assignments.map((a) => [a.candidateId, a.fallback])).toEqual([
      ['c0003', false],
      ['c0001', true],
      ['c0002', true],
    ]);
  });

  it('when capacity is short exactly the surplus is unallocated and no seat stays empty', () => {
    const slots = makeBoard({ districts: 3, centresPerDistrict: 2, seats: 5 }); // 3*2*3 slots * 5 seats = 90
    const rng = mulberry32(7);
    const applicants = makeApplicants({ n: 130, districts: 3, rng, skew: 3 });
    const input = { applicants, slots, seed: 'x' };
    const r = allocate(input);
    expect(allocCheckResult(input, r)).toEqual([]);
    expect(r.stats.assigned).toBe(90);
    expect(r.stats.unallocated).toBe(40);
    expect(r.stats.freeAfter).toBe(0);
    expect(r.unallocated.every((u) => u.reason === 'CAPACITY')).toBe(true);
  });

  it('no applicants and no slots are fine', () => {
    expect(allocate({ applicants: [], slots: [], seed: 'x' }).stats.assigned).toBe(0);
    const r = allocate({ applicants: [app(1, ['D01'])], slots: [], seed: 'x' });
    expect(r.unallocated).toHaveLength(1);
  });
});

describe('allocation core: determinism', () => {
  it('result does not depend on the order of applicants or slots', () => {
    const rng = mulberry32(99);
    const slots = makeBoard({ districts: 5, centresPerDistrict: 4, seats: (n, s) => 5 + ((n * 5 + s) % 11), ground: 2, scribe: 1 });
    const applicants = makeApplicants({ n: 400, districts: 5, rng, groundRate: 0.05, scribeRate: 0.03, skew: 1, gapMs: 0 }); // gapMs 0: many equal timestamps
    const base = allocate({ applicants, slots, seed: 'ssrb' });
    for (let i = 0; i < 5; i++) {
      const shuffle = mulberry32(i + 1);
      const again = allocate({ applicants: shuffled(applicants, shuffle), slots: shuffled(slots, shuffle), seed: 'ssrb' });
      expect(again).toEqual(base);
    }
  });

  it('a different seed may change tie-breaks but never the guarantees', () => {
    const slots = makeBoard({ districts: 2, centresPerDistrict: 3, seats: 4, ground: 1, scribe: 1 });
    const applicants = makeApplicants({ n: 40, districts: 2, rng: mulberry32(5), groundRate: 0.1 });
    const a = allocate({ applicants, slots, seed: 'one' });
    const b = allocate({ applicants, slots, seed: 'two' });
    expect(allocCheckResult({ applicants, slots, seed: 'one' }, a)).toEqual([]);
    expect(allocCheckResult({ applicants, slots, seed: 'two' }, b)).toEqual([]);
    expect(a.stats.assigned).toBe(b.stats.assigned);
  });

  it('the heap and the plain scan pick exactly the same slots', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rng = mulberry32(seed * 31);
      const slots = makeBoard({ districts: 3, centresPerDistrict: 4, seats: (n, s) => 2 + ((n * 3 + s * 5 + seed) % 8), ground: 1, scribe: 1 });
      const applicants = makeApplicants({ n: 120, districts: 3, rng, groundRate: 0.05, scribeRate: 0.05, skew: 2 });
      const fast = allocate({ applicants, slots, seed: 'q' });
      const slow = allocate({ applicants, slots, seed: 'q' }, { scanOnly: true });
      expect(fast).toEqual(slow);
    }
  });
});

describe('allocation core: shift balance (water-filling)', () => {
  it('shifts of one centre never differ by more than one candidate', () => {
    for (const n of [1, 2, 3, 7, 10, 31, 59, 100]) {
      const slots = makeBoard({ districts: 1, centresPerDistrict: 1, seats: 40 });
      const applicants = makeApplicants({ n, districts: 1, rng: mulberry32(n) });
      const r = allocate({ applicants, slots, seed: 'x' });
      const perShift = [1, 2, 3].map((s) => r.assignments.filter((a) => a.shift === s).length);
      expect(Math.max(...perShift) - Math.min(...perShift)).toBeLessThanOrEqual(1);
    }
  });

  it('equal-capacity slots of a district stay within one of each other, and shift 1 is not filled first', () => {
    const slots = makeBoard({ districts: 2, centresPerDistrict: 3, seats: 60 });
    const applicants = makeApplicants({ n: 300, districts: 2, rng: mulberry32(3), prefsMax: 1 });
    const r = allocate({ applicants, slots, seed: 'ssrb' });
    const used = new Map<string, number>();
    for (const a of r.assignments) used.set(`${a.centreId}#${a.shift}`, (used.get(`${a.centreId}#${a.shift}`) ?? 0) + 1);
    const perDistrict = new Map<string, number[]>();
    for (const s of slots) (perDistrict.get(s.district) ?? perDistrict.set(s.district, []).get(s.district)!).push(used.get(`${s.centreId}#${s.shift}`) ?? 0);
    for (const counts of perDistrict.values()) expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    const shift = [1, 2, 3].map((s) => r.assignments.filter((a) => a.shift === s).length);
    expect(Math.max(...shift) - Math.min(...shift)).toBeLessThanOrEqual(3);
  });

  it('the earliest applicants are spread over the shifts, not queued into shift 1', () => {
    const slots = makeBoard({ districts: 1, centresPerDistrict: 2, seats: 100 });
    const r = allocate({ applicants: makeApplicants({ n: 30, districts: 1, rng: mulberry32(1) }), slots, seed: 'ssrb' });
    const first6 = r.assignments.slice(0, 6).map((a) => a.shift);
    expect(new Set(first6).size).toBe(3);
  });
});

describe('reallocate: topping up and centre cancellation', () => {
  function seatedWorld() {
    const slots = makeBoard({ districts: 3, centresPerDistrict: 3, seats: 12, ground: 2, scribe: 1 });
    const applicants = makeApplicants({ n: 150, districts: 3, rng: mulberry32(21), groundRate: 0.05, scribeRate: 0.03, skew: 1 });
    const full = allocate({ applicants, slots, seed: 'ssrb' });
    expect(full.stats.unallocated).toBe(0);
    return { slots, applicants, full };
  }

  const board = (slots: AllocSlot[], assignments: AllocAssignment[], skipCentre?: string): AllocSlot[] =>
    slots
      .filter((s) => s.centreId !== skipCentre)
      .map((s) => {
        const here = assignments.filter((a) => a.centreId === s.centreId && a.shift === s.shift);
        return { ...s, usedSeats: here.map((a) => a.seatNo), scribeUsed: here.filter((a) => a.scribe).length };
      });

  it('topup never touches anybody and uses the lowest free seat numbers', () => {
    const slots = [slot(1, 1, 'D01', 6, 1, 1)];
    const first = allocate({ applicants: [1, 2, 3].map((i) => app(i, ['D01'])), slots, seed: 'x' });
    // free a hole in the middle, then top up two late applicants
    const kept = first.assignments.filter((a) => a.candidateId !== 'c0002');
    const late = [app(10, ['D01']), app(11, ['D01'], { groundFloor: true })];
    const r = reallocate(late, board(slots, kept), { seed: 'x' });
    const m = byCand(r);
    // c0001 sits on ordinary seat 2, c0003 on 4: the hole at seat 3 and the untouched ground seat 1 are what is left
    expect(kept.map((k) => k.seatNo).sort()).toEqual([2, 4]);
    expect(m.get('c0011')).toMatchObject({ seatNo: 1, ground: true }); // ground need -> the ground seat
    expect(m.get('c0010')).toMatchObject({ seatNo: 3, ground: false }); // general -> lowest free ordinary seat
    expect(r.assignments).toHaveLength(2);
  });

  it('cancelling a centre moves exactly its candidates; the others keep a byte-identical assignment', () => {
    const { slots, applicants, full } = seatedWorld();
    const victim = ccode(4);
    const displaced = full.assignments.filter((a) => a.centreId === victim);
    expect(displaced.length).toBeGreaterThan(10);
    const district = slots.find((s) => s.centreId === victim)!.district;
    const origins = new Map(displaced.map((a) => [a.candidateId, { district, shift: a.shift }]));
    const people = displaced.map((a) => applicants.find((p) => p.candidateId === a.candidateId)!);
    const moved = reallocate(people, board(slots, full.assignments, victim), { seed: 'ssrb', origins });
    expect(moved.stats.unallocated).toBe(0);
    expect(moved.assignments).toHaveLength(displaced.length);
    expect(moved.assignments.every((a) => a.centreId !== victim)).toBe(true);
    // merged state is a valid allocation: capacity, unique seats, needs
    const merged = [...full.assignments.filter((a) => a.centreId !== victim), ...moved.assignments];
    const remainingSlots = slots.filter((s) => s.centreId !== victim);
    expect(allocCheckResult({ applicants, slots: remainingSlots, seed: 'ssrb' }, { assignments: merged, unallocated: [], stats: moved.stats })).toEqual([]);
    // the untouched part is literally the same objects' data
    const before = JSON.stringify(full.assignments.filter((a) => a.centreId !== victim));
    expect(JSON.stringify(merged.filter((a) => !moved.assignments.includes(a)))).toBe(before);
  });

  it('cancellation prefers the same shift in the same district, then other shifts, then other preferences, then fallback', () => {
    // D01: centres 1 (cancelled), 2; D02: centre 3
    const slots = [
      slot(2, 1, 'D01', 1), // same shift, other centre: only room for one
      slot(2, 2, 'D01', 1), // other shift, same district: room for one
      slot(3, 1, 'D02', 1), // another preference
      slot(4, 1, 'D03', 5), // fallback only
    ];
    const mk = (i: number, prefs: string[]) => app(i, prefs);
    const people = [mk(1, ['D01', 'D02']), mk(2, ['D01', 'D02']), mk(3, ['D01', 'D02']), mk(4, ['D01', 'D02'])];
    const origins = new Map(people.map((p) => [p.candidateId, { district: 'D01', shift: 1 }]));
    const r = reallocate(people, slots, { seed: 'x', origins });
    expect(r.assignments.map((a) => [a.candidateId, a.centreId, a.shift, a.round, a.fallback])).toEqual([
      ['c0001', ccode(2), 1, 1, false],
      ['c0002', ccode(2), 2, 2, false],
      ['c0003', ccode(3), 1, 3, false],
      ['c0004', ccode(4), 1, 4, true],
    ]);
  });

  it('displaced accessibility candidates are moved first and keep their needs satisfied', () => {
    const slots = [slot(2, 1, 'D01', 2, 1, 1), slot(3, 1, 'D01', 3, 0, 0)];
    const people = [app(1, ['D01']), app(2, ['D01']), app(3, ['D01'], { groundFloor: true, scribe: true })];
    const origins = new Map(people.map((p) => [p.candidateId, { district: 'D01', shift: 1 }]));
    const r = reallocate(people, slots, { seed: 'x', origins });
    const m = byCand(r);
    expect(m.get('c0003')).toMatchObject({ centreId: ccode(2), ground: true, scribe: true });
    expect(r.stats.unallocated).toBe(0);
  });

  it('reports who could not be placed when the rest of the board is full', () => {
    const slots = [slot(2, 1, 'D01', 1)];
    const people = [app(1, ['D01']), app(2, ['D01']), app(3, ['D01'])];
    const origins = new Map(people.map((p) => [p.candidateId, { district: 'D01', shift: 1 }]));
    const r = reallocate(people, slots, { seed: 'x', origins });
    expect(r.assignments.map((a) => a.candidateId)).toEqual(['c0001']);
    expect(r.unallocated.map((u) => u.candidateId)).toEqual(['c0002', 'c0003']);
  });
});

describe('allocation core: input validation', () => {
  it('refuses duplicate applicants and duplicate slots', () => {
    expect(() => allocate({ applicants: [app(1, ['D01']), app(1, ['D01'])], slots: [slot(1, 1, 'D01', 3)], seed: 'x' })).toThrow(/duplicate applicant/);
    expect(() => allocate({ applicants: [], slots: [slot(1, 1, 'D01', 3), slot(1, 1, 'D01', 3)], seed: 'x' })).toThrow(/duplicate slot/);
  });

  it('ignores slots without seats and clamps ground/scribe capacity to the seats', () => {
    const r = allocate({ applicants: [app(1, ['D01'], { groundFloor: true })], slots: [slot(1, 1, 'D01', 0, 5, 5), slot(2, 1, 'D01', 2, 9, 9)], seed: 'x' });
    expect(r.assignments[0]).toMatchObject({ centreId: ccode(2), seatNo: 1, ground: true });
    expect(dcode(1)).toBe('D01');
  });
});
