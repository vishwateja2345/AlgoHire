/**
 * Independent checks of a seat allocation, written from the controller's requirements and the documented rules (D6-D8), NOT
 * from the service's code. They look only at what the platform publishes (applicants, centres, assignments) and decide whether the
 * result is acceptable:
 *
 *  - every applicant holds at most one seat, and is seated or reported as unseated for a reason that checks out;
 *  - no (centre, shift) holds more candidates than it has seats; seat numbers are unique and inside 1..capacity;
 *  - every ground-floor need sits on a ground-floor seat (1..groundSeats), every scribe need gets a scribe unit of its slot, and
 *    no slot serves more scribe needs than it has units;
 *  - nobody is left unseated while a usable seat exists (maximality), and an accessibility need stays unmet only when no slot has
 *    the ground-floor seat / scribe unit it needs free;
 *  - preference rank beats application time ("no justified envy"): if a general candidate holds a worse preference than
 *    another one of their districts, that district has no free seat and nobody who ranked it lower / applied later sits there;
 *  - the general lane is a pure function of (application order, preferences, district capacity left): the oracle replays it
 *    (rounds 1-3 by preference, round 4 to the district with the most free seats) and must reproduce every district.
 *
 * `auditCancellation` and `diffSeats` judge CHANGES of the board (a centre closes, a top-up, a capacity change): everybody the
 * operation was not allowed to touch must hold the identical seat AND the identical assignment version.
 *
 * Marks and ids are plain data; nothing here talks to the platform.
 */

export interface OracleApplicant {
  candidateId: string;
  rollNo: string;
  submittedAt: string;
  prefs: readonly string[];
  groundFloor: boolean;
  scribe: boolean;
}

export interface OracleCentre {
  centreId: string;
  district: string;
  status: string;
  seatsPerShift: number;
  groundSeats: number;
  scribeSlots: number;
}

export interface OracleSeat {
  candidateId: string;
  centreId: string;
  shift: number;
  seatNo: number;
  ground: boolean;
  scribe: boolean;
  fallback: boolean;
}

export interface Violation {
  rule: string;
  count: number;
  samples: unknown[];
}

