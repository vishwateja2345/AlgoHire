/**
 * Seat allocation: a pure, deterministic core (no I/O, no clock, no randomness except a seeded hash).
 *
 * Decisions (the service and the tests rely on every one of them):
 *
 *  1. Input order never matters. Applicants are sorted by (submittedAt, rollNo, candidateId) and slots by
 *     (centreId, shift) before anything is decided, so shuffling the input yields byte-identical output.
 *  2. Round-based fairness: PREFERENCE RANK BEATS APPLICATION TIME. Round 1 seats everybody's 1st-preference
 *     district in application order until that district is full; round 2 the 2nd preference of whoever is still
 *     unseated; round 3 the 3rd; round 4 (fallback) sends the rest to the district with the most remaining
 *     capacity (ties: district code) and flags them `fallback`. Nobody stays unseated while a usable seat exists.
 *  3. Accessibility lane first. Candidates with a need are placed before everybody else, by the same rounds, into
 *     slots that can serve the need: `groundFloor` needs a ground-floor seat of the slot, `scribe` needs one of
 *     the slot's scribe units (the two needs are independent; both => both). Ground seats are therefore never
 *     available to the general lane before the lane is finished. If a need cannot be met anywhere the candidate is
 *     left UNSEATED (`NO_ACCESSIBLE_SEAT`) rather than given a seat they cannot use: the operator is alerted and a
 *     later TOPUP (after adding ground seats) places them. The database refuses such a row anyway.
 *  4. Shift balance: inside a district the slot with the LARGEST REMAINING CAPACITY wins, ties broken by a seeded
 *     hash of the slot id (water-filling through a heap per district). Application-time order then spreads
 *     candidates round-robin over the shifts, which keeps shift populations statistically comparable (score
 *     normalisation relies on it). Shift 1 is never filled first.
 *  5. Seat numbers are deterministic: ground-floor seats are 1..groundCapacity, ordinary seats follow. In a slot,
 *     ground needs take the lowest free ground seat; everybody else takes the lowest free ordinary seat, and only
 *     when the ordinary seats are exhausted do leftover ground seats go to candidates without a ground need.
 *  6. Digests: inputDigest / outputDigest are sha256 of the canonical JSON that the kernel's `digestOf` would
 *     produce for the same document (verified by a unit test), computed in a streaming way for 9-lakh scale.
 *
 * `allocate` places an applicant set on an empty board. `reallocate` places a subset on a board that already
 * holds other people (`usedSeats`): TOPUP never moves anybody, and with `origins` it implements the centre
 * cancellation policy (same shift in the same district, then other shifts of that district, then the candidate's
 * other preference districts, then the fallback district) for exactly the displaced candidates.
 */
import { createHash } from 'node:crypto';

/* ------------------------------------------------------------------------------------------ types */

export interface AllocApplicant {
  candidateId: string;
  rollNo: string;
  /** ISO-8601 instant of the application (epoch milliseconds are accepted too) */
  submittedAt: string | number;
  /** district codes, most preferred first; at most the first 3 are honoured */
  prefs: readonly string[];
  groundFloor: boolean;
  scribe: boolean;
}

export interface AllocSlot {
  centreId: string;
  shift: number;
  district: string;
  /** seats in this (centre, shift); the first `groundCapacity` seat numbers are on the ground floor */
  capacity: number;
  groundCapacity: number;
  /** how many candidates with a scribe need the slot can serve */
  scribeCapacity: number;
  /** reallocate only: seat numbers already taken */
  usedSeats?: readonly number[];
  /** reallocate only: scribe units already taken */
  scribeUsed?: number;
}

export interface AllocInput {
  applicants: readonly AllocApplicant[];
  slots: readonly AllocSlot[];
  seed: string;
}

export interface AllocAssignment {
  candidateId: string;
  rollNo: string;
  centreId: string;
  shift: number;
  seatNo: number;
  /** the seat is a ground-floor seat */
  ground: boolean;
  /** a scribe unit of the slot is reserved for the candidate */
  scribe: boolean;
  /** the candidate has a ground-floor need (the seat above is then guaranteed to be a ground seat) */
  needsGround: boolean;
  /** placed outside every preference district */
  fallback: boolean;
  /** allocate / TOPUP: the round (1..3 = preference rank, 4 = fallback). Cancellation: 1 same shift, 2 same district, 3 other preference, 4 fallback */
  round: 1 | 2 | 3 | 4;
}

