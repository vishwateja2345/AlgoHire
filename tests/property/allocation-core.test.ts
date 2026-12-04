import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { allocCheckResult, allocate, allocInputDigest, allocOutputDigest, reallocate } from '@ph/domain';
import type { AllocApplicant, AllocAssignment, AllocInput, AllocSlot } from '@ph/domain';
import { shuffled, mulberry32 } from '../unit/allocation-helpers';

/* ------------------------------------------------------------------ generators */

const slotArb = fc.record({
  district: fc.integer({ min: 1, max: 4 }),
  seats: fc.integer({ min: 0, max: 10 }),
  ground: fc.integer({ min: 0, max: 4 }),
  scribe: fc.integer({ min: 0, max: 3 }),
});
const applicantArb = fc.record({
  prefs: fc.array(fc.integer({ min: 1, max: 5 }), { maxLength: 3 }), // district 5 has no centres at all
  ground: fc.integer({ min: 0, max: 7 }),
  scribe: fc.integer({ min: 0, max: 9 }),
  t: fc.integer({ min: 0, max: 8 }), // few distinct instants => many ties on submittedAt
});
const worldArb = fc.record({
  centres: fc.array(slotArb, { minLength: 0, maxLength: 9 }),
  shifts: fc.integer({ min: 1, max: 3 }),
  applicants: fc.array(applicantArb, { minLength: 0, maxLength: 70 }),
  seed: fc.string({ maxLength: 6 }),
});
type World = typeof worldArb extends fc.Arbitrary<infer T> ? T : never;

const dc = (n: number) => `D0${n}`;

function build(w: World, opts: { needs: boolean } = { needs: true }): AllocInput {
  const slots: AllocSlot[] = [];
  w.centres.forEach((c, i) => {
    for (let shift = 1; shift <= w.shifts; shift++) {
      slots.push({ centreId: `C-${String(i + 1).padStart(3, '0')}`, shift, district: dc(c.district), capacity: c.seats, groundCapacity: Math.min(c.ground, c.seats), scribeCapacity: Math.min(c.scribe, c.seats) });
    }
  });
  const applicants: AllocApplicant[] = w.applicants.map((a, i) => ({
    candidateId: `cand-${String(i).padStart(3, '0')}`,
    rollNo: `SG26${String(i).padStart(6, '0')}`,
    submittedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + a.t * 1000).toISOString(),
    prefs: a.prefs.map(dc),
    groundFloor: opts.needs && a.ground === 0,
    scribe: opts.needs && a.scribe === 0,
  }));
  return { applicants, slots, seed: w.seed };
}

/** Free resources left per slot after a result was applied on top of the input board. */
function leftover(input: AllocInput, assignments: AllocAssignment[]) {
  const used = new Map<string, Set<number>>();
  const scribeUsed = new Map<string, number>();
  for (const s of input.slots) {
    used.set(`${s.centreId}#${s.shift}`, new Set(s.usedSeats ?? []));
    scribeUsed.set(`${s.centreId}#${s.shift}`, s.scribeUsed ?? 0);
  }
  for (const a of assignments) {
    used.get(`${a.centreId}#${a.shift}`)!.add(a.seatNo);
    if (a.scribe) scribeUsed.set(`${a.centreId}#${a.shift}`, scribeUsed.get(`${a.centreId}#${a.shift}`)! + 1);
  }
  return input.slots.map((s) => {
    const u = used.get(`${s.centreId}#${s.shift}`)!;
    const ground = Math.min(s.groundCapacity, s.capacity);
    let groundFree = 0;
    for (let n = 1; n <= ground; n++) if (!u.has(n)) groundFree++;
    return { slot: s, free: s.capacity - u.size, groundFree, scribeFree: Math.max(0, Math.min(s.scribeCapacity, s.capacity) - scribeUsed.get(`${s.centreId}#${s.shift}`)!) };
  });
}

const RUNS = Number(process.env.FC_RUNS ?? 400);