export interface AllocationAudit {
  ok: boolean;
  violations: Violation[];
  facts: {
    applicants: number;
    seated: number;
    unseated: number;
    capacity: number;
    free: number;
    byRank: [number, number, number, number];
    laneApplicants: number;
    laneSeated: number;
    groundNeedMet: number;
    scribeNeedMet: number;
    perShift: Record<number, number>;
    maxShiftSpreadPct: number;
    replayedGeneral: number;
  };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const slotKey = (centreId: string, shift: number): string => `${centreId}#${shift}`;

class Acc {
  private readonly map = new Map<string, Violation>();
  add(rule: string, sample: unknown): void {
    const v = this.map.get(rule) ?? { rule, count: 0, samples: [] };
    v.count++;
    if (v.samples.length < 5) v.samples.push(sample);
    this.map.set(rule, v);
  }
  list(): Violation[] {
    return [...this.map.values()];
  }
}

export interface AuditInput {
  applicants: readonly OracleApplicant[];
  centres: readonly OracleCentre[];
  shifts: readonly number[];
  seats: readonly OracleSeat[];
  /** candidates the platform reports as unseated (optional: when absent, every applicant without a seat is unseated) */
  reportedUnseated?: readonly string[];
  /** applicants withdrawn after seating are not expected to hold a seat; ignore them (default none) */
  ignoreCandidates?: ReadonlySet<string>;
  /**
   * judge the result as the product of ONE full run (default true): the general lane is replayed from scratch and preference rank must
   * beat application time. Not valid after a cancellation or a top-up, where the seats are the product of several operations
   * (false: structure and accessibility only; the changes themselves are judged by `auditCancellation` / `diffSeats`).
   */
  replayGeneral?: boolean;
}

export function auditAllocation(input: AuditInput): AllocationAudit {
  const v = new Acc();
  const centreById = new Map(input.centres.map((c) => [c.centreId, c]));
  const applicants = input.applicants.filter((a) => !input.ignoreCandidates?.has(a.candidateId));
  const applicantById = new Map(applicants.map((a) => [a.candidateId, a]));
  const shifts = new Set(input.shifts);

  /* ---------- one seat each, known people, known slots */
  const seatOf = new Map<string, OracleSeat>();
  for (const s of input.seats) {
    if (input.ignoreCandidates?.has(s.candidateId)) continue;
    if (seatOf.has(s.candidateId)) v.add('ONE_SEAT_EACH: candidate holds more than one seat', s.candidateId);
    seatOf.set(s.candidateId, s);
    if (!applicantById.has(s.candidateId)) v.add('SEATED_STRANGER: seat held by a candidate that never applied', s.candidateId);
    if (!centreById.has(s.centreId)) v.add('UNKNOWN_CENTRE: seat in a centre that does not exist', s);
    if (!shifts.has(s.shift)) v.add('UNKNOWN_SHIFT: seat in a shift the exam does not have', s);
  }

  /* ---------- capacity, seat numbers, accessibility resources per slot */
  const slotCount = new Map<string, number>();
  const slotSeatNos = new Map<string, Set<number>>();
  const slotScribe = new Map<string, number>();
  const slotGround = new Map<string, number>();
  for (const s of seatOf.values()) {
    const c = centreById.get(s.centreId);
    if (!c) continue;
    const k = slotKey(s.centreId, s.shift);
    slotCount.set(k, (slotCount.get(k) ?? 0) + 1);
    const nos = slotSeatNos.get(k) ?? new Set<number>();
    if (nos.has(s.seatNo)) v.add('SEAT_NUMBER_REUSED: two candidates on one seat', { slot: k, seatNo: s.seatNo });
    nos.add(s.seatNo);
    slotSeatNos.set(k, nos);
    if (s.seatNo < 1 || s.seatNo > c.seatsPerShift) v.add('SEAT_NUMBER_RANGE: seat number outside 1..capacity', { slot: k, seatNo: s.seatNo, capacity: c.seatsPerShift });
    if (c.status === 'CANCELLED') v.add('CANCELLED_CENTRE: candidate seated in a cancelled centre', s);
    if (s.seatNo >= 1 && s.seatNo <= c.groundSeats) slotGround.set(k, (slotGround.get(k) ?? 0) + 1);
    const a = applicantById.get(s.candidateId);
    if (a?.scribe) {
      slotScribe.set(k, (slotScribe.get(k) ?? 0) + 1);
      if (!s.scribe) v.add('SCRIBE_NEED: scribe need without a scribe unit', s);
    }
    if (a?.groundFloor && s.seatNo > c.groundSeats) v.add('GROUND_NEED: ground-floor need on an upper-floor seat', { ...s, groundSeats: c.groundSeats });
  }
  let capacity = 0;
  let free = 0;
  const freeByDistrict = new Map<string, number>();
  const capByDistrict = new Map<string, number>();
  const freeSlots: Array<{ freeSeats: number; freeGround: number; freeScribe: number }> = [];
  for (const c of input.centres) {
    if (c.status === 'CANCELLED') continue;
    for (const sh of input.shifts) {
      const used = slotCount.get(slotKey(c.centreId, sh)) ?? 0;
      if (used > c.seatsPerShift) v.add('CAPACITY: slot holds more candidates than it has seats', { centre: c.centreId, shift: sh, used, capacity: c.seatsPerShift });
      const scr = slotScribe.get(slotKey(c.centreId, sh)) ?? 0;
      if (scr > c.scribeSlots) v.add('SCRIBE_CAPACITY: more scribe needs than scribe units in a slot', { centre: c.centreId, shift: sh, scribeNeeds: scr, units: c.scribeSlots });
      capacity += c.seatsPerShift;
      free += Math.max(0, c.seatsPerShift - used);
      capByDistrict.set(c.district, (capByDistrict.get(c.district) ?? 0) + c.seatsPerShift);
      freeByDistrict.set(c.district, (freeByDistrict.get(c.district) ?? 0) + Math.max(0, c.seatsPerShift - used));
      freeSlots.push({ freeSeats: Math.max(0, c.seatsPerShift - used), freeGround: Math.max(0, c.groundSeats - (slotGround.get(slotKey(c.centreId, sh)) ?? 0)), freeScribe: Math.max(0, c.scribeSlots - scr) });
    }
  }

  /* ---------- maximality: nobody unseated while a usable seat exists */
  const unseated = applicants.filter((a) => !seatOf.has(a.candidateId));
  const needyUnseated = unseated.filter((a) => a.groundFloor || a.scribe);
  for (const a of unseated) {
    if (!a.groundFloor && !a.scribe && free > 0) v.add('MAXIMALITY: general candidate unseated while seats are free', { candidateId: a.candidateId, free });
  }
  // a need may only stay unmet when NO slot has what the candidate needs free right now (a free ground-floor seat, a free scribe unit, or both in one slot)
  for (const a of needyUnseated) {
    const servable = freeSlots.some((s) => s.freeSeats > 0 && (!a.groundFloor || s.freeGround > 0) && (!a.scribe || s.freeScribe > 0));
    if (servable) v.add('ACCESSIBILITY_UNMET: a need stays unmet although a slot has the ground-floor seat / scribe unit free', { candidateId: a.candidateId, groundFloor: a.groundFloor, scribe: a.scribe });
  }
  if (input.reportedUnseated) {
    const reported = new Set(input.reportedUnseated);
    for (const a of unseated) if (!reported.has(a.candidateId)) v.add('UNSEATED_UNREPORTED: candidate has no seat and is not reported', a.candidateId);
    for (const id of reported) if (seatOf.has(id)) v.add('UNSEATED_BUT_SEATED: reported as unseated but holds a seat', id);
  }

  /* ---------- preference rank beats application time (no justified envy), general lane */
  const rankIn = (a: OracleApplicant, district: string): number => {
    const i = a.prefs.indexOf(district);
    return i < 0 || i > 2 ? 4 : i + 1;
  };
  const keyOf = (rank: number, a: OracleApplicant): [number, string, string] => [rank, a.submittedAt, a.rollNo];
  const cmpKey = (x: [number, string, string], y: [number, string, string]): number => x[0] - y[0] || cmp(x[1], y[1]) || cmp(x[2], y[2]);
  const maxKey = new Map<string, [number, string, string]>();
  const byRank: [number, number, number, number] = [0, 0, 0, 0];
  const perShift: Record<number, number> = {};
  for (const s of seatOf.values()) {
    const a = applicantById.get(s.candidateId);
    const c = centreById.get(s.centreId);
    if (!a || !c) continue;
    perShift[s.shift] = (perShift[s.shift] ?? 0) + 1;
    const rk = rankIn(a, c.district);
    byRank[rk - 1]!++;
    if (s.fallback !== (rk === 4)) v.add('FALLBACK_FLAG: fallback flag disagrees with the preferences', { candidateId: a.candidateId, district: c.district, prefs: a.prefs, fallback: s.fallback });
    if (!a.groundFloor && !a.scribe) {
      const k = keyOf(rk, a);
      const cur = maxKey.get(c.district);
      if (!cur || cmpKey(k, cur) > 0) maxKey.set(c.district, k);
    }
  }
  // the rounds only describe the result of ONE full run: after a cancellation or a top-up the seats are the product of several operations
  for (const a of input.replayGeneral === false ? [] : applicants) {
    if (a.groundFloor || a.scribe) continue;
    const s = seatOf.get(a.candidateId);
    const seatedRank = s && centreById.get(s.centreId) ? rankIn(a, centreById.get(s.centreId)!.district) : 4;
    for (let j = 0; j < Math.min(3, a.prefs.length); j++) {
      if (seatedRank <= j + 1) break;
      const d = a.prefs[j]!;
      if (!capByDistrict.has(d)) continue;
      if ((freeByDistrict.get(d) ?? 0) > 0) {
        v.add('PREFERENCE: a better-ranked district still has free seats', { candidateId: a.candidateId, held: seatedRank, better: d, free: freeByDistrict.get(d) });
        continue;
      }
      const top = maxKey.get(d);
      if (top && cmpKey(top, keyOf(j + 1, a)) > 0) v.add('PREFERENCE: seat taken by someone who ranked the district lower or applied later', { candidateId: a.candidateId, district: d, pref: j + 1, heldRank: seatedRank });
    }
  }

  /* ---------- the general lane replayed */
  const replayedGeneral = input.replayGeneral === false ? 0 : replayGeneralLane(applicants, input.centres, input.shifts, seatOf, centreById, v);

  /* ---------- shift populations comparable (normalisation relies on it) */
  const shiftTotals = input.shifts.map((s) => perShift[s] ?? 0);
  const mean = shiftTotals.reduce((a, b) => a + b, 0) / Math.max(1, shiftTotals.length);
  const maxShiftSpreadPct = mean > 0 ? Math.round(((Math.max(...shiftTotals) - Math.min(...shiftTotals)) / mean) * 10_000) / 100 : 0;

  const lane = applicants.filter((a) => a.groundFloor || a.scribe);
  const facts: AllocationAudit['facts'] = {
    applicants: applicants.length,
    seated: seatOf.size,
    unseated: unseated.length,
    capacity,
    free,
    byRank,
    laneApplicants: lane.length,
    laneSeated: lane.filter((a) => seatOf.has(a.candidateId)).length,
    groundNeedMet: applicants.filter((a) => a.groundFloor && seatOf.has(a.candidateId) && seatOf.get(a.candidateId)!.seatNo <= (centreById.get(seatOf.get(a.candidateId)!.centreId)?.groundSeats ?? 0)).length,
    scribeNeedMet: applicants.filter((a) => a.scribe && seatOf.get(a.candidateId)?.scribe).length,
    perShift,
    maxShiftSpreadPct,
    replayedGeneral,
  };
  const violations = v.list();
  return { ok: violations.length === 0, violations, facts };
}

/**
 * Replays the general lane at district granularity. For a candidate without needs the destination DISTRICT depends only on the order
 * of application, the preferences and how many seats each district has left after the accessibility lane, so the oracle can
 * recompute it from the published data: capacity left = seats of the district's active centres minus the seats the lane holds.
 * Round r (1..3) takes the r-th preference while it has a free seat; round 4 takes the district with the most free seats
 * (ties: smaller district code). Returns how many general candidates were replayed.
 */
function replayGeneralLane(applicants: readonly OracleApplicant[], centres: readonly OracleCentre[], shifts: readonly number[], seatOf: Map<string, OracleSeat>, centreById: Map<string, OracleCentre>, v: Acc): number {
  const left = new Map<string, number>();
  for (const c of centres) if (c.status !== 'CANCELLED') left.set(c.district, (left.get(c.district) ?? 0) + c.seatsPerShift * shifts.length);
  for (const a of applicants) {
    if (!(a.groundFloor || a.scribe)) continue;
    const s = seatOf.get(a.candidateId);
    const c = s ? centreById.get(s.centreId) : undefined;
    if (c) left.set(c.district, (left.get(c.district) ?? 0) - 1);
  }
  const general = applicants.filter((a) => !a.groundFloor && !a.scribe).sort((x, y) => cmp(x.submittedAt, y.submittedAt) || cmp(x.rollNo, y.rollNo) || cmp(x.candidateId, y.candidateId));
  const predicted = new Map<string, string | null>();
  const pending: OracleApplicant[] = [];
  for (let round = 0; round < 3; round++) {
    pending.length = 0;
    for (const a of general) {
      if (predicted.has(a.candidateId)) continue;
      const d = a.prefs[round];
      if (d !== undefined && (left.get(d) ?? 0) > 0) {
        left.set(d, left.get(d)! - 1);
        predicted.set(a.candidateId, d);
      }
    }
  }
  const codes = [...left.keys()].sort();
  for (const a of general) {
    if (predicted.has(a.candidateId)) continue;
    let best: string | null = null;
    let bestLeft = 0;
    for (const d of codes) {
      const n = left.get(d) ?? 0;
      if (n > bestLeft) {
        best = d;
        bestLeft = n;
      }
    }
    if (best) left.set(best, bestLeft - 1);
    predicted.set(a.candidateId, best);
  }
  for (const a of general) {
    const s = seatOf.get(a.candidateId);
    const actual = s ? (centreById.get(s.centreId)?.district ?? null) : null;
    const want = predicted.get(a.candidateId) ?? null;
    if (actual !== want) v.add('REPLAY: general-lane district differs from the independent replay', { candidateId: a.candidateId, actual, expected: want, prefs: a.prefs });
  }
  return general.length;
}

/* ------------------------------------------------------------------------------------------------ cancellation */

export interface MoveAudit {
  ok: boolean;
  violations: Violation[];
  moved: number;
  untouchedChecked: number;
}

/**
 * A centre was cancelled: exactly the candidates who sat there move, everybody else keeps the identical (centre, shift, seat),
 * the movers land in an active centre, and no mover took a worse tier (other shift / other district / fallback) while a seat of
 * a better tier was still free at the end and usable for them.
 */
export function auditCancellation(o: {
  cancelledCentreId: string;
  before: ReadonlyArray<OracleSeat & { assignmentVersion?: number }>;
  after: ReadonlyArray<OracleSeat & { assignmentVersion?: number }>;
  applicants: readonly OracleApplicant[];
  centres: readonly OracleCentre[];
  shifts: readonly number[];
}): MoveAudit {
  const v = new Acc();
  const beforeBy = new Map(o.before.map((s) => [s.candidateId, s]));
  const afterBy = new Map(o.after.map((s) => [s.candidateId, s]));
  const centreById = new Map(o.centres.map((c) => [c.centreId, c]));
  const appById = new Map(o.applicants.map((a) => [a.candidateId, a]));
  let moved = 0;
  let untouched = 0;

  const slotUsed = new Map<string, number>();
  for (const s of o.after) slotUsed.set(slotKey(s.centreId, s.shift), (slotUsed.get(slotKey(s.centreId, s.shift)) ?? 0) + 1);
  const freeIn = (c: OracleCentre, shift: number): number => (c.status === 'CANCELLED' ? 0 : c.seatsPerShift - (slotUsed.get(slotKey(c.centreId, shift)) ?? 0));

  for (const [id, b] of beforeBy) {
    const a = afterBy.get(id);
    if (!a) {
      v.add('LOST_SEAT: a seated candidate has no seat afterwards', { candidateId: id, was: b });
      continue;
    }
    if (b.centreId === o.cancelledCentreId) {
      moved++;
      if (a.centreId === o.cancelledCentreId) v.add('NOT_MOVED: candidate still sits in the cancelled centre', id);
      const dest = centreById.get(a.centreId);
      if (dest?.status === 'CANCELLED') v.add('MOVED_TO_CANCELLED: mover placed in a cancelled centre', id);
      if (b.assignmentVersion !== undefined && a.assignmentVersion !== undefined && a.assignmentVersion !== b.assignmentVersion + 1) v.add('VERSION: assignment version not bumped by one', { candidateId: id, before: b.assignmentVersion, after: a.assignmentVersion });
      // tier check (general candidates only): tier 1 same district + same shift, tier 2 same district, tier 3 other preference districts
      const app = appById.get(id);
      const from = centreById.get(b.centreId);
      if (app && dest && from && !app.groundFloor && !app.scribe) {
        const sameDistrictOthers = o.centres.filter((c) => c.district === from.district && c.centreId !== from.centreId && c.status !== 'CANCELLED');
        const tier1Free = sameDistrictOthers.some((c) => freeIn(c, b.shift) > 0);
        const tier2Free = sameDistrictOthers.some((c) => o.shifts.some((sh) => freeIn(c, sh) > 0));
        const placedTier = dest.district === from.district ? (a.shift === b.shift ? 1 : 2) : app.prefs.includes(dest.district) ? 3 : 4;
        if (placedTier > 1 && tier1Free) v.add('TIER: placed outside the same shift/district although a seat was free there', { candidateId: id, placedTier });
        else if (placedTier > 2 && tier2Free) v.add('TIER: placed outside the district although a seat was free there', { candidateId: id, placedTier });
      }
    } else {
      untouched++;
      if (a.centreId !== b.centreId || a.shift !== b.shift || a.seatNo !== b.seatNo) v.add('DISTURBED: a candidate who did not need to move was moved', { candidateId: id, before: b, after: a });
    }
  }
  for (const id of afterBy.keys()) if (!beforeBy.has(id)) v.add('NEW_SEAT: a candidate who had no seat got one during the cancellation', id);
  return { ok: v.list().length === 0, violations: v.list(), moved, untouchedChecked: untouched };
}

/* ------------------------------------------------------------------------------------------------ nobody else moves */

export interface SeatDiff {
  ok: boolean;
  violations: Violation[];
  unchanged: number;
  moved: number;
  newlySeated: number;
  lost: number;
}

type VersionedSeat = OracleSeat & { assignmentVersion?: number };

/**
 * Compares two states of the board and says whether the change is one the operation was allowed to make. Whatever is not named
 * by a predicate must be IDENTICAL: same (centre, shift, seat) and - when both sides carry it - the same assignment version, so a
 * row that was silently rewritten with equal values is a violation too (an untouched candidate gets no new card, no new notice).
 *   mayMove(id)  the candidate may sit elsewhere afterwards (the occupants of a cancelled centre); a mover's version must grow by one
 *   maySeat(id)  a candidate without a seat before may hold one now (late applicants, previously unplaced ones)
 *   mayLose(id)  a seated candidate may have lost the seat (unplaced after a cancellation that left no usable seat)
 */
export function diffSeats(o: {
  before: ReadonlyArray<VersionedSeat>;
  after: ReadonlyArray<VersionedSeat>;
  mayMove?: (id: string) => boolean;
  maySeat?: (id: string) => boolean;
  mayLose?: (id: string) => boolean;
}): SeatDiff {
  const v = new Acc();
  const beforeBy = new Map(o.before.map((s) => [s.candidateId, s]));
  const afterBy = new Map(o.after.map((s) => [s.candidateId, s]));
  let unchanged = 0;
  let moved = 0;
  let lost = 0;
  let newlySeated = 0;
  for (const [id, b] of beforeBy) {
    const a = afterBy.get(id);
    if (!a) {
      lost++;
      if (!o.mayLose?.(id)) v.add('LOST_SEAT: a seated candidate lost the seat', { candidateId: id, was: b });
      continue;
    }
    const same = a.centreId === b.centreId && a.shift === b.shift && a.seatNo === b.seatNo;
    const versioned = a.assignmentVersion !== undefined && b.assignmentVersion !== undefined;
    if (same) {
      unchanged++;
      if (versioned && a.assignmentVersion !== b.assignmentVersion) v.add('REWRITTEN: an untouched candidate got a new assignment version', { candidateId: id, before: b.assignmentVersion, after: a.assignmentVersion });
    } else {
      moved++;
      if (!o.mayMove?.(id)) v.add('DISTURBED: a candidate who did not need to move was moved', { candidateId: id, before: b, after: a });
      else if (versioned && a.assignmentVersion !== b.assignmentVersion! + 1) v.add('VERSION: a moved candidate\'s assignment version did not grow by exactly one', { candidateId: id, before: b.assignmentVersion, after: a.assignmentVersion });
    }
  }
  for (const id of afterBy.keys()) {
    if (beforeBy.has(id)) continue;
    newlySeated++;
    if (!o.maySeat?.(id)) v.add('NEW_SEAT: a candidate who had no seat got one', id);
  }
  return { ok: v.list().length === 0, violations: v.list(), unchanged, moved, newlySeated, lost };
}