export type AllocUnallocatedReason = 'CAPACITY' | 'NO_ACCESSIBLE_SEAT';

export interface AllocUnallocated {
  candidateId: string;
  rollNo: string;
  reason: AllocUnallocatedReason;
}

export interface AllocStats {
  applicants: number;
  assigned: number;
  unallocated: number;
  /** placed by the fallback round */
  fallback: number;
  /** placed per round, index 0 = round 1 */
  rounds: [number, number, number, number];
  lane: { applicants: number; assigned: number; unmet: number };
  groundAssigned: number;
  scribeAssigned: number;
  /** free seats of the board before placement / after placement */
  freeBefore: number;
  freeAfter: number;
}

export interface AllocResult {
  assignments: AllocAssignment[];
  unallocated: AllocUnallocated[];
  stats: AllocStats;
}

export interface AllocMoveOrigin {
  /** district the candidate currently sits in */
  district: string;
  shift: number;
}

export interface AllocOptions {
  /** tests only: bypass the per-district heaps; must give the same answer */
  scanOnly?: boolean;
}

/* ------------------------------------------------------------------------------------------ helpers */

const GROUND = 1;
const SCRIBE = 2;

const cmpStr = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

export const allocSlotId = (centreId: string, shift: number): string => `${centreId}#${shift}`;

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
/** The seeded hash that breaks capacity ties between slots. */
export const allocTieHash = (seed: string, slotId: string): number => fmix32(fnv1a(`${seed}|${slotId}`));

function toMs(v: string | number): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}
/** Canonical text of a submission instant (digests must not depend on the input format). */
function canonicalInstant(v: string | number): string {
  const ms = toMs(v);
  return ms === Number.MAX_SAFE_INTEGER ? String(v) : new Date(ms).toISOString();
}

interface Cand {
  a: AllocApplicant;
  ms: number;
  cls: number;
  prefs: string[];
}

const cmpCand = (x: Cand, y: Cand): number => x.ms - y.ms || cmpStr(x.a.rollNo, y.a.rollNo) || cmpStr(x.a.candidateId, y.a.candidateId);

function toCand(a: AllocApplicant): Cand {
  // preferences are positional: round r uses the r-th entry (a repeated district just wastes that round)
  return { a, ms: toMs(a.submittedAt), cls: (a.groundFloor ? GROUND : 0) | (a.scribe ? SCRIBE : 0), prefs: a.prefs.slice(0, 3) };
}

/** Applicants in the canonical processing order (also used by the digests). */
export function allocSortApplicants<T extends AllocApplicant>(applicants: readonly T[]): T[] {
  return applicants
    .map((a) => ({ a, c: toCand(a) }))
    .sort((x, y) => cmpCand(x.c, y.c))
    .map((x) => x.a);
}

/* ------------------------------------------------------------------------------------------ the board */

interface Slot {
  idx: number;
  id: string;
  centreId: string;
  shift: number;
  district: District;
  groundCap: number;
  tie: number;
  /** ascending free ground-floor seat numbers, consumed from `gp` */
  g: number[];
  gp: number;
  /** ascending free ordinary seat numbers, consumed from `op` */
  o: number[];
  op: number;
  scribeFree: number;
  free: number;
}

interface District {
  code: string;
  slots: Slot[];
  free: number;
  /** max-heap by (free desc, tie asc, idx asc): water-filling; null until the general lane starts */
  heap: Slot[] | null;
}

interface Board {
  districts: District[];
  byCode: Map<string, District>;
  slots: Slot[];
  totalFree: number;
}

const better = (a: Slot, b: Slot): boolean => (a.free !== b.free ? a.free > b.free : a.tie !== b.tie ? a.tie < b.tie : a.idx < b.idx);

function siftDown(h: Slot[], start: number): void {
  const n = h.length;
  let i = start;
  for (;;) {
    const l = 2 * i + 1;
    if (l >= n) return;
    const r = l + 1;
    const m = r < n && better(h[r]!, h[l]!) ? r : l;
    if (!better(h[m]!, h[i]!)) return;
    const t = h[i]!;
    h[i] = h[m]!;
    h[m] = t;
    i = m;
  }
}