describe('allocation core: properties over random worlds', () => {
  it('capacity, one seat each, unique seats, needs, scribe units: every rule of the checker holds', () => {
    fc.assert(
      fc.property(worldArb, (w) => {
        const input = build(w);
        const r = allocate(input);
        expect(allocCheckResult(input, r)).toEqual([]);
        expect(r.stats.assigned + r.stats.unallocated).toBe(input.applicants.length);
      }),
      { numRuns: RUNS },
    );
  });

  it('maximality: nobody stays unseated while a seat that could serve them is free', () => {
    fc.assert(
      fc.property(worldArb, (w) => {
        const input = build(w);
        const r = allocate(input);
        const left = leftover(input, r.assignments);
        const byId = new Map(input.applicants.map((a) => [a.candidateId, a]));
        for (const u of r.unallocated) {
          const who = byId.get(u.candidateId)!;
          const servable = left.some((l) => l.free > 0 && (!who.groundFloor || l.groundFree > 0) && (!who.scribe || l.scribeFree > 0));
          expect(servable).toBe(false);
          if (u.reason === 'CAPACITY') expect(left.every((l) => l.free === 0)).toBe(true);
          else expect(who.groundFloor || who.scribe).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('when capacity covers demand and no needs exist, everybody is seated', () => {
    fc.assert(
      fc.property(worldArb, (w) => {
        const input = build(w, { needs: false });
        const cap = input.slots.reduce((a, s) => a + s.capacity, 0);
        const r = allocate(input);
        expect(r.stats.assigned).toBe(Math.min(cap, input.applicants.length));
      }),
      { numRuns: RUNS },
    );
  });

  it('determinism: shuffling applicants and slots changes nothing; heap and scan agree; digests agree', () => {
    fc.assert(
      fc.property(worldArb, fc.integer(), (w, s) => {
        const input = build(w);
        const base = allocate(input);
        const rng = mulberry32(s);
        const again = { ...input, applicants: shuffled(input.applicants, rng), slots: shuffled(input.slots, rng) };
        const other = allocate(again);
        expect(other).toEqual(base);
        expect(allocate(input, { scanOnly: true })).toEqual(base);
        expect(allocInputDigest(again)).toBe(allocInputDigest(input));
        expect(allocOutputDigest(other.assignments)).toBe(allocOutputDigest(base.assignments));
      }),
      { numRuns: RUNS },
    );
  });

  it('water-filling: equal-capacity slots of a district never differ by more than one seat in use (no needs)', () => {
    fc.assert(
      fc.property(worldArb, (w) => {
        const input = build(w, { needs: false });
        const r = allocate(input);
        const used = new Map<string, number>();
        for (const a of r.assignments) used.set(`${a.centreId}#${a.shift}`, (used.get(`${a.centreId}#${a.shift}`) ?? 0) + 1);
        const groups = new Map<string, number[]>();
        for (const s of input.slots) {
          if (s.capacity === 0) continue;
          const k = `${s.district}/${s.capacity}`;
          (groups.get(k) ?? groups.set(k, []).get(k)!).push(used.get(`${s.centreId}#${s.shift}`) ?? 0);
        }
        for (const counts of groups.values()) expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
      }),
      { numRuns: RUNS },
    );
  });

  it('topup on a half-filled board never disturbs anybody and keeps every invariant', () => {
    fc.assert(
      fc.property(worldArb, fc.integer({ min: 0, max: 100 }), (w, cut) => {
        const input = build(w);
        const k = Math.floor((input.applicants.length * cut) / 100);
        const early = input.applicants.slice(0, k);
        const late = input.applicants.slice(k);
        const first = allocate({ ...input, applicants: early });
        const seated = new Set(first.assignments.map((a) => a.candidateId));
        const used = new Map<string, number[]>();
        const scribe = new Map<string, number>();
        for (const a of first.assignments) {
          const key = `${a.centreId}#${a.shift}`;
          (used.get(key) ?? used.set(key, []).get(key)!).push(a.seatNo);
          if (a.scribe) scribe.set(key, (scribe.get(key) ?? 0) + 1);
        }
        const board = input.slots.map((s) => ({ ...s, usedSeats: used.get(`${s.centreId}#${s.shift}`) ?? [], scribeUsed: scribe.get(`${s.centreId}#${s.shift}`) ?? 0 }));
        const second = reallocate(late, board, { seed: input.seed });
        const merged = [...first.assignments, ...second.assignments];
        expect(allocCheckResult(input, { assignments: merged, unallocated: [...first.unallocated, ...second.unallocated], stats: second.stats })).toEqual([]);
        for (const a of second.assignments) expect(seated.has(a.candidateId)).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  it('centre cancellation: only its candidates move, nobody lands in it, all invariants hold', () => {
    fc.assert(
      fc.property(worldArb, fc.integer({ min: 0, max: 8 }), (w, which) => {
        const input = build(w);
        if (input.slots.length === 0) return;
        const full = allocate(input);
        const victim = input.slots[which % input.slots.length]!.centreId;
        const displaced = full.assignments.filter((a) => a.centreId === victim);
        const district = input.slots.find((s) => s.centreId === victim)!.district;
        const people = displaced.map((a) => input.applicants.find((p) => p.candidateId === a.candidateId)!);
        const stay = full.assignments.filter((a) => a.centreId !== victim);
        const used = new Map<string, number[]>();
        const scribe = new Map<string, number>();
        for (const a of stay) {
          const key = `${a.centreId}#${a.shift}`;
          (used.get(key) ?? used.set(key, []).get(key)!).push(a.seatNo);
          if (a.scribe) scribe.set(key, (scribe.get(key) ?? 0) + 1);
        }
        const board = input.slots.filter((s) => s.centreId !== victim).map((s) => ({ ...s, usedSeats: used.get(`${s.centreId}#${s.shift}`) ?? [], scribeUsed: scribe.get(`${s.centreId}#${s.shift}`) ?? 0 }));
        const origins = new Map(displaced.map((a) => [a.candidateId, { district, shift: a.shift }]));
        const moved = reallocate(people, board, { seed: input.seed, origins });
        expect(moved.assignments.every((a) => a.centreId !== victim)).toBe(true);
        expect(new Set([...moved.assignments, ...moved.unallocated].map((x) => x.candidateId))).toEqual(new Set(displaced.map((d) => d.candidateId)));
        const remaining = { ...input, slots: input.slots.filter((s) => s.centreId !== victim) };
        const merged = [...stay, ...moved.assignments];
        const un = [...full.unallocated, ...moved.unallocated];
        expect(allocCheckResult(remaining, { assignments: merged, unallocated: un, stats: moved.stats })).toEqual([]);
        // same shift in the same district is chosen whenever such a slot still had room
        for (const m of moved.assignments.filter((x) => x.round === 1)) expect(m.shift).toBe(full.assignments.find((a) => a.candidateId === m.candidateId)!.shift);
      }),
      { numRuns: RUNS },
    );
  });
});