function buildBoard(slotsIn: readonly AllocSlot[], seed: string): Board {
  const usable = slotsIn.filter((s) => s.capacity > 0);
  const sorted = [...usable].sort((x, y) => cmpStr(x.centreId, y.centreId) || x.shift - y.shift);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.centreId === sorted[i - 1]!.centreId && sorted[i]!.shift === sorted[i - 1]!.shift) {
      throw new Error(`allocation: duplicate slot ${allocSlotId(sorted[i]!.centreId, sorted[i]!.shift)}`);
    }
  }
  const codes = [...new Set(sorted.map((s) => s.district))].sort(cmpStr);
  const districts: District[] = codes.map((code) => ({ code, slots: [], free: 0, heap: null }));
  const byCode = new Map(districts.map((d) => [d.code, d]));
  const slots: Slot[] = [];
  let totalFree = 0;
  for (const s of sorted) {
    const used = s.usedSeats && s.usedSeats.length > 0 ? new Set(s.usedSeats) : null;
    const groundCap = Math.max(0, Math.min(s.groundCapacity, s.capacity));
    const g: number[] = [];
    const o: number[] = [];
    for (let n = 1; n <= groundCap; n++) if (!used || !used.has(n)) g.push(n);
    for (let n = groundCap + 1; n <= s.capacity; n++) if (!used || !used.has(n)) o.push(n);
    const d = byCode.get(s.district)!;
    const slot: Slot = {
      idx: slots.length,
      id: allocSlotId(s.centreId, s.shift),
      centreId: s.centreId,
      shift: s.shift,
      district: d,
      groundCap,
      tie: allocTieHash(seed, allocSlotId(s.centreId, s.shift)),
      g,
      gp: 0,
      o,
      op: 0,
      scribeFree: Math.max(0, Math.min(s.scribeCapacity, s.capacity) - (s.scribeUsed ?? 0)),
      free: g.length + o.length,
    };
    d.slots.push(slot);
    d.free += slot.free;
    totalFree += slot.free;
    slots.push(slot);
  }
  return { districts, byCode, slots, totalFree };
}

function buildHeaps(b: Board): void {
  for (const d of b.districts) {
    const h = d.slots.filter((s) => s.free > 0);
    for (let i = (h.length >> 1) - 1; i >= 0; i--) siftDown(h, i);
    d.heap = h;
  }
}

/** Can this slot serve a candidate with these needs right now? */
function eligible(s: Slot, cls: number): boolean {
  if (s.free <= 0) return false;
  if ((cls & GROUND) !== 0 && s.g.length - s.gp <= 0) return false;
  if ((cls & SCRIBE) !== 0 && s.scribeFree <= 0) return false;
  return true;
}

type ShiftFilter = 'any' | 'same' | 'other';

/** Best eligible slot of a district: largest remaining capacity, ties by the seeded hash. */
function scanBest(d: District, cls: number, filter: ShiftFilter = 'any', shift = 0): Slot | undefined {
  let best: Slot | undefined;
  for (const s of d.slots) {
    if (!eligible(s, cls)) continue;
    if (filter === 'same' && s.shift !== shift) continue;
    if (filter === 'other' && s.shift === shift) continue;
    if (!best || better(s, best)) best = s;
  }
  return best;
}

/** The same shift when the district has room in it, otherwise any shift. */
function scanPreferShift(d: District, cls: number, shift: number): Slot | undefined {
  return scanBest(d, cls, 'same', shift) ?? scanBest(d, cls, 'other', shift);
}

function eligibleFree(d: District, cls: number): number {
  let n = 0;
  for (const s of d.slots) if (eligible(s, cls)) n += s.free;
  return n;
}

/** The fallback district: most remaining (usable) capacity, ties by district code (districts are sorted by code). */
function fallbackDistrict(b: Board, cls: number): District | undefined {
  let best: District | undefined;
  let bestFree = 0;
  for (const d of b.districts) {
    const f = cls === 0 ? d.free : eligibleFree(d, cls);
    if (f > bestFree) {
      best = d;
      bestFree = f;
    }
  }
  return best;
}

/** Takes the seat for a candidate out of the slot (and out of the district heap when it is live). */
function take(b: Board, s: Slot, cls: number): number {
  let seat: number;
  if ((cls & GROUND) !== 0) seat = s.g[s.gp++]!;
  else if (s.op < s.o.length) seat = s.o[s.op++]!;
  else seat = s.g[s.gp++]!; // ordinary seats are exhausted: leftover ground seats are fair game
  s.free--;
  s.district.free--;
  b.totalFree--;
  if ((cls & SCRIBE) !== 0) s.scribeFree--;
  const h = s.district.heap;
  if (h) {
    if (h[0] === s) {
      // the general lane only ever takes the heap root, whose key can only get worse
      if (s.free === 0) {
        const last = h.pop()!;
        if (h.length > 0) {
          h[0] = last;
          siftDown(h, 0);
        }
      } else siftDown(h, 0);
    } else {
      s.district.heap = null; // out-of-band take: the heap is rebuilt from scratch on demand
      buildHeaps(b);
    }
  }
  return seat;
}

/* ------------------------------------------------------------------------------------------ the engine */

interface Out {
  assignments: AllocAssignment[];
  unallocated: AllocUnallocated[];
  laneAssigned: number;
}

function commit(b: Board, out: Out, c: Cand, s: Slot, round: 1 | 2 | 3 | 4, fallback: boolean, lane: boolean): void {
  const seatNo = take(b, s, c.cls);
  out.assignments.push({
    candidateId: c.a.candidateId,
    rollNo: c.a.rollNo,
    centreId: s.centreId,
    shift: s.shift,
    seatNo,
    ground: seatNo <= s.groundCap,
    scribe: (c.cls & SCRIBE) !== 0,
    needsGround: (c.cls & GROUND) !== 0,
    fallback,
    round,
  });
  if (lane) out.laneAssigned++;
}

function reject(b: Board, out: Out, c: Cand, lane: boolean): void {
  out.unallocated.push({
    candidateId: c.a.candidateId,
    rollNo: c.a.rollNo,
    reason: lane && b.totalFree > 0 ? 'NO_ACCESSIBLE_SEAT' : 'CAPACITY',
  });
}

function pick(d: District, cls: number, useHeap: boolean): Slot | undefined {
  if (cls === 0 && useHeap && d.heap) return d.heap[0];
  return scanBest(d, cls);
}

/** Rounds 1-3 over the preference ranks, then round 4 over the fallback district. */
function runRounds(list: Cand[], b: Board, out: Out, lane: boolean, useHeap: boolean): void {
  let pending = list;
  for (let r = 1; r <= 3 && pending.length > 0; r++) {
    const next: Cand[] = [];
    for (const c of pending) {
      const code = c.prefs[r - 1];
      const d = code === undefined ? undefined : b.byCode.get(code);
      const s = d ? pick(d, c.cls, useHeap) : undefined;
      if (s) commit(b, out, c, s, r as 1 | 2 | 3, false, lane);
      else next.push(c);
    }
    pending = next;
  }
  for (const c of pending) {
    const d = fallbackDistrict(b, c.cls);
    const s = d ? pick(d, c.cls, useHeap) : undefined;
    if (s) commit(b, out, c, s, 4, true, lane);
    else reject(b, out, c, lane);
  }
}

/** Cancellation policy for displaced candidates (see the header comment). */
function runDisplace(list: Cand[], b: Board, out: Out, lane: boolean, origins: ReadonlyMap<string, AllocMoveOrigin>): void {
  for (const c of list) {
    const o = origins.get(c.a.candidateId);
    let s: Slot | undefined;
    let round: 1 | 2 | 3 | 4 = 1;
    const home = o ? b.byCode.get(o.district) : undefined;
    if (o && home) {
      s = scanBest(home, c.cls, 'same', o.shift);
      if (!s) {
        s = scanBest(home, c.cls, 'other', o.shift);
        round = 2;
      }
    }
    if (!s) {
      round = 3;
      for (const p of c.prefs) {
        if (o && p === o.district) continue;
        const d = b.byCode.get(p);
        s = d ? scanPreferShift(d, c.cls, o?.shift ?? 0) : undefined;
        if (s) break;
      }
    }
    if (!s) {
      round = 4;
      const d = fallbackDistrict(b, c.cls);
      s = d ? scanPreferShift(d, c.cls, o?.shift ?? 0) : undefined;
    }
    if (s) commit(b, out, c, s, round, !c.prefs.includes(s.district.code), lane);
    else reject(b, out, c, lane);
  }
}

function runEngine(
  applicants: readonly AllocApplicant[],
  slots: readonly AllocSlot[],
  seed: string,
  origins: ReadonlyMap<string, AllocMoveOrigin> | undefined,
  opts: AllocOptions,
): AllocResult {
  const board = buildBoard(slots, seed);
  const freeBefore = board.totalFree;

  const cands = applicants.map(toCand).sort(cmpCand);
  for (let i = 1; i < cands.length; i++) {
    if (cands[i]!.a.candidateId === cands[i - 1]!.a.candidateId) throw new Error(`allocation: duplicate applicant ${cands[i]!.a.candidateId}`);
  }
  const lane = cands.filter((c) => c.cls !== 0);
  const general = cands.filter((c) => c.cls === 0);

  const out: Out = { assignments: [], unallocated: [], laneAssigned: 0 };
  const useHeap = !opts.scanOnly && !origins;

  // accessibility lane: ground seats / scribe units are reserved for it until it has been placed
  if (origins) runDisplace(lane, board, out, true, origins);
  else runRounds(lane, board, out, true, false);

  // general lane
  if (useHeap) buildHeaps(board);
  if (origins) runDisplace(general, board, out, false, origins);
  else runRounds(general, board, out, false, useHeap);

  const rounds: [number, number, number, number] = [0, 0, 0, 0];
  let fallback = 0;
  let groundAssigned = 0;
  let scribeAssigned = 0;
  for (const a of out.assignments) {
    rounds[a.round - 1]!++;
    if (a.fallback) fallback++;
    if (a.ground) groundAssigned++;
    if (a.scribe) scribeAssigned++;
  }
  return {
    assignments: out.assignments,
    unallocated: out.unallocated,
    stats: {
      applicants: cands.length,
      assigned: out.assignments.length,
      unallocated: out.unallocated.length,
      fallback,
      rounds,
      lane: { applicants: lane.length, assigned: out.laneAssigned, unmet: lane.length - out.laneAssigned },
      groundAssigned,
      scribeAssigned,
      freeBefore,
      freeAfter: board.totalFree,
    },
  };
}

/** Places every applicant on an empty board (slots may still carry `usedSeats`; they are honoured). */
export function allocate(input: AllocInput, opts: AllocOptions = {}): AllocResult {
  return runEngine(input.applicants, input.slots, input.seed, undefined, opts);
}

/**
 * Places a subset of applicants on a board that already holds other people (`remaining` carries `usedSeats` /
 * `scribeUsed`). Nobody already seated is touched. With `origins` the displacement (centre cancellation) policy
 * is used instead of the preference rounds.
 */
export function reallocate(
  subset: readonly AllocApplicant[],
  remaining: readonly AllocSlot[],
  opts: { seed: string; origins?: ReadonlyMap<string, AllocMoveOrigin> | Record<string, AllocMoveOrigin> } & AllocOptions,
): AllocResult {
  const o = opts.origins;
  const origins = o ? (o instanceof Map ? o : new Map(Object.entries(o))) : undefined;
  return runEngine(subset, remaining, opts.seed, origins, opts);
}

/* ------------------------------------------------------------------------------------------ digests */

const CHUNK = 2000;

/** Feeds `prefix + items.join(',') + suffix` to the hash in pieces so 9 lakh tuples never become one string. */
function streamInto(h: ReturnType<typeof createHash>, prefix: string, items: Iterable<string>, suffix: string): void {
  h.update(prefix);
  let buf: string[] = [];
  let first = true;
  for (const it of items) {
    buf.push(it);
    if (buf.length >= CHUNK) {
      h.update((first ? '' : ',') + buf.join(','));
      first = false;
      buf = [];
    }
  }
  if (buf.length) h.update((first ? '' : ',') + buf.join(','));
  h.update(suffix);
}

type SeatKey = Pick<AllocAssignment, 'candidateId' | 'centreId' | 'shift' | 'seatNo'>;

/** (candidateId, centreId, shift, seatNo) tuples in canonical (candidateId) order. */
export function allocOutputTuples(assignments: Iterable<SeatKey>): Array<[string, string, number, number]> {
  const t: Array<[string, string, number, number]> = [];
  for (const a of assignments) t.push([a.candidateId, a.centreId, a.shift, a.seatNo]);
  return t.sort((x, y) => cmpStr(x[0], y[0]));
}

/** Equals the kernel's `digestOf(allocOutputTuples(assignments))`. */
export function allocOutputDigest(assignments: Iterable<SeatKey>): string {
  const t = allocOutputTuples(assignments);
  const h = createHash('sha256');
  streamInto(h, '[', (function* () { for (const x of t) yield JSON.stringify(x); })(), ']');
  return h.digest('hex');
}

/**
 * Equals the kernel's `digestOf({ applicants, seed, slots })` where applicants are
 * [candidateId, rollNo, submittedAt(ISO), prefs, groundFloor, scribe] in canonical order and slots are
 * [centreId, shift, district, capacity, groundCapacity, scribeCapacity, usedSeats.length, usedSeats checksum, scribeUsed].
 */
export function allocInputDigest(input: AllocInput): string {
  const apps = allocSortApplicants(input.applicants);
  const slots = [...input.slots].sort((x, y) => cmpStr(x.centreId, y.centreId) || x.shift - y.shift);
  const h = createHash('sha256');
  h.update('{"applicants":');
  streamInto(h, '[', (function* () {
    for (const a of apps) yield JSON.stringify([a.candidateId, a.rollNo, canonicalInstant(a.submittedAt), a.prefs.slice(0, 3), a.groundFloor, a.scribe]);
  })(), ']');
  h.update(`,"seed":${JSON.stringify(input.seed)},"slots":`);
  streamInto(h, '[', (function* () {
    for (const s of slots) yield JSON.stringify([s.centreId, s.shift, s.district, s.capacity, s.groundCapacity, s.scribeCapacity, s.usedSeats?.length ?? 0, usedChecksum(s.usedSeats), s.scribeUsed ?? 0]);
  })(), ']');
  h.update('}');
  return h.digest('hex');
}

/** Order-independent checksum of a used-seat list (0 for none) so reallocate inputs are fully described. */
function usedChecksum(used: readonly number[] | undefined): number {
  if (!used || used.length === 0) return 0;
  let sum = 0;
  for (const n of used) sum = (sum + Math.imul(n ^ 0x9e3779b1, 0x85ebca6b)) >>> 0;
  return sum;
}

/* ------------------------------------------------------------------------------------------ self-check */

/**
 * Independent verification of a result against its input (used by tests and, optionally, as a last guard
 * before writing): returns the list of violated rules, empty when everything holds.
 */
export function allocCheckResult(input: AllocInput, result: AllocResult): string[] {
  const bad: string[] = [];
  const slots = new Map(input.slots.map((s) => [allocSlotId(s.centreId, s.shift), s]));
  const byCand = new Map(input.applicants.map((a) => [a.candidateId, a]));
  const seenCand = new Set<string>();
  const seenSeat = new Set<string>();
  const perSlot = new Map<string, { n: number; scribe: number }>();
  for (const a of result.assignments) {
    const id = allocSlotId(a.centreId, a.shift);
    const s = slots.get(id);
    const who = byCand.get(a.candidateId);
    if (!s || !who) {
      bad.push(`unknown slot or candidate: ${a.candidateId} -> ${id}`);
      continue;
    }
    if (seenCand.has(a.candidateId)) bad.push(`candidate seated twice: ${a.candidateId}`);
    seenCand.add(a.candidateId);
    const seatKey = `${id}/${a.seatNo}`;
    if (seenSeat.has(seatKey)) bad.push(`seat used twice: ${seatKey}`);
    seenSeat.add(seatKey);
    if (s.usedSeats?.includes(a.seatNo)) bad.push(`seat was already taken: ${seatKey}`);
    if (a.seatNo < 1 || a.seatNo > s.capacity) bad.push(`seat out of range: ${seatKey}`);
    if (a.ground !== a.seatNo <= Math.min(s.groundCapacity, s.capacity)) bad.push(`ground flag wrong: ${seatKey}`);
    if (who.groundFloor && !a.ground) bad.push(`ground-floor need not met: ${a.candidateId}`);
    if (who.scribe !== a.scribe) bad.push(`scribe flag wrong: ${a.candidateId}`);
    const p = perSlot.get(id) ?? { n: 0, scribe: 0 };
    p.n++;
    if (a.scribe) p.scribe++;
    perSlot.set(id, p);
  }
  for (const [id, p] of perSlot) {
    const s = slots.get(id)!;
    if (p.n + (s.usedSeats?.length ?? 0) > s.capacity) bad.push(`capacity exceeded: ${id}`);
    if (p.scribe + (s.scribeUsed ?? 0) > s.scribeCapacity) bad.push(`scribe capacity exceeded: ${id}`);
  }
  const un = new Set(result.unallocated.map((u) => u.candidateId));
  for (const a of input.applicants) {
    const placed = seenCand.has(a.candidateId);
    if (placed === un.has(a.candidateId)) bad.push(`candidate must be seated xor unallocated: ${a.candidateId}`);
  }
  return bad;
}
