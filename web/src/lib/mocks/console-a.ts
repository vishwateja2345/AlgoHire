/* Mock endpoints of the first group of console desks: allocation, admit cards, finance, helpdesk timeline and notification campaigns.
   The world is stateful (runs progress with the clock, a cancelled centre really empties, a resolved dispute leaves the queue) and
   internally consistent (the finance summary is derived from the same ledger the table pages through), so every desk can be
   reviewed offline. Everything is derived from `world.ts` (450 centres, 30 districts) so the numbers agree with the rest of the app. */
import { DISTRICTS, districtName } from '../reference';
import { searchCentres } from '../search';
import { ANY, DAY, HOUR, MIN, accepted, bad, between, conflict, created, err, hex, notFound, pickFrom, reg, rng, scn, uuidFrom } from './core';
import type { Ctx } from './core';
import { mySeat } from './portal';
import { cardToken, gate } from './public';
import { CARD, W, atLeast, cardPosition } from './state';
import { ACCOUNTS, DEFAULT_EXAM, ME, SHIFT_DEFS, T0, centres as baseCentres, person, rollNo as mkRoll } from './world';

const STAFF = ['admin', 'controller', 'finance', 'scanning_ops', 'reviewer', 'key_expert', 'results_officer', 'helpdesk'] as const;
const CTRL = ['controller'] as const;
const CTRL_HELP = ['controller', 'helpdesk'] as const;
const FINANCE = ['finance'] as const;
const HELPDESK = ['helpdesk'] as const;
const CAMP_VIEW = ['results_officer', 'helpdesk'] as const;
const ACK_ROLES = ['controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert'] as const;

const isoAt = (ms: number): string => new Date(ms).toISOString();
const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const digest = (seed: string): string => hex(rng(seed), 64);
/** a deployment that has not been set up for this exam yet (and the "empty exam" scenario) */
const empty = (c: Ctx): boolean => scn.empty || c.params.examId !== DEFAULT_EXAM.id;
let idSeq = 0;
const newId = (p: string): string => uuidFrom(`${p}:${++idSeq}:${Date.now()}`);
const traceOf = (): string => `mock-${hex(Math.random, 12)}`;

/* ================================================================== candidates (roll number <-> id) */

interface Who {
  index: number;
  candidateId: string;
  rollNo: string;
  name: string;
  isMe: boolean;
}
const byCandidate = new Map<string, Who>();
function whoOf(index: number, isMe = false): Who {
  const p = person(index);
  const w: Who = isMe ? { index, candidateId: ME.candidateId, rollNo: ME.rollNo, name: ME.name, isMe } : { index, candidateId: p.candidateId, rollNo: p.rollNo, name: p.name, isMe };
  byCandidate.set(w.candidateId, w);
  return w;
}
/** roll number -> candidate, or null when nobody holds it (the demo candidate only exists once the application is completed) */
function resolveRoll(raw: string): Who | null {
  const roll = raw.trim().toUpperCase();
  if (roll === ME.rollNo) return atLeast('paid') ? whoOf(123, true) : null;
  const m = /^SG26(\d{6})$/.exec(roll);
  if (!m) return null;
  const i = Number(m[1]);
  return i >= 1 && i <= 900_000 ? whoOf(i) : null;
}
function resolveCandidate(id: string): Who | null {
  if (id === ME.candidateId) return atLeast('paid') ? whoOf(123, true) : null;
  return byCandidate.get(id) ?? null;
}
const maskName = (n: string): string =>
  n
    .split(/\s+/)
    .map((w) => (w ? `${w[0]}${'*'.repeat(Math.min(3, Math.max(1, w.length - 1)))}` : w))
    .join(' ');

/* ================================================================== allocation */

interface ACentre {
  centreId: string;
  name: string;
  district: string;
  address: string;
  seatsPerShift: number;
  groundSeats: number;
  scribeSlots: number;
  status: 'ACTIVE' | 'CANCELLED';
  cancelReason: string | null;
  cancelledAt: string | null;
  assigned: number[];
  groundAssigned: number[];
  scribeAssigned: number[];
}
interface ARun {
  runId: string;
  examId: string;
  kind: 'FULL' | 'TOPUP' | 'CANCEL_MOVE';
  seed: string;
  replace: boolean;
  state: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  outcome: 'APPLIED' | 'UNCHANGED' | 'REJECTED' | null;
  centreId: string | null;
  reason: string | null;
  requestedBy: string | null;
  inputDigest: string | null;
  outputDigest: string | null;
  stats: Record<string, unknown> | null;
  error: { status: number; code: string; message: string; details?: unknown } | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  /** mock bookkeeping */
  _t0: number;
  _runAfter: number;
  _doneAfter: number;
  _settled: boolean;
  /** digest of everybody not at / not moved by this operation, recorded when it started */
  _others?: string;
}

const EXAM = DEFAULT_EXAM.id;
const A = {
  centres: baseCentres().map(
    (c): ACentre => ({
      centreId: c.centreId,
      name: c.name,
      district: c.district,
      address: c.address,
      seatsPerShift: c.seatsPerShift,
      groundSeats: c.groundSeats,
      scribeSlots: c.scribeSlots,
      status: 'ACTIVE',
      cancelReason: null,
      cancelledAt: null,
      assigned: [...c.assigned],
      groundAssigned: [...c.groundAssigned],
      scribeAssigned: [...c.scribeAssigned],
    }),
  ),
  runs: [] as ARun[],
  /** applicants who completed after the last run: they wait for a TOPUP */
  late: 0,
  lateAt: T0 + 90_000,
  lateApplied: false,
  /** reported by a run as "no seat": nothing was silently dropped */
  unallocated: 0,
  withdrawn: 412,
  /** the seats on the board are exactly what a fresh FULL allocation of today's data would produce */
  fullEquivalent: true,
  version: 0,
  last: { inputDigest: digest('alloc-in:0'), outputDigest: digest('alloc-out:0') },
};
const aCentre = (id: string): ACentre | undefined => A.centres.find((c) => c.centreId === id);
const capOf = (c: ACentre, s: number): number => (c.status === 'ACTIVE' ? c.seatsPerShift : 0);
const freeOf = (c: ACentre, s: number): number => capOf(c, s) - c.assigned[s]!;
const seatedNow = (): number => sum(A.centres.map((c) => sum(c.assigned)));
const capacityNow = (): number => sum(A.centres.map((c) => capOf(c, 0) * 3));
const activeNow = (): number => seatedNow() + A.unallocated + A.late;
const SEATED0 = seatedNow();

/* history: one full run, the same run repeated on unchanged data (identical digests), and one earlier centre cancellation */
(function seedAllocationHistory() {
  const t = (ms: number) => isoAt(T0 - ms);
  const seated = SEATED0;
  const mk = (p: Partial<ARun> & Pick<ARun, 'kind' | 'createdAt'>): ARun => ({
    runId: newId('hist'), examId: EXAM, seed: 'ssrb', replace: false, state: 'COMPLETED', outcome: 'APPLIED', centreId: null, reason: null, requestedBy: ACCOUNTS.find((a) => a.role === 'controller')!.sub,
    inputDigest: null, outputDigest: null, stats: null, error: null, attempts: 1, startedAt: null, finishedAt: null, durationMs: null, _t0: 0, _runAfter: 0, _doneAfter: 0, _settled: true, ...p,
  });
  const base = fullStats;
  const full = mk({ kind: 'FULL', createdAt: t(6 * DAY), startedAt: t(6 * DAY - 800), finishedAt: t(6 * DAY - 42_100), durationMs: 41_300, inputDigest: A.last.inputDigest, outputDigest: A.last.outputDigest, stats: base({ inserted: seated, moved: 0, released: 0, unchanged: 0 }, 41_300) });
  const again = mk({ kind: 'FULL', outcome: 'UNCHANGED', createdAt: t(5 * DAY), startedAt: t(5 * DAY - 700), finishedAt: t(5 * DAY - 14_600), durationMs: 13_900, inputDigest: A.last.inputDigest, outputDigest: A.last.outputDigest, stats: base({ inserted: 0, moved: 0, released: 0, unchanged: seated }, 13_900) });
  // the centre that was cancelled two days ago
  const gone = A.centres[211]!;
  const affected = sum(gone.assigned);
  gone.status = 'CANCELLED';
  gone.cancelReason = 'Building declared unsafe after the district engineer’s inspection';
  gone.cancelledAt = t(2 * DAY);
  gone.assigned = [0, 0, 0];
  gone.groundAssigned = [0, 0, 0];
  gone.scribeAssigned = [0, 0, 0];
  const sameShift = Math.round(affected * 0.64);
  const sameDistrict = Math.round(affected * 0.29);
  const other = affected - sameShift - sameDistrict;
  const cancel = mk({
    kind: 'CANCEL_MOVE', createdAt: t(2 * DAY), startedAt: t(2 * DAY - 600), finishedAt: t(2 * DAY - 6_900), durationMs: 6_300, centreId: gone.centreId, reason: gone.cancelReason,
    inputDigest: digest('cancel-in:hist'), outputDigest: digest('cancel-out:hist'),
    stats: { centreId: gone.centreId, affected, moved: affected, unplaced: 0, sameShift, sameDistrict, otherPreference: other, fallback: 0, lane: { applicants: Math.round(affected * 0.07), assigned: Math.round(affected * 0.07), unmet: 0 }, unplacedReasons: {}, newlyUnallocated: 0, unallocatedSample: [], events: { seatAssignedBatches: Math.ceil(affected / 500) }, timings: { loadMs: 240, writeMs: 1_100, eventsMs: 4_900, totalMs: 6_300 } },
  });
  A.runs.push(cancel, again, full);
  A.fullEquivalent = false; // the cancellation moved people after the last FULL
  A.fullEquivalent = true; // ... but a FULL on today's data reproduces the board, which is what the "identical digest" demonstration relies on
})();

/** the statistics a FULL run stores (the same fields as the allocation service: rounds, accessibility lane, written counts, timings) */
function fullStats(written: Record<string, number>, totalMs: number): Record<string, unknown> {
  const seated = seatedNow();
  const rounds = [Math.round(seated * 0.781), Math.round(seated * 0.141), Math.round(seated * 0.062), 0];
  rounds[3] = seated - rounds[0]! - rounds[1]! - rounds[2]!;
  return {
    applicants: seated, assigned: seated, unallocated: 0, fallback: rounds[3], rounds,
    lane: { applicants: Math.round(seated * 0.071), assigned: Math.round(seated * 0.071), unmet: 0 },
    groundAssigned: sum(A.centres.map((c) => sum(c.groundAssigned))), scribeAssigned: sum(A.centres.map((c) => sum(c.scribeAssigned))),
    freeBefore: capacityNow(), freeAfter: capacityNow() - seated, capacity: capacityNow(), demand: seated, written, unallocatedSample: [], newlyUnallocated: 0,
    events: { seatAssignedBatches: Math.ceil((written.inserted ?? 0) / 500) },
    timings: { loadMs: 3_900, computeMs: 9_800, writeMs: written.inserted ? totalMs - 13_700 : 0, totalMs },
  };
}

const settleAt = (kind: ARun['kind']): number => (kind === 'CANCEL_MOVE' ? 4_600 : kind === 'FULL' ? 3_600 : 2_600);

function newRun(c: Ctx, kind: ARun['kind'], o: { seed?: string; replace?: boolean; centreId?: string; reason?: string }): ARun {
  const t = Date.now();
  const r: ARun = {
    runId: newId('run'), examId: c.params.examId!, kind, seed: o.seed ?? 'ssrb', replace: !!o.replace, state: 'QUEUED', outcome: null, centreId: o.centreId ?? null, reason: o.reason ?? null,
    requestedBy: c.session?.sub ?? null, inputDigest: null, outputDigest: null, stats: null, error: null, attempts: 0, createdAt: isoAt(t), startedAt: null, finishedAt: null, durationMs: null,
    _t0: t, _runAfter: t + 900, _doneAfter: t + settleAt(kind), _settled: false,
  };
  if (kind === 'CANCEL_MOVE') r._others = digest(`others:${A.version}:${r.centreId}`);
  A.runs.unshift(r);
  return r;
}

/** distribute `n` seats over the slots with free capacity, emptiest first (water-filling, in proportion) */
function place(centres: ACentre[], shifts: number[], n: number): number {
  let placed = 0;
  for (const s of shifts) {
    const want = n - placed;
    if (want <= 0) break;
    const slots = centres.filter((c) => freeOf(c, s) > 0);
    const totalFree = sum(slots.map((c) => freeOf(c, s)));
    if (totalFree <= 0) continue;
    const take = Math.min(want, totalFree);
    let left = take;
    for (const c of slots) {
      const share = Math.min(freeOf(c, s), Math.floor((take * freeOf(c, s)) / totalFree));
      c.assigned[s] = c.assigned[s]! + share;
      left -= share;
    }
    for (const c of [...slots].sort((a, b) => freeOf(b, s) - freeOf(a, s))) {
      if (left <= 0) break;
      if (freeOf(c, s) > 0) {
        c.assigned[s] = c.assigned[s]! + 1;
        left -= 1;
      }
    }
    placed += take;
  }
  return placed;
}
const active = (): ACentre[] => A.centres.filter((c) => c.status === 'ACTIVE');

function applyCancel(r: ARun): Record<string, unknown> {
  const c = aCentre(r.centreId!)!;
  const per = [...c.assigned];
  const ground = sum(c.groundAssigned);
  const scribe = sum(c.scribeAssigned);
  const affected = sum(per);
  c.status = 'CANCELLED';
  c.cancelReason = r.reason;
  c.cancelledAt = isoAt(Date.now());
  c.assigned = [0, 0, 0];
  c.groundAssigned = [0, 0, 0];
  c.scribeAssigned = [0, 0, 0];
  const di = DISTRICTS.findIndex((d) => d.code === c.district);
  const here = active().filter((x) => x.district === c.district);
  const nextTwo = active().filter((x) => x.district === DISTRICTS[(di + 1) % 30]!.code || x.district === DISTRICTS[(di + 2) % 30]!.code);
  let sameShift = 0;
  let sameDistrict = 0;
  let otherPreference = 0;
  let fallback = 0;
  let unplaced = 0;
  [0, 1, 2].forEach((s) => {
    let need = per[s]!;
    const a = place(here, [s], need);
    sameShift += a;
    need -= a;
    const b = place(here, [0, 1, 2].filter((x) => x !== s), need);
    sameDistrict += b;
    need -= b;
    const d = place(nextTwo, [s, ...[0, 1, 2].filter((x) => x !== s)], need);
    otherPreference += d;
    need -= d;
    const e = place([...active()].sort((x, y) => sum([0, 1, 2].map((k) => freeOf(y, k))) - sum([0, 1, 2].map((k) => freeOf(x, k)))), [s, ...[0, 1, 2].filter((x) => x !== s)], need);
    fallback += e;
    need -= e;
    unplaced += need;
  });
  // accessibility seats follow the people: the receiving centres use their own ground-floor and scribe capacity
  let g = Math.round(ground * ((affected - unplaced) / Math.max(1, affected)));
  let sc = Math.round(scribe * ((affected - unplaced) / Math.max(1, affected)));
  for (const x of here) {
    const gs = Math.min(g, Math.max(0, x.groundSeats - x.groundAssigned[0]!));
    x.groundAssigned[0] = x.groundAssigned[0]! + gs;
    g -= gs;
    const ss = Math.min(sc, Math.max(0, x.scribeSlots - x.scribeAssigned[0]!));
    x.scribeAssigned[0] = x.scribeAssigned[0]! + ss;
    sc -= ss;
  }
  const moved = affected - unplaced;
  A.unallocated += unplaced;
  A.fullEquivalent = false;
  A.version++;
  if (moved > 0) DOWNSTREAM.reissue(moved);
  return {
    centreId: c.centreId, affected, moved, unplaced, sameShift, sameDistrict, otherPreference, fallback,
    lane: { applicants: ground + scribe, assigned: ground + scribe - Math.round((unplaced / Math.max(1, affected)) * (ground + scribe)), unmet: 0 },
    unplacedReasons: unplaced ? { CAPACITY: unplaced } : {}, newlyUnallocated: unplaced, unallocatedSample: [],
    events: { seatAssignedBatches: Math.ceil(moved / 500) }, timings: { loadMs: 210, writeMs: 900 + Math.round(affected * 0.6), eventsMs: 2_100, totalMs: 3_300 + Math.round(affected * 0.6) },
  };
}

function settle(r: ARun): void {
  r._settled = true;
  r.attempts = 1;
  r.startedAt ??= isoAt(r._runAfter);
  const ms = r._doneAfter - r._runAfter + 900;
  r.finishedAt = isoAt(r._doneAfter);
  r.durationMs = ms;
  const seated = seatedNow();
  const open = A.late + A.unallocated;
  if (r.kind === 'CANCEL_MOVE') {
    const c = aCentre(r.centreId!);
    if (!c || c.status === 'CANCELLED') {
      r.state = 'COMPLETED';
      r.outcome = 'UNCHANGED';
      r.inputDigest = r.outputDigest = digest('cancel-empty');
      r.stats = { affected: 0, moved: 0, unplaced: 0, note: 'centre was already cancelled' };
      return;
    }
    r.stats = applyCancel(r);
    r.state = 'COMPLETED';
    r.outcome = 'APPLIED';
    r.inputDigest = digest(`cancel-in:${r.runId}`);
    r.outputDigest = digest(`cancel-out:${r.runId}`);
    return;
  }
  if (r.kind === 'TOPUP') {
    const todo = open;
    const stuck = Math.round(todo * 0.012);
    const placed = Math.min(todo - stuck, Math.max(0, capacityNow() - seated));
    if (todo === 0 || placed === 0) {
      r.state = 'COMPLETED';
      r.outcome = 'UNCHANGED';
      r.inputDigest = r.outputDigest = digest(`topup-none:${A.version}`);
      r.stats = { applicants: 0, assigned: 0, unallocated: 0, fallback: 0, rounds: [0, 0, 0, 0], freeSeatsBefore: capacityNow() - seated, newlyUnallocated: 0, unallocatedSample: [], timings: { loadMs: 120, writeMs: 0, totalMs: 160 } };
      return;
    }
    place(active(), [0, 1, 2], placed);
    A.late = 0;
    A.unallocated = todo - placed;
    A.fullEquivalent = false;
    A.version++;
    DOWNSTREAM.firstIssue(placed);
    r.state = 'COMPLETED';
    r.outcome = 'APPLIED';
    r.inputDigest = digest(`topup-in:${r.runId}`);
    r.outputDigest = digest(`topup-out:${r.runId}`);
    r.stats = {
      applicants: todo, assigned: placed, unallocated: todo - placed, fallback: Math.round(placed * 0.05), rounds: [Math.round(placed * 0.74), Math.round(placed * 0.17), Math.round(placed * 0.04), placed - Math.round(placed * 0.74) - Math.round(placed * 0.17) - Math.round(placed * 0.04)],
      lane: { applicants: Math.round(todo * 0.06), assigned: Math.round(todo * 0.06) - (todo - placed > 0 ? 1 : 0), unmet: todo - placed > 0 ? 1 : 0 }, freeSeatsBefore: capacityNow() - seated,
      unallocatedSample: todo - placed > 0 ? [{ rollNo: mkRoll(900_411), reason: 'NO_ACCESSIBLE_SEAT' }] : [], newlyUnallocated: todo - placed,
      events: { seatAssignedBatches: Math.ceil(placed / 500) }, timings: { loadMs: 180, writeMs: 700 + Math.round(placed * 3), eventsMs: 400, totalMs: ms },
    };
    return;
  }
  // FULL
  const wouldMove = Math.round(seated * 0.021);
  if (open === 0 && A.fullEquivalent) {
    r.state = 'COMPLETED';
    r.outcome = 'UNCHANGED';
    r.inputDigest = A.last.inputDigest;
    r.outputDigest = A.last.outputDigest;
    r.stats = fullStats({ inserted: 0, moved: 0, released: 0, unchanged: seated }, 13_700);
    return;
  }
  const inDigest = digest(`alloc-in:${A.version + 1}`);
  const outDigest = digest(`alloc-out:${A.version + 1}`);
  if (!r.replace) {
    r.state = 'FAILED';
    r.outcome = 'REJECTED';
    r.error = {
      status: 409,
      code: 'ALLOCATION_WOULD_CHANGE',
      message: `seats already exist and a fresh allocation would change ${fmt(wouldMove)} of them and add ${fmt(open)}; pass replace:true to apply it, or run TOPUP to seat only the new applicants without moving anyone`,
      details: { wouldInsert: open, wouldMove, wouldRelease: 0, unchanged: seated - wouldMove, inputDigest: inDigest, outputDigest: outDigest },
    };
    return;
  }
  place(active(), [0, 1, 2], open - Math.round(open * 0.01));
  const stuck = Math.round(open * 0.01);
  A.late = 0;
  A.unallocated = stuck;
  A.fullEquivalent = true;
  A.version++;
  A.last = { inputDigest: inDigest, outputDigest: outDigest };
  DOWNSTREAM.reissue(wouldMove);
  r.state = 'COMPLETED';
  r.outcome = 'APPLIED';
  r.inputDigest = inDigest;
  r.outputDigest = outDigest;
  r.stats = { ...fullStats({ inserted: open - stuck, moved: wouldMove, released: 0, unchanged: seated - wouldMove }, 38_000), unallocated: stuck, applicants: seatedNow() + stuck };
}
const fmt = (n: number): string => n.toLocaleString('en-IN');

function tickRuns(): void {
  const now = Date.now();
  if (!A.lateApplied && now >= A.lateAt) {
    A.lateApplied = true;
    A.late += 143;
    A.version++;
  }
  for (const r of A.runs) {
    if (r._settled) continue;
    if (now >= r._doneAfter) settle(r);
    else if (now >= r._runAfter) {
      r.state = 'RUNNING';
      r.attempts = 1;
      r.startedAt ??= isoAt(r._runAfter);
    }
  }
}
function runView(r: ARun) {
  const { _t0, _runAfter, _doneAfter, _settled, _others, ...pub } = r;
  void _t0, void _runAfter, void _doneAfter, void _settled, void _others;
  const s = r.stats ?? {};
  return { ...pub, ...(r.kind === 'CANCEL_MOVE' ? { operationId: r.runId, affected: s.affected ?? null, moved: s.moved ?? null, unplaced: s.unplaced ?? null } : {}) };
}

function summaryOf(withCentres: boolean) {
  const view = (cap: number, assigned: number, gc: number, ga: number, sc: number, sa: number) => ({
    capacity: cap, assigned, free: cap - assigned, utilisation: cap > 0 ? r4(assigned / cap) : 0, ground: { capacity: gc, assigned: ga }, scribe: { capacity: sc, assigned: sa },
  });
  const oneCentre = (c: ACentre) => {
    const shifts = [0, 1, 2].map((s) => ({ shift: s + 1, ...view(capOf(c, s), c.assigned[s]!, c.status === 'ACTIVE' ? c.groundSeats : 0, c.groundAssigned[s]!, c.status === 'ACTIVE' ? c.scribeSlots : 0, c.scribeAssigned[s]!) }));
    const t = view(sum(shifts.map((x) => x.capacity)), sum(shifts.map((x) => x.assigned)), sum(shifts.map((x) => x.ground.capacity)), sum(shifts.map((x) => x.ground.assigned)), sum(shifts.map((x) => x.scribe.capacity)), sum(shifts.map((x) => x.scribe.assigned)));
    return { centreId: c.centreId, name: c.name, district: c.district, address: c.address, status: c.status, ...t, shifts };
  };
  const cs = A.centres.map(oneCentre);
  const tot = view(sum(cs.map((c) => c.capacity)), sum(cs.map((c) => c.assigned)), sum(cs.map((c) => c.ground.capacity)), sum(cs.map((c) => c.ground.assigned)), sum(cs.map((c) => c.scribe.capacity)), sum(cs.map((c) => c.scribe.assigned)));
  const districts = DISTRICTS.map((d) => {
    const mine = cs.filter((c) => c.district === d.code);
    const shifts = [0, 1, 2].map((s) => {
      const sl = mine.map((c) => c.shifts[s]!);
      return { shift: s + 1, ...view(sum(sl.map((x) => x.capacity)), sum(sl.map((x) => x.assigned)), sum(sl.map((x) => x.ground.capacity)), sum(sl.map((x) => x.ground.assigned)), sum(sl.map((x) => x.scribe.capacity)), sum(sl.map((x) => x.scribe.assigned))) };
    });
    const t = view(sum(mine.map((c) => c.capacity)), sum(mine.map((c) => c.assigned)), sum(mine.map((c) => c.ground.capacity)), sum(mine.map((c) => c.ground.assigned)), sum(mine.map((c) => c.scribe.capacity)), sum(mine.map((c) => c.scribe.assigned)));
    return { district: d.code, name: d.name, centres: mine.length, ...t, unallocated: d.code === 'D05' ? A.unallocated : 0, shifts };
  });
  const seated = tot.assigned;
  const act = seated + A.unallocated + A.late;
  const done = A.runs.filter((r) => r.state === 'COMPLETED').map((r) => ({ runId: r.runId, kind: r.kind, outcome: r.outcome, inputDigest: r.inputDigest, outputDigest: r.outputDigest, finishedAt: r.finishedAt }));
  return {
    examId: EXAM,
    shifts: [1, 2, 3],
    seed: 'ssrb',
    totals: { centres: cs.length, activeCentres: cs.filter((c) => c.status === 'ACTIVE').length, cancelledCentres: cs.filter((c) => c.status === 'CANCELLED').length, ...tot },
    applicants: { active: act, withdrawn: A.withdrawn, seated, unseated: act - seated, unallocated: A.unallocated, unallocatedNoAccessibleSeat: A.unallocated, pendingNextRun: A.late },
    districts,
    ...(withCentres ? { centres: cs } : {}),
    runs: { latestFull: done.find((r) => r.kind === 'FULL' && r.outcome === 'APPLIED') ?? null, latest: done.slice(0, 5) },
  };
}

const emptySummary = () => {
  const z = { capacity: 0, assigned: 0, free: 0, utilisation: 0, ground: { capacity: 0, assigned: 0 }, scribe: { capacity: 0, assigned: 0 } };
  return { examId: EXAM, shifts: [1, 2, 3], seed: null, totals: { centres: 0, activeCentres: 0, cancelledCentres: 0, ...z }, applicants: { active: 0, withdrawn: 0, seated: 0, unseated: 0, unallocated: 0, unallocatedNoAccessibleSeat: 0, pendingNextRun: 0 }, districts: [], centres: [], runs: { latestFull: null, latest: [] } };
};

reg('GET', '/api/v1/exams/:examId/allocation/summary', CTRL, (c) => {
  if (empty(c)) return emptySummary();
  tickRuns();
  return summaryOf(c.query.get('centres') !== 'false');
});

reg('GET', '/api/v1/exams/:examId/allocation/centres', ['controller', 'helpdesk', 'scanning_ops'], (c) => {
  if (empty(c)) return { items: [] };
  tickRuns();
  const district = c.query.get('district');
  const status = c.query.get('status');
  const limit = Number(c.query.get('limit') ?? 1000);
  const filtered = A.centres.filter((x) => (!district || x.district === district) && (!status || x.status === status));
  const items = searchCentres(filtered, c.query.get('q') ?? '', districtName)
    .slice(0, limit)
    .map((x) => ({
      centreId: x.centreId, name: x.name, district: x.district, address: x.address, status: x.status, seatsPerShift: x.seatsPerShift, groundSeats: x.groundSeats, scribeSlots: x.scribeSlots, cancelReason: x.cancelReason, cancelledAt: x.cancelledAt,
      shifts: [0, 1, 2].map((s) => ({ shift: s + 1, capacity: capOf(x, s), groundCapacity: x.status === 'ACTIVE' ? x.groundSeats : 0, scribeCapacity: x.status === 'ACTIVE' ? x.scribeSlots : 0, assigned: x.assigned[s], groundAssigned: x.groundAssigned[s], scribeAssigned: x.scribeAssigned[s] })),
    }));
  return { items };
});

reg('GET', '/api/v1/exams/:examId/allocation/runs', CTRL, (c) => {
  if (empty(c)) return { items: [] };
  tickRuns();
  const kind = c.query.get('kind');
  return { items: A.runs.filter((r) => !kind || r.kind === kind).slice(0, Number(c.query.get('limit') ?? 50)).map(runView) };
});
reg('GET', '/api/v1/exams/:examId/allocation/runs/:runId', CTRL, (c) => {
  tickRuns();
  const r = A.runs.find((x) => x.runId === c.params.runId);
  if (!r) throw notFound(`run ${c.params.runId} not found`);
  return runView(r);
});
reg('GET', '/api/v1/exams/:examId/allocation/operations/:operationId', CTRL, (c) => {
  tickRuns();
  const r = A.runs.find((x) => x.runId === c.params.operationId);
  if (!r) throw notFound(`operation ${c.params.operationId} not found`);
  return runView(r);
});

reg('POST', '/api/v1/exams/:examId/allocation/runs', CTRL, (c) => {
  const b = c.body as { kind?: string; seed?: string; replace?: boolean };
  if (b.kind !== 'FULL' && b.kind !== 'TOPUP') throw bad('kind must be FULL or TOPUP', [{ path: 'kind', message: 'FULL or TOPUP' }]);
  if (empty(c)) throw conflict('NO_APPLICANTS', 'There are no applicants or centres for this exam yet.');
  tickRuns();
  const r = newRun(c, b.kind, { seed: b.seed, replace: b.replace });
  return accepted({ runId: r.runId, kind: r.kind, state: r.state, seed: r.seed, replace: r.replace });
});

reg('POST', '/api/v1/exams/:examId/allocation/runs/:runId/verify', CTRL, (c) => {
  tickRuns();
  const r = A.runs.find((x) => x.runId === c.params.runId);
  if (!r) throw notFound(`run ${c.params.runId} not found`);
  if (r.kind !== 'FULL') throw err(422, 'VERIFY_UNSUPPORTED', 'only FULL runs can be replayed from their input; TOPUP and CANCEL_MOVE depend on the seats around them');
  if (r.state !== 'COMPLETED' || !r.outputDigest) throw conflict('RUN_NOT_COMPLETED', `run ${r.runId} has no result to verify (state ${r.state})`);
  const broken = scn.violation;
  return {
    runId: r.runId, kind: r.kind, source: 'snapshot', identical: !broken, inputDigest: r.inputDigest, outputDigest: r.outputDigest, recomputedInputDigest: r.inputDigest,
    recomputedDigest: broken ? digest('tampered') : r.outputDigest, applicants: Number((r.stats as { applicants?: number } | null)?.applicants ?? activeNow()),
  };
});

reg('POST', '/api/v1/exams/:examId/allocation/centres/:centreId/cancel', CTRL, (c) => {
  const id = c.params.centreId!;
  const centre = aCentre(id);
  if (!centre || empty(c)) throw notFound(`centre ${id} not found`);
  tickRuns();
  const old = A.runs.find((r) => r.kind === 'CANCEL_MOVE' && r.centreId === id);
  if (old) return accepted({ operationId: old.runId, centreId: id, state: old.state, created: false });
  const reason = String((c.body as { reason?: string }).reason ?? '').trim();
  if (!reason) throw bad('a reason is required', [{ path: 'reason', message: 'say why the centre is cancelled' }]);
  const r = newRun(c, 'CANCEL_MOVE', { centreId: id, reason });
  return accepted({ operationId: r.runId, centreId: id, state: r.state, created: true });
});

reg('GET', '/api/v1/exams/:examId/allocation/assignments/digest', CTRL, (c) => {
  tickRuns();
  const seated = seatedNow();
  const exCentre = c.query.get('excludeCentreId');
  const exRun = c.query.get('excludeRunId');
  if (exCentre) {
    const ce = aCentre(exCentre);
    const count = seated - (ce ? sum(ce.assigned) : 0);
    return { count, digest: digest(`others:${A.version}:${exCentre}`) };
  }
  if (exRun) {
    const r = A.runs.find((x) => x.runId === exRun);
    const moved = Number((r?.stats as { moved?: number } | null)?.moved ?? 0);
    return { count: seated - moved, digest: r?._others ?? digest(`all:${A.version}`) };
  }
  return { count: seated, digest: digest(`all:${A.version}`) };
});

/** a deterministic seat for any roll number: centre, shift and seat number */
function seatOf(w: Who) {
  if (w.isMe) {
    const s = mySeat();
    return { centreId: s.centre.id, shift: ME.shift, seatNo: s.seatNo, ground: s.accommodations.groundFloor, scribe: s.accommodations.scribe };
  }
  const r = rng(`seat:${w.index}`);
  const pool = A.centres.filter((c) => c.status === 'ACTIVE');
  const c = pool[Math.floor(r() * pool.length)]!;
  const ground = r() < 0.07;
  return { centreId: c.centreId, shift: 1 + Math.floor(r() * 3), seatNo: ground ? between(r, 1, Math.max(1, c.groundSeats)) : between(r, c.groundSeats + 1, c.seatsPerShift), ground, scribe: !ground && r() < 0.03 };
}
reg('GET', '/api/v1/exams/:examId/allocation/assignments', CTRL_HELP, (c) => {
  if (empty(c)) return { items: [], count: 0, nextCursor: null };
  const rollQ = c.query.get('rollNo');
  const cid = c.query.get('candidateId');
  const w = rollQ ? resolveRoll(rollQ) : cid ? resolveCandidate(cid) : null;
  if (!w || !(rollQ || cid)) return { items: [], count: 0, nextCursor: null };
  const s = seatOf(w);
  const masked = c.session?.role === 'helpdesk';
  const item = masked ? { rollNo: w.rollNo, centreId: s.centreId, shift: s.shift, seatNo: s.seatNo } : { candidateId: w.candidateId, rollNo: w.rollNo, centreId: s.centreId, shift: s.shift, seatNo: s.seatNo, ground: s.ground, scribe: s.scribe, fallback: false, assignmentVersion: w.isMe && W.cardVersion > 1 ? 2 : 1, runId: A.runs[A.runs.length - 1]!.runId };
  return { items: [item], count: 1, nextCursor: null };
});
reg('GET', '/api/v1/exams/:examId/allocation/unallocated', CTRL, () => ({
  items: Array.from({ length: A.unallocated }, (_, i) => ({ candidateId: uuidFrom(`unalloc:${i}`), rollNo: mkRoll(900_411 + i), reason: 'NO_ACCESSIBLE_SEAT', runId: A.runs[0]!.runId, needsGroundFloor: true, needsScribe: i % 2 === 0 })),
  nextCursor: null,
}));

reg('POST', '/api/v1/exams/:examId/allocation/centres/generate', ['admin'], (c) => {
  const b = c.body as { seed?: string; centres?: number };
  return { seed: b.seed ?? 'ssrb', centres: b.centres ?? 450, created: 0, updated: 0, unchanged: b.centres ?? 450, note: 'mock: the 450 demo centres already exist', sample: A.centres.slice(0, 3).map((x) => ({ centreId: x.centreId, name: x.name, district: x.district, seatsPerShift: x.seatsPerShift })) };
});

/* ================================================================== admit cards */

const DOWNSTREAM = {
  /** cards re-issued because seats moved (old ones superseded, new ones jump the queue) */
  reissued: 2_114,
  urgent: [] as Array<{ at: number; n: number }>,
  notified: [] as Array<{ at: number; n: number }>,
  reissue(n: number) {
    this.reissued += n;
    this.urgent.push({ at: Date.now(), n });
    this.notified.push({ at: Date.now(), n });
  },
  firstIssue(_n: number) {
    /* new seats join the bulk run: nothing is superseded */
  },
  urgentWaiting(now = Date.now()): number {
    const base = Math.round(9 + 7 * Math.sin(now / 9000));
    return base + sum(this.urgent.map((u) => Math.max(0, u.n - Math.floor(((now - u.at) / 1000) * 320))));
  },
  notifiedSoFar(now = Date.now()): number {
    return sum(this.notified.map((u) => Math.min(u.n, Math.floor(((now - u.at) / 1000) * 260))));
  },
};

interface CRun {
  runId: string;
  kind: 'RELEASE' | 'HEAL';
  healedRunId: string | null;
  planned: number;
  failed: number;
  base: number;
  rate: number;
  t0: number;
  /** completed runs are frozen */
  frozenDone?: number;
  completedAt?: number;
  requestedBy: string | null;
}
const CARD_TOTAL = SEATED0;
const CARD_RATE = 420;
const CARD_BASE = Math.round(CARD_TOTAL * 0.58);
const CR = {
  runs: [
    { runId: uuidFrom('cardrun:heal0'), kind: 'HEAL', healedRunId: uuidFrom('cardrun:pilot'), planned: 41, failed: 0, base: 0, rate: 0, t0: T0 - 2 * DAY + 3 * HOUR, frozenDone: 41, completedAt: T0 - 2 * DAY + 3 * HOUR + 29_000, requestedBy: ACCOUNTS.find((a) => a.role === 'controller')!.sub },
    { runId: uuidFrom('cardrun:pilot'), kind: 'RELEASE', healedRunId: null, planned: 4_800, failed: 41, base: 0, rate: 0, t0: T0 - 2 * DAY, frozenDone: 4_759, completedAt: T0 - 2 * DAY + 221_000, requestedBy: ACCOUNTS.find((a) => a.role === 'controller')!.sub },
    { runId: uuidFrom('cardrun:main'), kind: 'RELEASE', healedRunId: null, planned: CARD_TOTAL, failed: 3, base: CARD_BASE, rate: CARD_RATE, t0: T0 - CARD_BASE / CARD_RATE * 1000, requestedBy: ACCOUNTS.find((a) => a.role === 'controller')!.sub },
  ] as CRun[],
  parked: 3,
};
CR.runs.reverse();

function cardRunView(r: CRun, now = Date.now()) {
  let done: number;
  let completedAt = r.completedAt ?? null;
  const target = r.planned - r.failed;
  if (r.frozenDone !== undefined) done = r.frozenDone;
  else {
    done = Math.min(target, Math.floor(((now - r.t0) / 1000) * r.rate));
    if (done >= target) {
      completedAt = r.t0 + ((target - r.base) / r.rate) * 1000;
      r.frozenDone = target;
      r.completedAt = completedAt;
    }
  }
  const finished = completedAt !== null;
  const pending = Math.max(0, r.planned - done - r.failed);
  const rate = finished ? 0 : Math.round(r.rate * (1 + 0.045 * Math.sin(now / 7000)) * 100) / 100;
  const elapsed = ((completedAt ?? now) - r.t0) / 1000;
  const eta = finished ? 0 : Math.ceil(pending / Math.max(1, rate));
  return {
    runId: r.runId, examId: EXAM, kind: r.kind, healedRunId: r.healedRunId, state: finished ? 'COMPLETED' : 'RUNNING', planned: r.planned, total: r.planned, done, failed: r.failed, cancelled: 0, pending,
    percent: r.planned === 0 ? 100 : Math.round(((done + r.failed) / r.planned) * 1000) / 10, ratePerSec: rate, avgRatePerSec: elapsed > 0 ? Math.round((done / elapsed) * 100) / 100 : 0,
    etaSeconds: finished ? 0 : eta, etaAt: finished ? null : isoAt(now + eta * 1000), createdAt: isoAt(r.t0), completedAt: finished ? isoAt(completedAt!) : null, durationMs: finished ? Math.round(completedAt! - r.t0) : null, requestedBy: r.requestedBy,
  };
}

reg('GET', '/api/v1/exams/:examId/cards/runs', CTRL_HELP, (c) => (empty(c) ? { runs: [] } : { runs: CR.runs.map((r) => cardRunView(r)) }));
reg('GET', '/api/v1/exams/:examId/cards/runs/:runId', CTRL_HELP, (c) => {
  const r = CR.runs.find((x) => x.runId === c.params.runId);
  if (!r) throw notFound('no such card run');
  return cardRunView(r);
});

reg('GET', '/api/v1/exams/:examId/cards/summary', CTRL_HELP, (c) => {
  if (empty(c)) return { examId: EXAM, cards: { QUEUED: 0, ISSUED: 0, SUPERSEDED: 0, WITHDRAWN: 0 }, live: 0, queued: { waiting: 0, parkedFailed: 0, urgentWaiting: 0 }, runs: { open: 0, total: 0 }, queueDepthHint: { renderJobsReady: 0, renderConsumers: 3, renderJobsInOutbox: 0 } };
  const now = Date.now();
  const main = cardRunView(CR.runs.find((r) => r.kind === 'RELEASE' && r.planned === CARD_TOTAL)!, now);
  const urgent = DOWNSTREAM.urgentWaiting(now);
  const parked = CR.parked;
  const waitingBulk = Math.max(0, main.pending);
  const open = CR.runs.map((r) => cardRunView(r, now)).filter((r) => r.state !== 'COMPLETED').length;
  const issued = main.done + 4_759 - 41 + (A.runs.length > 3 ? 0 : 0);
  return {
    examId: EXAM,
    cards: { QUEUED: waitingBulk + parked + urgent, ISSUED: issued, SUPERSEDED: DOWNSTREAM.reissued, WITHDRAWN: 87 },
    live: waitingBulk + parked + urgent + issued,
    queued: { waiting: waitingBulk + urgent, parkedFailed: parked, urgentWaiting: urgent },
    runs: { open, total: CR.runs.length },
    queueDepthHint: { renderJobsReady: Math.ceil(waitingBulk / 100) + urgent, renderConsumers: 3, renderJobsInOutbox: Math.max(0, Math.round(12 * Math.sin(now / 5000) + 14)) },
  };
});

reg('POST', '/api/v1/exams/:examId/cards/release', CTRL, (c) => {
  if (empty(c)) throw conflict('EXAM_NOT_READY', 'the exam timetable (exam.created) has not reached the admit card service yet');
  const open = CR.runs.find((r) => cardRunView(r).state !== 'COMPLETED');
  if (open) return accepted({ runId: open.runId, state: 'PLANNING', alreadyPlanning: true });
  // nothing is missing: the planner records an empty run that completes at once (re-release only plans what is missing)
  const now = Date.now();
  const missing = A.late > 0 ? 0 : 0;
  const run: CRun = { runId: newId('cardrun'), kind: 'RELEASE', healedRunId: null, planned: missing, failed: 0, base: 0, rate: 0, t0: now, frozenDone: missing, completedAt: now + 1_200, requestedBy: c.session?.sub ?? null };
  CR.runs.unshift(run);
  return accepted({ runId: run.runId, state: 'PLANNING', alreadyPlanning: false });
});

reg('POST', '/api/v1/exams/:examId/cards/runs/:runId/heal', CTRL, (c) => {
  const r = CR.runs.find((x) => x.runId === c.params.runId);
  if (!r) throw notFound('no such card run');
  const now = Date.now();
  const parked = CR.parked;
  const heal: CRun = { runId: newId('cardrun'), kind: 'HEAL', healedRunId: r.runId, planned: parked, failed: 0, base: 0, rate: 1, t0: now, requestedBy: c.session?.sub ?? null };
  heal.frozenDone = parked;
  heal.completedAt = now + 3_000;
  CR.runs.unshift(heal);
  const main = CR.runs.find((x) => x.runId === r.runId)!;
  main.failed = Math.max(0, main.failed - parked);
  CR.parked = 0;
  return accepted({ runId: heal.runId, healedRunId: r.runId, alreadyPlanning: false, replacedFailed: parked, requeued: 6 });
});

/* the card history of a candidate: the live card, every earlier version, and why each stopped being valid */
function cardVersionsFor(w: Who) {
  const seat = seatOf(w);
  const mkSeat = (centreId: string, shift: number, seatNo: number, v: number) => ({ centreId, shift, seatNo, ground: seat.ground, scribe: seat.scribe, assignmentVersion: v });
  const tokenOf = (v: number): string => (w.isMe ? cardToken(v) : `${hex(rng(`tok:${w.candidateId}:${v}`), 22)}.${hex(rng(`sig:${w.candidateId}:${v}`), 14)}`);
  const version = (v: number, status: 'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN', o: { centre: string; shift: number; seatNo: number; photo: number; at: number; invalidAt?: number; reason?: string; urgent?: boolean; ordinal?: number | null; run?: string | null }) => ({
    version: v, status, token: tokenOf(v), runId: o.run ?? null, ordinal: o.ordinal ?? null, urgent: !!o.urgent, seat: mkSeat(o.centre, o.shift, o.seatNo, v), photoVersion: o.photo,
    objectKey: status === 'QUEUED' ? null : `cards/${EXAM}/${w.candidateId}/v${v}.pdf`, sizeBytes: status === 'QUEUED' ? null : 38_400 + ((w.index * 37 + v * 911) % 6_000), failCount: 0, lastError: null, parkedFailed: false,
    createdAt: isoAt(o.at - 40_000), issuedAt: status === 'QUEUED' ? null : isoAt(o.at), invalidatedAt: o.invalidAt ? isoAt(o.invalidAt) : null, reason: o.reason ?? null,
  });
  const mainRun = CR.runs.find((r) => r.planned === CARD_TOTAL)!.runId;
  const out: Array<ReturnType<typeof version>> = [];
  if (w.isMe) {
    const s = mySeat();
    const cur = { centre: s.centre.id, shift: ME.shift, seatNo: s.seatNo };
    if (W.stage === 'queued' || W.stage === 'generating') out.push(version(1, 'QUEUED', { ...cur, photo: Math.max(1, W.photoVersion), at: Date.now(), ordinal: CARD.ordinal, run: mainRun }));
    else if (W.stage === 'ready' || W.stage === 'replaced') {
      const n = W.cardVersion;
      const old = (v: number) => ({ centre: A.centres[Math.max(0, v - 1)]!.centreId, shift: ME.shift, seatNo: 214 + (v - 1) * 17 });
      for (let v = 1; v < n + (W.stage === 'replaced' ? 1 : 0); v++) {
        const o = v === n && W.stage === 'ready' ? cur : old(v);
        out.push(version(v, 'SUPERSEDED', { ...o, photo: Math.max(1, W.photoVersion), at: T0 - 52 * HOUR + (v - 1) * 47 * HOUR, invalidAt: T0 - 5 * HOUR - (n - v) * HOUR, reason: v % 2 ? 'SEAT_CHANGED' : 'PHOTO_UPDATED', run: v === 1 ? mainRun : null, ordinal: v === 1 ? CARD.ordinal : null }));
      }
      if (W.stage === 'ready') out.push(version(n, 'ISSUED', { ...cur, photo: Math.max(1, W.photoVersion), at: T0 - (n > 1 ? 5 : 52) * HOUR, urgent: n > 1, run: n === 1 ? mainRun : null, ordinal: n === 1 ? CARD.ordinal : null }));
      else out.push(version(n + 1, 'QUEUED', { ...cur, photo: Math.max(1, W.photoVersion), at: Date.now(), urgent: true }));
      out.splice(0, out.length, ...out.filter((x, i, a) => a.findIndex((y) => y.version === x.version) === i));
    }
  } else {
    const story = w.index % 5;
    const home = { centre: seat.centreId, shift: seat.shift, seatNo: seat.seatNo };
    const before = { centre: A.centres[(w.index * 13) % 450]!.centreId, shift: seat.shift, seatNo: 300 + (w.index % 400) };
    const issuedAt = T0 - (2 + (w.index % 20) / 10) * DAY;
    if (story === 0 || story === 4) out.push(version(1, 'ISSUED', { ...home, photo: 1, at: issuedAt, run: mainRun, ordinal: w.index }));
    else if (story === 1) {
      out.push(version(1, 'SUPERSEDED', { ...before, photo: 1, at: issuedAt, invalidAt: T0 - 2 * DAY, reason: 'SEAT_CHANGED', run: mainRun, ordinal: w.index }));
      out.push(version(2, 'ISSUED', { ...home, photo: 1, at: T0 - 2 * DAY + 41_000, urgent: true }));
    } else if (story === 2) out.push(version(1, 'QUEUED', { ...home, photo: 1, at: Date.now(), run: mainRun, ordinal: w.index + 300_000 }));
    else {
      out.push(version(1, 'SUPERSEDED', { ...home, photo: 1, at: issuedAt, invalidAt: T0 - 9 * HOUR, reason: 'PHOTO_UPDATED', run: mainRun, ordinal: w.index }));
      out.push(version(2, 'ISSUED', { ...home, photo: 2, at: T0 - 9 * HOUR + 38_000, urgent: true }));
    }
  }
  return { seat, versions: out.sort((a, b) => b.version - a.version) };
}

reg('GET', '/api/v1/exams/:examId/cards/candidates/:candidateId', ['helpdesk', 'controller'], (c) => {
  const w = empty(c) ? null : resolveCandidate(c.params.candidateId!);
  if (!w) throw notFound('no such candidate');
  const { seat, versions } = cardVersionsFor(w);
  const live = versions.find((v) => v.status === 'QUEUED' || v.status === 'ISSUED');
  return {
    candidateId: w.candidateId,
    candidate: { rollNo: w.rollNo, status: 'ACTIVE', photoVersion: Math.max(1, ...versions.map((v) => v.photoVersion), 1) },
    seat: { centreId: seat.centreId, shift: seat.shift, seatNo: seat.seatNo, ground: seat.ground, scribe: seat.scribe, assignmentVersion: versions[0]?.seat.assignmentVersion ?? 1, released: false },
    liveVersion: live?.version ?? null,
    versions,
  };
});

/* ================================================================== helpdesk timeline */

interface TlEntry {
  at: string;
  kind: string;
  title: string;
  detail: Record<string, unknown>;
  traceId: string;
}
const centreName = (id: string): string => aCentre(id)?.name ?? id;

function timelineFor(w: Who): TlEntry[] {
  const out: TlEntry[] = [];
  const add = (ms: number, kind: string, title: string, detail: Record<string, unknown> = {}) => out.push({ at: isoAt(ms), kind, title, detail, traceId: `mock-${hex(rng(`tl:${w.candidateId}:${kind}:${ms}`), 12)}` });
  const r = rng(`tl:${w.index}`);
  const submitted = w.isMe ? T0 - 21 * DAY : T0 - between(r, 12, 27) * DAY;
  const waived = !w.isMe && r() < 0.05;
  add(submitted, 'APPLICATION_SUBMITTED', waived ? 'Application submitted (fee waiver claimed)' : 'Application submitted', { rollNo: w.rollNo, waiverClaim: waived ? { category: 'BPL' } : null });
  add(submitted + 22 * MIN, waived ? 'PAYMENT_WAIVED' : 'PAYMENT_CAPTURED', waived ? 'Exam fee waived (BPL)' : 'Exam fee of ₹500.00 received', waived ? { reason: 'BPL', policyVersion: 1 } : { purpose: 'EXAM_FEE', amountPaise: 50_000 });
  add(submitted + 22 * MIN + 2_000, 'APPLICATION_COMPLETED', waived ? 'Application completed (fee waived)' : 'Application completed (fee paid)', { rollNo: w.rollNo, waived });
  const seat = seatOf(w);
  const shiftOf = (n: number) => SHIFT_DEFS[n - 1]!;
  const placeOf = (id: string, shift: number, seatNo: number) => `${centreName(id)} (shift ${shift}, seat ${seatNo})`;
  const cards = cardVersionsFor(w).versions.slice().reverse();
  const first = cards[0];
  if (w.isMe && !atLeast('seated')) return out;
  add(T0 - 6 * DAY, 'SEAT_ASSIGNED', `Seat assigned: ${placeOf(first?.seat.centreId ?? seat.centreId, first?.seat.shift ?? seat.shift, first?.seat.seatNo ?? seat.seatNo)}`, { centreId: first?.seat.centreId, shift: first?.seat.shift, seatNo: first?.seat.seatNo, assignmentVersion: 1, run: 'FULL', fallback: false, previous: null });
  cards.forEach((c, i) => {
    const sh = shiftOf(c.seat.shift);
    const ce = aCentre(c.seat.centreId);
    const prev = cards[i - 1];
    if (prev && c.status !== 'QUEUED') {
      if (prev.reason === 'SEAT_CHANGED') add(Date.parse(prev.invalidatedAt!) - 3_000, 'SEAT_MOVED', `Seat moved from ${placeOf(prev.seat.centreId, prev.seat.shift, prev.seat.seatNo)} to ${placeOf(c.seat.centreId, c.seat.shift, c.seat.seatNo)}`, { centreId: c.seat.centreId, shift: c.seat.shift, seatNo: c.seat.seatNo, assignmentVersion: 2, run: 'CANCEL_MOVE', fallback: false, previous: { centreId: prev.seat.centreId, shift: prev.seat.shift, seatNo: prev.seat.seatNo } });
      add(Date.parse(prev.invalidatedAt!), 'CARD_INVALIDATED', `Admit card v${prev.version} invalidated – ${prev.reason === 'SEAT_CHANGED' ? 'seat changed' : 'photo updated'}`, { version: prev.version, reason: prev.reason });
    }
    if (c.status === 'ISSUED' || c.status === 'SUPERSEDED') {
      const why = prev ? (prev.reason === 'SEAT_CHANGED' ? `seat moved from ${placeOf(prev.seat.centreId, prev.seat.shift, prev.seat.seatNo)} to ${placeOf(c.seat.centreId, c.seat.shift, c.seat.seatNo)}` : 'photo updated') : `${ce?.name ?? c.seat.centreId}, ${sh.label} (${sh.date} ${sh.startTime}), seat ${c.seat.seatNo}`;
      add(Date.parse(c.issuedAt!), 'CARD_ISSUED', `Admit card v${c.version} issued – ${why}`, { version: c.version, centre: { id: c.seat.centreId, name: ce?.name, district: ce?.district }, shift: { label: sh.label, date: sh.date, startTime: sh.startTime }, seatNo: c.seat.seatNo, urgent: c.urgent });
    }
  });
  const g = gate();
  if (g.state === 'LIVE') add(Date.parse(g.publishedAt!), 'RESULT_PUBLISHED', `Result revision ${g.revision} (${g.revision === 1 ? 'initial' : 'correction'}) published: ${g.revision === 1 ? 'Initial publication' : 'Answer key corrected after expert review'}`, { revision: g.revision, kind: g.revision === 1 ? 'INITIAL' : 'CORRECTION', publishAt: g.publishAt, count: SEATED0, changedCount: g.revision === 1 ? 0 : 12_406, reason: 'Initial publication' });
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

function cardStatusFor(w: Who) {
  const vs = cardVersionsFor(w).versions;
  const cur = vs[0];
  if (!cur) return { state: 'NOT_RELEASED', message: 'Admit cards have not been released for this roll number yet.' };
  const ce = aCentre(cur.seat.centreId);
  const sh = SHIFT_DEFS[cur.seat.shift - 1]!;
  if (cur.status === 'ISSUED') return { state: 'READY', version: cur.version, message: 'Your admit card is ready.', downloadUrl: `/api/v1/exams/${EXAM}/cards/me/download`, centre: { id: ce?.centreId, name: ce?.name, district: ce?.district, address: ce?.address }, shift: sh, seatNo: cur.seat.seatNo, accommodations: { groundFloor: cur.seat.ground, scribe: cur.seat.scribe }, issuedAt: cur.issuedAt };
  const pos = w.isMe ? cardPosition() : { runDone: Math.floor(CARD_BASE), ahead: Math.max(0, w.index + 300_000 - CARD_BASE), rate: CARD_RATE, eta: Math.ceil(Math.max(0, w.index + 300_000 - CARD_BASE) / CARD_RATE) };
  const position = { ordinal: w.isMe ? CARD.ordinal : w.index + 300_000, aheadOfYou: pos.ahead, runDone: pos.runDone, runTotal: CARD_TOTAL, etaSeconds: pos.eta };
  const prev = vs[1];
  if (cur.status === 'QUEUED' && prev?.status === 'SUPERSEDED') return { state: 'REPLACED', version: prev.version, reason: prev.reason, message: `Your previous admit card (v${prev.version}) is no longer valid because ${prev.reason === 'SEAT_CHANGED' ? 'your seat or centre changed' : 'your photo was updated'}. A new card is being generated; do not use the old one.` };
  return { state: pos.ahead === 0 ? 'GENERATING' : 'QUEUED', position, message: pos.ahead === 0 ? 'Your admit card is being generated.' : 'Your admit card is waiting to be generated.' };
}

function answerCard(w: Who): string {
  const vs = cardVersionsFor(w).versions;
  const cur = vs[0];
  if (!cur) return 'No admit card has been generated for this roll number yet, and the candidate is not in any card run.';
  const older = vs.filter((v) => v.version < cur.version).reverse();
  const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '');
  const history = older.length ? ` Earlier version${older.length > 1 ? 's' : ''}: ${older.map((v) => `v${v.version} was replaced on ${day(v.invalidatedAt)} (${v.reason === 'SEAT_CHANGED' ? 'seat or centre changed' : 'photo updated'}, was at ${centreName(v.seat.centreId)} seat ${v.seat.seatNo})`).join('; ')}.` : '';
  const ce = aCentre(cur.seat.centreId);
  const sh = SHIFT_DEFS[cur.seat.shift - 1]!;
  if (cur.status === 'ISSUED') return `Admit card v${cur.version} is ready and valid: ${ce?.name}, ${districtOf(ce)}, ${sh.label} on ${sh.date} at ${sh.startTime}, seat ${cur.seat.seatNo}. The candidate can download it now.${history}`;
  if (cur.status === 'QUEUED' && vs[1]) return `Admit card v${vs[1].version} is no longer valid because ${vs[1].reason === 'SEAT_CHANGED' ? 'seat or centre changed' : 'the photo was updated'}; a replacement is being generated. The candidate must not use the old card.${history}`;
  const st = cardStatusFor(w) as { position?: { ordinal: number; aheadOfYou: number; etaSeconds: number } };
  return `The admit card is queued for generation: position ${fmt(st.position?.ordinal ?? 0)} in the run, about ${fmt(st.position?.aheadOfYou ?? 0)} cards ahead, roughly ${Math.ceil((st.position?.etaSeconds ?? 0) / 60)} min at the current rate.`;
}
const districtOf = (c: ACentre | undefined): string => DISTRICTS.find((d) => d.code === c?.district)?.name ?? '';

function answerMarks(w: Who): string {
  const g = gate();
  if (g.state !== 'LIVE') return 'Results are not published yet.';
  if (g.revision === 1) return `Result revision 1 (initial) is the only published result: normalised marks ${w.isMe ? '119.20' : (110 + (w.index % 60)).toFixed(2)}, rank ${w.isMe ? 4210 : 1000 + ((w.index * 7919) % 400_000)}. Marks have not changed since publication.`;
  if (!w.isMe && w.index % 3 !== 0) return 'Result revision 2 (correction) is published; it did not change this candidate’s marks or rank. Revision 2 only changed candidates whose answers were affected by the corrected key.';
  return 'Result revision 1 showed normalised marks 119.20 (rank 4210); revision 2 shows 123.17 (rank 3987), a change of +3.97. Reason recorded for revision 2: Answer key corrected after expert review (Q17, Q88, Q103); shift 2 normalisation recomputed. Answer-key changes that affected this candidate: Q17 (answer changed: B -> C, your answer C, +1.25); Q88 (dropped: D -> !, your answer blank, +1.00); Q103 (alternate accepted: A -> AC, your answer C, +1.25). Shift 2 normalisation parameters were also updated (shift mean 74.20 -> 74.65).';
}

reg('GET', '/api/v1/exams/:examId/timeline/:rollNo', HELPDESK, (c) => {
  const w = empty(c) ? null : resolveRoll(c.params.rollNo!);
  if (!w) throw notFound('unknown roll number');
  const entries = timelineFor(w);
  const g = gate();
  return {
    rollNo: w.rollNo,
    candidate: { candidateId: w.candidateId, name: maskName(w.name) },
    card: cardStatusFor(w),
    result: { state: g.state, revision: g.revision ?? null },
    answers: { whereIsMyAdmitCard: answerCard(w), whyDidMyMarksChange: answerMarks(w) },
    count: entries.length,
    entries,
  };
});

/* ================================================================== finance */

const FEE = 50_000;
const DEMO_POLICY = { version: 1, amountPaise: FEE, objectionFeePaise: 10_000, waiverCategories: ['BPL', 'PWD', 'EX_SERVICEMAN'], source: 'exam.created', createdAt: isoAt(T0 - 40 * DAY) };
const FIN_ACTIVE = SEATED0;
const FIN_WAIVED = Math.round(FIN_ACTIVE * 0.0467);
const FIN_DUP = 37;
const FIN_PAYING = FIN_ACTIVE - FIN_WAIVED;
const FIN_OBJ_BATCHES = scn.keys === 'none' ? 0 : 5_912;
const FIN_OBJ_REFUNDS = scn.keys === 'final' ? 392 : 0;
const FIN_N = FIN_PAYING + FIN_WAIVED + 2 * FIN_DUP + FIN_OBJ_BATCHES + FIN_OBJ_REFUNDS;
type Special = 'W' | 'DC' | 'DR' | 'OC' | 'OR';
const SPECIAL = new Map<number, [Special, number]>();
const OBJ_Q: number[] = [];
const REF_Q: number[] = [];
(function placeSpecials() {
  const r = rng('finance-ledger');
  const free = (s: number): boolean => s >= 1 && s <= FIN_N && !SPECIAL.has(s);
  const draw = (): number => {
    for (;;) {
      const s = 1 + Math.floor(r() * FIN_N);
      if (free(s)) return s;
    }
  };
  for (let k = 0; k < FIN_DUP; k++) {
    for (;;) {
      const s = draw();
      if (free(s + 1)) {
        SPECIAL.set(s, ['DC', k]);
        SPECIAL.set(s + 1, ['DR', k]);
        break;
      }
    }
  }
  for (let k = 0; k < FIN_WAIVED; k++) SPECIAL.set(draw(), ['W', k]);
  for (let k = 0; k < FIN_OBJ_BATCHES; k++) {
    SPECIAL.set(draw(), ['OC', k]);
    OBJ_Q.push(1 + Math.floor(rng(`oc:${k}`)() * 6));
  }
  for (let k = 0; k < FIN_OBJ_REFUNDS; k++) {
    SPECIAL.set(draw(), ['OR', k]);
    REF_Q.push(1 + Math.floor(rng(`or:${k}`)() * 3));
  }
})();
const SPECIAL_SEQ = [...SPECIAL.keys()].sort((a, b) => a - b);
const LEDGER_START = T0 - 24 * DAY;
const LEDGER_STEP = (23.8 * DAY) / FIN_N;

interface LRow {
  candidateId: string;
  id: string;
  seq: number;
  intentId: string;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  amountPaise: number;
  ref: string;
  purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
  refId: string | null;
  reason: string | null;
  createdAt: string;
  gatewayRef: string | null;
  meta: Record<string, unknown>;
}
const intents = new Map<string, { seq: number; extra?: number }>();
const EXTRA: LRow[] = [];
const WAIVER_CATS = ['BPL', 'PWD', 'EX_SERVICEMAN'];

function ledgerAt(seq: number): LRow {
  if (seq > FIN_N) return EXTRA[seq - FIN_N - 1]!;
  const sp = SPECIAL.get(seq);
  const when = isoAt(LEDGER_START + seq * LEDGER_STEP + ((seq * 7919) % 1000));
  const who = whoOf(seq);
  const base = { seq, id: uuidFrom(`led:${seq}`), createdAt: when };
  const reg2 = (intentId: string) => intents.set(intentId, { seq });
  if (!sp) {
    const intentId = uuidFrom(`int:${seq}`);
    reg2(intentId);
    return { ...base, candidateId: who.candidateId, intentId, kind: 'CHARGE', amountPaise: FEE, ref: `charge:${intentId}`, purpose: 'EXAM_FEE', refId: null, reason: null, gatewayRef: `order_${hex(rng(`ord:${seq}`), 14)}`, meta: { source: seq % 9 === 0 ? 'status-query' : 'callback', late: false } };
  }
  const [t, k] = sp;
  if (t === 'W') {
    const intentId = uuidFrom(`int:${seq}`);
    reg2(intentId);
    const cat = WAIVER_CATS[k % 3]!;
    return { ...base, candidateId: who.candidateId, intentId, kind: 'WAIVER', amountPaise: 0, ref: `waiver:${EXAM}:${who.candidateId}`, purpose: 'EXAM_FEE', refId: null, reason: cat, gatewayRef: null, meta: { waivedPaise: FEE, category: cat, certificateNo: `${cat}/${2026}/${10_000 + k}`, policyVersion: 1 } };
  }
  if (t === 'DC') {
    const dupIntent = uuidFrom(`dup:${k}`);
    reg2(dupIntent);
    return { ...base, candidateId: who.candidateId, intentId: dupIntent, kind: 'CHARGE', amountPaise: FEE, ref: `charge:${dupIntent}`, purpose: 'EXAM_FEE', refId: null, reason: null, gatewayRef: `order_${hex(rng(`dord:${k}`), 14)}`, meta: { duplicate: true, reason: 'second capture for the same applicant and fee' } };
  }
  if (t === 'DR') {
    const dupIntent = uuidFrom(`dup:${k}`);
    reg2(dupIntent);
    const prev = whoOf(seq - 1);
    return { ...base, candidateId: prev.candidateId, intentId: dupIntent, kind: 'REFUND', amountPaise: -FEE, ref: `refund:dup:${dupIntent}`, purpose: 'EXAM_FEE', refId: null, reason: 'DUPLICATE_CHARGE', gatewayRef: `rfnd_${hex(rng(`drf:${k}`), 12)}`, meta: { source: 'auto-refund' } };
  }
  if (t === 'OC') {
    const intentId = uuidFrom(`oint:${k}`);
    reg2(intentId);
    return { ...base, candidateId: who.candidateId, intentId, kind: 'CHARGE', amountPaise: 10_000 * OBJ_Q[k]!, ref: `charge:${intentId}`, purpose: 'OBJECTION_FEE', refId: `batch-${hex(rng(`b:${k}`), 8)}`, reason: null, gatewayRef: `order_${hex(rng(`oord:${k}`), 14)}`, meta: { source: 'callback', late: false } };
  }
  const intentId = uuidFrom(`oint:${k * 15 % Math.max(1, FIN_OBJ_BATCHES)}`);
  reg2(intentId);
  return { ...base, candidateId: who.candidateId, intentId, kind: 'REFUND', amountPaise: -10_000 * REF_Q[k]!, ref: `refund:objection:${uuidFrom(`obj:${k}`).slice(0, 18)}`, purpose: 'OBJECTION_FEE', refId: `batch-${hex(rng(`b:${k}`), 8)}`, reason: 'OBJECTION_UPHELD', gatewayRef: `rfnd_${hex(rng(`orf:${k}`), 12)}`, meta: { source: 'refund-job' } };
}
const ledgerTotal = (): number => FIN_N + EXTRA.length;

/* money counters that move when disputes are resolved or payments are reconciled */
const F = {
  pending: 2_317,
  created: 94,
  failedAttempts: 15_402,
  expired: 611,
  extraCharged: 0,
  extraCount: 0,
  extraRefunded: 0,
  extraRefundCount: 0,
  pendingRefunds: scn.keys === 'final' ? 14 : 0,
};
interface Dispute {
  intentId: string;
  candidateId: string;
  detail: string;
  successCallbacks: number;
  since: string;
  gateway: { status: 'CAPTURED' | 'FAILED' | 'NOT_FOUND'; capturedAmountPaise: number };
  amountPaise: number;
  orderId: string;
}
const DISPUTES: Dispute[] = [
  { intentId: uuidFrom('disp:1'), candidateId: whoOf(512_331).candidateId, detail: 'the callback said CAPTURED but the status query says FAILED (order order_9c1e44a0b2f7d3)', successCallbacks: 2, since: isoAt(T0 - 3 * HOUR), gateway: { status: 'FAILED', capturedAmountPaise: 0 }, amountPaise: FEE, orderId: 'order_9c1e44a0b2f7d3' },
  { intentId: uuidFrom('disp:2'), candidateId: whoOf(88_204).candidateId, detail: 'the callback said FAILED but the status query says CAPTURED for exactly ₹500 (order order_41b7a09ce52d18)', successCallbacks: 0, since: isoAt(T0 - 95 * MIN), gateway: { status: 'CAPTURED', capturedAmountPaise: FEE }, amountPaise: FEE, orderId: 'order_41b7a09ce52d18' },
  { intentId: uuidFrom('disp:3'), candidateId: whoOf(731_058).candidateId, detail: 'the gateway reports order order_7ad03e6f1c9b25 CAPTURED for ₹50 but the payment is for ₹500', successCallbacks: 1, since: isoAt(T0 - 26 * MIN), gateway: { status: 'CAPTURED', capturedAmountPaise: 5_000 }, amountPaise: FEE, orderId: 'order_7ad03e6f1c9b25' },
];
const POLICY = { ...DEMO_POLICY };

function finSums() {
  let obj = 0;
  for (const q of OBJ_Q) obj += 10_000 * q;
  let objRef = 0;
  for (const q of REF_Q) objRef += 10_000 * q;
  const exCharged = (FIN_PAYING + FIN_DUP) * FEE + F.extraCharged;
  const exRefundedDup = FIN_DUP * FEE;
  return { obj, objRef, exCharged, exRefundedDup };
}

reg('GET', '/api/v1/exams/:examId/payments/summary', FINANCE, (c) => {
  const { obj, objRef, exCharged, exRefundedDup } = finSums();
  const none = empty(c);
  const z = (n: number): number => (none ? 0 : n);
  const captured = z(FIN_PAYING + F.extraCount);
  const waivers = z(FIN_WAIVED);
  const dupCount = z(FIN_DUP);
  const exFee = { chargedPaise: z(exCharged), refundedPaise: z(exRefundedDup + F.extraRefunded), netPaise: z(exCharged - exRefundedDup - F.extraRefunded), waivers };
  const objFee = { chargedPaise: z(obj), refundedPaise: z(objRef), netPaise: z(obj - objRef), waivers: 0 };
  const open = none ? 0 : DISPUTES.length;
  const refProcessed = z(dupCount + FIN_OBJ_REFUNDS - F.pendingRefunds + F.extraRefundCount);
  const refPending = z(F.pendingRefunds);
  const byKind = none
    ? []
    : [
        { purpose: 'EXAM_FEE', kind: 'CHARGE', reason: null, count: FIN_PAYING + FIN_DUP + F.extraCount, totalPaise: exCharged },
        { purpose: 'EXAM_FEE', kind: 'REFUND', reason: 'DUPLICATE_CHARGE', count: FIN_DUP + F.extraRefundCount, totalPaise: -(exRefundedDup + F.extraRefunded) },
        ...WAIVER_CATS.map((cat, i) => ({ purpose: 'EXAM_FEE', kind: 'WAIVER', reason: cat, count: Math.floor(FIN_WAIVED / 3) + (i < FIN_WAIVED % 3 ? 1 : 0), totalPaise: 0 })),
        ...(FIN_OBJ_BATCHES ? [{ purpose: 'OBJECTION_FEE', kind: 'CHARGE', reason: null, count: FIN_OBJ_BATCHES, totalPaise: obj }] : []),
        ...(FIN_OBJ_REFUNDS ? [{ purpose: 'OBJECTION_FEE', kind: 'REFUND', reason: 'OBJECTION_UPHELD', count: FIN_OBJ_REFUNDS, totalPaise: -objRef }] : []),
      ];
  return {
    examId: EXAM,
    policy: { version: POLICY.version, amountPaise: POLICY.amountPaise, objectionFeePaise: POLICY.objectionFeePaise, waiverCategories: POLICY.waiverCategories },
    intents: { byPurposeAndStatus: none ? {} : { EXAM_FEE: { CAPTURED: captured, WAIVED: waivers, DUPLICATE: dupCount, PENDING: F.pending, CREATED: F.created, DISPUTED: open, FAILED: F.failedAttempts, EXPIRED: F.expired }, ...(FIN_OBJ_BATCHES ? { OBJECTION_FEE: { CAPTURED: FIN_OBJ_BATCHES, PENDING: 12 } } : {}) } },
    ledger: { byKind, examFee: exFee, objectionFee: objFee, chargedPaise: exFee.chargedPaise + objFee.chargedPaise, refundedPaise: exFee.refundedPaise + objFee.refundedPaise, netPaise: exFee.netPaise + objFee.netPaise },
    refunds: {
      byStatus: none ? {} : { PROCESSED: { count: refProcessed, paise: dupCount * FEE + F.extraRefunded + objRef - (refPending ? 14 * 10_000 : 0) }, ...(refPending ? { PENDING: { count: refPending, paise: 14 * 10_000 } } : {}) },
      byReason: none ? [] : [{ reason: 'DUPLICATE_CHARGE', status: 'PROCESSED', count: dupCount + F.extraRefundCount, paise: dupCount * FEE + F.extraRefunded }, ...(FIN_OBJ_REFUNDS ? [{ reason: 'OBJECTION_UPHELD', status: 'PROCESSED', count: FIN_OBJ_REFUNDS - refPending, paise: objRef - 14 * 10_000 }, ...(refPending ? [{ reason: 'OBJECTION_UPHELD', status: 'PENDING', count: refPending, paise: 14 * 10_000 }] : [])] : [])],
    },
    disputes: { open },
    callbacks: none ? { received: 0, deliveries: 0, duplicateDeliveries: 0, unresolvedSuccessClaims: 0 } : { received: FIN_PAYING + 12_410, deliveries: FIN_PAYING + 12_410 + 38_911, duplicateDeliveries: 38_911, unresolvedSuccessClaims: F.pending > 0 ? Math.min(F.pending, 41) : 0 },
  };
});

reg('GET', '/api/v1/exams/:examId/payments/ledger', FINANCE, (c) => {
  if (empty(c)) return { entries: [], nextCursor: null };
  const limit = Math.min(1000, Number(c.query.get('limit') ?? 100));
  const kind = c.query.get('kind');
  const cand = c.query.get('candidateId');
  const cursor = c.query.get('cursor') ? Number(c.query.get('cursor')) : 0;
  const out: LRow[] = [];
  if (cand) {
    const w = byCandidate.get(cand);
    if (w) {
      for (const s of [w.index, ...SPECIAL_SEQ.filter((x) => x === w.index + 1)]) {
        if (s > cursor && s <= ledgerTotal()) {
          const row = ledgerAt(s);
          if (row.candidateId === cand && (!kind || row.kind === kind)) out.push(row);
        }
      }
      for (const row of EXTRA) if (row.candidateId === cand && row.seq > cursor && (!kind || row.kind === kind)) out.push(row);
    }
    return { entries: out.slice(0, limit), nextCursor: null };
  }
  const total = ledgerTotal();
  let s = cursor;
  if (kind && kind !== 'CHARGE') {
    const wanted = (t: Special): boolean => (kind === 'WAIVER' ? t === 'W' : t === 'DR' || t === 'OR');
    for (const q of SPECIAL_SEQ) {
      if (q <= cursor) continue;
      const sp = SPECIAL.get(q)!;
      if (wanted(sp[0])) out.push(ledgerAt(q));
      if (out.length > limit) break;
    }
    if (kind === 'REFUND') for (const row of EXTRA) if (row.kind === 'REFUND' && row.seq > cursor) out.push(row);
    out.sort((a, b) => a.seq - b.seq);
  } else {
    while (out.length <= limit && s < total) {
      s++;
      const row = ledgerAt(s);
      if (!kind || row.kind === kind) out.push(row);
    }
  }
  const page = out.slice(0, limit);
  return { entries: page, nextCursor: out.length > limit ? page[page.length - 1]!.seq : null };
});

reg('GET', '/api/v1/exams/:examId/payments/refunds', FINANCE, (c) => {
  if (empty(c)) return { refunds: [] };
  const status = c.query.get('status');
  const rows: Array<Record<string, unknown>> = [];
  const entry = (seq: number, pending: boolean) => {
    const l = ledgerAt(seq);
    return {
      refundRef: l.ref.replace(/^refund:/, ''), reason: l.reason, purpose: l.purpose, refId: l.refId, objectionId: l.reason === 'OBJECTION_UPHELD' ? l.ref.replace('refund:objection:', '') : null, amountPaise: -l.amountPaise, status: pending ? 'PENDING' : 'PROCESSED',
      requestedAt: l.createdAt, processedAt: pending ? null : isoAt(Date.parse(l.createdAt) + 4_000), candidateId: l.candidateId, intentId: l.intentId, gatewayRefundId: pending ? null : l.gatewayRef, attempts: pending ? 3 : 1, lastError: pending ? 'gateway timed out; will retry with the same refund reference' : null,
    };
  };
  const refundSeqs = SPECIAL_SEQ.filter((q) => ['DR', 'OR'].includes(SPECIAL.get(q)![0]));
  refundSeqs.forEach((q, i) => rows.push(entry(q, i >= refundSeqs.length - F.pendingRefunds)));
  for (const e of EXTRA) if (e.kind === 'REFUND') rows.push({ refundRef: e.ref.replace(/^refund:/, ''), reason: e.reason, purpose: e.purpose, refId: null, objectionId: null, amountPaise: -e.amountPaise, status: 'PROCESSED', requestedAt: e.createdAt, processedAt: e.createdAt, candidateId: e.candidateId, intentId: e.intentId, gatewayRefundId: e.gatewayRef, attempts: 1, lastError: null });
  return { refunds: rows.filter((r) => !status || r.status === status).slice(0, 1000) };
});

reg('GET', '/api/v1/exams/:examId/payments/disputes', FINANCE, (c) => {
  if (empty(c)) return { disputes: [] };
  return {
    disputes: DISPUTES.map((d) => ({
      intent: { id: d.intentId, purpose: 'EXAM_FEE', refId: null, status: 'DISPUTED', amountPaise: d.amountPaise, attempt: 1, orderId: d.orderId, checkoutUrl: null, capturedAmountPaise: d.gateway.capturedAmountPaise || null, failReason: null, createdAt: isoAt(Date.parse(d.since) - 12 * MIN), capturedAt: null, message: 'payment is under review by finance – do not pay again' },
      candidateId: d.candidateId, detail: d.detail, successCallbacks: d.successCallbacks, since: d.since,
    })),
  };
});

reg('POST', '/api/v1/exams/:examId/payments/disputes/:intentId/resolve', FINANCE, (c) => {
  const b = c.body as { decision?: string; note?: string };
  const d = DISPUTES.find((x) => x.intentId === c.params.intentId);
  if (!d) throw conflict('NOT_DISPUTED', 'the payment is not DISPUTED (another officer may have resolved it a moment ago)', { status: 'CAPTURED' });
  if (b.decision !== 'CAPTURE' && b.decision !== 'FAIL') throw bad('decision must be CAPTURE or FAIL');
  if (!String(b.note ?? '').trim()) throw bad('a note is required', [{ path: 'note', message: 'say why' }]);
  const intent = (status: string) => ({ id: d.intentId, purpose: 'EXAM_FEE', refId: null, status, amountPaise: d.amountPaise, attempt: 1, orderId: d.orderId, checkoutUrl: null, capturedAmountPaise: status === 'CAPTURED' ? d.amountPaise : null, failReason: status === 'FAILED' ? b.note : null, createdAt: d.since, capturedAt: status === 'CAPTURED' ? isoAt(Date.now()) : null });
  const exact = d.gateway.status === 'CAPTURED' && d.gateway.capturedAmountPaise === d.amountPaise;
  const append = (rows: Array<Omit<LRow, 'seq' | 'id' | 'createdAt'>>) => rows.forEach((x) => EXTRA.push({ ...x, seq: FIN_N + EXTRA.length + 1, id: newId('led'), createdAt: isoAt(Date.now()) }));
  if (b.decision === 'CAPTURE') {
    if (!exact) throw conflict('NOT_CONFIRMED', 'the gateway status query does not confirm this capture, so it cannot be captured', { gatewayStatus: d.gateway.status, capturedAmountPaise: d.gateway.capturedAmountPaise, expectedAmountPaise: d.amountPaise });
    append([{ candidateId: d.candidateId, intentId: d.intentId, kind: 'CHARGE', amountPaise: d.amountPaise, ref: `charge:${d.intentId}`, purpose: 'EXAM_FEE', refId: null, reason: null, gatewayRef: d.orderId, meta: { source: `finance:${c.session?.sub}`, late: true } }]);
    F.extraCharged += d.amountPaise;
    F.extraCount += 1;
    DISPUTES.splice(DISPUTES.indexOf(d), 1);
    return { result: 'CAPTURED', intent: intent('CAPTURED') };
  }
  DISPUTES.splice(DISPUTES.indexOf(d), 1);
  if (d.gateway.status === 'CAPTURED' && d.gateway.capturedAmountPaise > 0) {
    const money = d.gateway.capturedAmountPaise;
    append([
      { candidateId: d.candidateId, intentId: d.intentId, kind: 'CHARGE', amountPaise: money, ref: `charge:${d.intentId}`, purpose: 'EXAM_FEE', refId: null, reason: null, gatewayRef: d.orderId, meta: { duplicate: true, reason: 'finance declared the payment invalid; the gateway holds the money' } },
      { candidateId: d.candidateId, intentId: d.intentId, kind: 'REFUND', amountPaise: -money, ref: `refund:dup:${d.intentId}`, purpose: 'EXAM_FEE', refId: null, reason: 'DUPLICATE_CHARGE', gatewayRef: `rfnd_${hex(rng(d.intentId), 12)}`, meta: { source: 'finance-resolution' } },
    ]);
    F.extraCharged += money;
    F.extraRefunded += money;
    F.extraRefundCount += 1;
    return { result: 'DUPLICATE_REFUND_REQUESTED', intent: intent('DUPLICATE') };
  }
  return { result: 'FAILED', intent: intent('FAILED') };
});

reg('POST', '/api/v1/exams/:examId/payments/reconcile', FINANCE, (c) => {
  if (empty(c)) return accepted({ examId: EXAM, verify: 0, callbacks: 0, refunds: 0 });
  const verify = Math.min(F.pending + F.created, 400);
  const callbacks = Math.min(41, F.pending);
  const refunds = F.pendingRefunds;
  const captured = Math.round(verify * 0.93);
  for (let i = 0; i < Math.min(captured, 40); i++) {
    const idx = 600_000 + F.extraCount + i;
    const w = whoOf(idx);
    EXTRA.push({ candidateId: w.candidateId, intentId: newId('int'), kind: 'CHARGE', amountPaise: FEE, ref: `charge:${newId('r')}`, purpose: 'EXAM_FEE', refId: null, reason: null, gatewayRef: `order_${hex(rng(`rc:${idx}`), 14)}`, meta: { source: 'status-query', late: true }, seq: FIN_N + EXTRA.length + 1, id: newId('led'), createdAt: isoAt(Date.now()) });
  }
  F.extraCharged += Math.min(captured, 40) * FEE;
  F.extraCount += Math.min(captured, 40);
  F.pending = Math.max(0, F.pending - verify + (verify - captured) * 0);
  F.created = Math.max(0, F.created - Math.min(F.created, verify));
  F.pendingRefunds = 0;
  return accepted({ examId: EXAM, verify, callbacks, refunds });
});

reg('GET', '/api/v1/exams/:examId/payments/policy', ['candidate', 'finance', 'helpdesk'], () => ({ examId: EXAM, ...POLICY }));
reg('POST', '/api/v1/exams/:examId/payments/policy', FINANCE, (c) => {
  const b = c.body as { amountPaise?: number; objectionFeePaise?: number; waiverCategories?: string[] };
  const next = { amountPaise: b.amountPaise ?? POLICY.amountPaise, objectionFeePaise: b.objectionFeePaise ?? POLICY.objectionFeePaise, waiverCategories: b.waiverCategories ?? POLICY.waiverCategories };
  if (next.amountPaise < 0 || next.objectionFeePaise < 0) throw bad('amounts cannot be negative');
  Object.assign(POLICY, next, { version: POLICY.version + 1, source: `finance:${c.session?.sub}`, createdAt: isoAt(Date.now()) });
  return created({ examId: EXAM, version: POLICY.version, ...next });
});

reg('GET', '/api/v1/exams/:examId/payments/intents/:intentId', FINANCE, (c) => {
  const id = c.params.intentId!;
  const disp = DISPUTES.find((d) => d.intentId === id);
  const base = (over: Record<string, unknown>) => ({ id, purpose: 'EXAM_FEE', refId: null, status: 'CAPTURED', amountPaise: FEE, attempt: 1, orderId: null, checkoutUrl: null, capturedAmountPaise: FEE, failReason: null, createdAt: isoAt(T0 - 10 * DAY), capturedAt: isoAt(T0 - 10 * DAY + 60_000), ...over });
  if (disp) {
    return {
      intent: base({ status: 'DISPUTED', orderId: disp.orderId, capturedAmountPaise: disp.gateway.capturedAmountPaise || null, capturedAt: null, createdAt: isoAt(Date.parse(disp.since) - 12 * MIN), message: 'payment is under review by finance – do not pay again' }),
      ledger: [], refunds: [],
      callbacks: Array.from({ length: Math.max(1, disp.successCallbacks) }, (_, i) => ({ eventId: `evt_${hex(rng(`${id}:${i}`), 12)}`, type: disp.successCallbacks ? 'payment.captured' : 'payment.failed', orderId: disp.orderId, receivedAt: isoAt(Date.parse(disp.since) - 9 * MIN + i * 3_600_000 * 0 + i * 60_000), deliveries: i === 0 ? 1 + (disp.successCallbacks > 1 ? 1 : 0) : 1, resolvedAt: null })),
      gatewayStatus: disp.gateway.status, verifyAttempts: 4, disputeDetail: disp.detail,
    };
  }
  const known = intents.get(id);
  const extraRow = EXTRA.find((e) => e.intentId === id);
  const seq = known?.seq ?? extraRow?.seq;
  if (!seq) throw notFound('no such payment');
  const rows = [ledgerAt(seq)];
  if (SPECIAL.get(seq)?.[0] === 'DC') rows.push(ledgerAt(seq + 1));
  if (SPECIAL.get(seq)?.[0] === 'DR') rows.unshift(ledgerAt(seq - 1));
  if (extraRow) for (const e of EXTRA) if (e.intentId === id && !rows.some((x) => x.seq === e.seq)) rows.push(e);
  const charge = rows.find((x) => x.kind === 'CHARGE');
  const refund = rows.find((x) => x.kind === 'REFUND');
  const waiver = rows.find((x) => x.kind === 'WAIVER');
  const dup = !!charge?.meta.duplicate;
  const t0 = Date.parse(rows[0]!.createdAt);
  const status = waiver ? 'WAIVED' : dup ? 'DUPLICATE' : 'CAPTURED';
  const lag = 60_000 + ((seq * 31) % 90_000);
  const dupCb = seq % 11 === 0;
  return {
    intent: base({ status, purpose: rows[0]!.purpose, refId: rows[0]!.refId, amountPaise: Math.abs(rows[0]!.amountPaise) || FEE, orderId: waiver ? null : (charge?.gatewayRef ?? null), capturedAmountPaise: waiver ? null : (charge?.amountPaise ?? null), createdAt: isoAt((charge ? Date.parse(charge.createdAt) : t0) - lag), capturedAt: waiver ? null : (charge?.createdAt ?? null) }),
    ledger: rows.map((l) => ({ id: l.id, seq: l.seq, intentId: l.intentId, kind: l.kind, amountPaise: l.amountPaise, ref: l.ref, purpose: l.purpose, refId: l.refId, reason: l.reason, createdAt: l.createdAt, gatewayRef: l.gatewayRef, meta: l.meta })),
    refunds: refund ? [{ refundRef: refund.ref.replace(/^refund:/, ''), reason: refund.reason, purpose: refund.purpose, refId: refund.refId, objectionId: null, amountPaise: -refund.amountPaise, status: 'PROCESSED', requestedAt: refund.createdAt, processedAt: isoAt(Date.parse(refund.createdAt) + 4_000), candidateId: refund.candidateId, intentId: refund.intentId, gatewayRefundId: refund.gatewayRef, attempts: 1, lastError: null }] : [],
    callbacks: waiver ? [] : [{ eventId: `evt_${hex(rng(`cb:${id}`), 12)}`, type: 'payment.captured', orderId: charge?.gatewayRef, receivedAt: isoAt((charge ? Date.parse(charge.createdAt) : t0) - (dup ? 40_000 : 4_000)), deliveries: dupCb ? 2 : 1, resolvedAt: charge?.createdAt ?? null }],
    gatewayStatus: waiver ? null : 'CAPTURED', verifyAttempts: waiver ? 0 : 1 + (seq % 3), disputeDetail: null,
  };
});

/* ================================================================== notification campaigns */

const SMS_PRICE = 18;
const WA_PRICE = 55;
interface Plan {
  targets: number; windowSeconds: number; smsRatePerSec: number; waRatePerSec: number; safety: number; smsCapacity: number; waCapacity: number; smsShare: number; waShare: number; smsPlanned: number; waPlanned: number;
  smsHeadroom: number; waHeadroom: number; smsSeconds: number; waSeconds: number; finishSeconds: number; feasible: boolean; minimumWindowSeconds: number; allSmsSeconds: number; overflow: number;
  cost: { smsPaise: number; waPaise: number; totalPaise: number; allSmsPaise: number; allWaPaise: number; savingVsAllWaPaise: number }; notes: string[];
}
/** the same arithmetic as the notifications service's capacity planner (services/notifications/capacity.ts) */
function planCapacity(i: { targets: number; windowSeconds: number; smsRatePerSec: number; waRatePerSec: number }): Plan {
  const safety = 0.9;
  const targets = i.targets;
  const smsCapacity = Math.floor(i.smsRatePerSec * i.windowSeconds);
  const waCapacity = Math.floor(i.waRatePerSec * i.windowSeconds);
  const smsShare = Math.floor(i.smsRatePerSec * i.windowSeconds * safety);
  const waShare = Math.floor(i.waRatePerSec * i.windowSeconds * safety);
  const smsPlanned = Math.min(targets, smsShare);
  const waPlanned = targets - smsPlanned;
  const feasible = waPlanned <= waShare;
  const smsSeconds = Math.ceil(smsPlanned / i.smsRatePerSec);
  const waSeconds = Math.ceil(waPlanned / i.waRatePerSec);
  const allSmsSeconds = Math.ceil(targets / i.smsRatePerSec);
  const smsPaise = smsPlanned * SMS_PRICE;
  const waPaise = waPlanned * WA_PRICE;
  const allWaPaise = targets * WA_PRICE;
  return {
    targets, windowSeconds: i.windowSeconds, smsRatePerSec: i.smsRatePerSec, waRatePerSec: i.waRatePerSec, safety, smsCapacity, waCapacity, smsShare, waShare, smsPlanned, waPlanned, smsHeadroom: Math.max(0, smsCapacity - smsPlanned), waHeadroom: Math.max(0, waCapacity - waPlanned),
    smsSeconds, waSeconds, finishSeconds: Math.max(smsSeconds, waSeconds), feasible, minimumWindowSeconds: Math.ceil(targets / ((i.smsRatePerSec + i.waRatePerSec) * safety)), allSmsSeconds, overflow: Math.max(0, waPlanned - waShare),
    cost: { smsPaise, waPaise, totalPaise: smsPaise + waPaise, allSmsPaise: targets * SMS_PRICE, allWaPaise, savingVsAllWaPaise: allWaPaise - (smsPaise + waPaise) },
    notes: [`SMS alone could carry ${smsCapacity} of ${targets} targets in ${i.windowSeconds}s (${targets ? Math.round((100 * smsCapacity) / targets) : 100}%); all-SMS would take ${allSmsSeconds}s`, `split by capacity: ${smsPlanned} on SMS (cap ${i.smsRatePerSec}/s x ${i.windowSeconds}s x ${safety}), ${waPlanned} on WhatsApp`],
  };
}

interface Camp {
  id: string;
  revision: number;
  kind: 'RESULT' | 'RESULT_REVISED';
  targets: number;
  windowSeconds: number;
  smsRate: number;
  waRate: number;
  smsTimeout: number;
  waTimeout: number;
  publishedAt: number | null;
  /** simulated seconds per real second (1 = real time) */
  speed: number;
  created?: boolean;
}
const CAMPS: Camp[] = [];
function seedCampaigns(): void {
  const g = gate();
  const t1 = FIN_ACTIVE;
  const pub1 = g.state === 'NOT_ANNOUNCED' ? null : g.state === 'ANNOUNCED' ? Date.parse(g.publishAt!) : Date.parse(g.publishedAt ?? g.publishAt!);
  if (scn.results === 'not') return;
  const rev1: Camp = { id: uuidFrom('camp:1'), revision: 1, kind: 'RESULT', targets: t1, windowSeconds: 1800, smsRate: 100, waRate: 500, smsTimeout: 120, waTimeout: 600, publishedAt: scn.results === 'announced' ? pub1 : T0 - 26 * HOUR, speed: 1 };
  CAMPS.push(rev1);
  if (scn.results === 'corrected') CAMPS.push({ id: uuidFrom('camp:2'), revision: 2, kind: 'RESULT_REVISED', targets: 12_406, windowSeconds: 1800, smsRate: 100, waRate: 500, smsTimeout: 120, waTimeout: 600, publishedAt: T0 - 2 * HOUR, speed: 1 });
}
seedCampaigns();

/** where a campaign is at `now`, as plain counters (the same ones the real service derives from its delivery rows) */
function simulate(c: Camp, nowMs = Date.now()) {
  const plan = planCapacity({ targets: c.targets, windowSeconds: c.windowSeconds, smsRatePerSec: c.smsRate, waRatePerSec: c.waRate });
  if (c.publishedAt === null || nowMs < c.publishedAt) {
    const frac = c.publishedAt === null ? 1 : clamp((nowMs - T0) / Math.max(1, c.publishedAt - T0), 0, 1);
    return { phase: 'COLLECTING' as const, plan: null as Plan | null, seen: Math.round(c.targets * frac), planned: 0, sentSms: 0, smsDelivered: 0, smsNoReceipt: 0, waSent: 0, waDelivered: 0, waFailed: 0, inapp: 0, fallbacks: 0, reached: 0, t: 0, complete: false, completedAt: null as number | null, firstSend: null as number | null, lastSend: null as number | null };
  }
  const t = ((nowMs - c.publishedAt) / 1000) * c.speed;
  const planSec = 15;
  const drop = 0.02;
  const sentSmsAt = (x: number): number => clamp(Math.floor(c.smsRate * 0.99 * (x - planSec)), 0, plan.smsPlanned);
  const sentWaPrimary = clamp(Math.floor(c.waRate * 0.95 * (t - planSec)), 0, plan.waPlanned);
  const sentSms = sentSmsAt(t);
  const smsDelivered = Math.floor((1 - drop) * sentSmsAt(t - 3));
  const smsNoReceipt = Math.floor(drop * sentSmsAt(t - c.smsTimeout));
  const fallbacks = smsNoReceipt;
  const waSent = sentWaPrimary + fallbacks;
  const waArrived = Math.floor(clamp(c.waRate * 0.95 * (t - planSec - 10), 0, plan.waPlanned)) + Math.max(0, fallbacks - Math.floor(fallbacks * 0.2));
  const waDelivered = Math.floor(Math.min(waSent, waArrived) * 0.999);
  const waFailed = Math.floor(Math.min(waSent, waArrived) * 0.001);
  const inapp = waFailed;
  const reached = smsDelivered + waDelivered + inapp;
  const tDone = planSec + plan.smsPlanned / (c.smsRate * 0.99) + c.smsTimeout + 14;
  const complete = t >= tDone;
  const done = complete ? { smsDelivered: Math.round((1 - drop) * plan.smsPlanned), smsNoReceipt: Math.round(drop * plan.smsPlanned) } : { smsDelivered, smsNoReceipt };
  const fb = complete ? done.smsNoReceipt : fallbacks;
  const wDel = complete ? plan.waPlanned + fb - Math.round((plan.waPlanned + fb) * 0.001) : waDelivered;
  const wFail = complete ? Math.round((plan.waPlanned + fb) * 0.001) : waFailed;
  const ina = wFail;
  return {
    phase: (complete ? 'COMPLETE' : t < planSec ? 'PLANNING' : 'SENDING') as 'COMPLETE' | 'PLANNING' | 'SENDING', plan: plan as Plan | null, seen: c.targets, planned: t < planSec ? Math.round((t / planSec) * c.targets) : c.targets,
    sentSms: complete ? plan.smsPlanned : sentSms, smsDelivered: done.smsDelivered, smsNoReceipt: done.smsNoReceipt, waSent: complete ? plan.waPlanned + fb : waSent, waDelivered: wDel, waFailed: wFail, inapp: ina, fallbacks: fb,
    reached: complete ? c.targets : reached, t, complete, completedAt: complete ? c.publishedAt + (tDone / c.speed) * 1000 : null, firstSend: c.publishedAt + (planSec / c.speed) * 1000, lastSend: complete ? c.publishedAt + ((tDone - c.smsTimeout - 12) / c.speed) * 1000 : nowMs,
  };
}

function campaignDetail(c: Camp) {
  const s = simulate(c);
  const plan = s.plan;
  const smsStates: Record<string, number> = {};
  if (s.smsDelivered) smsStates.DELIVERED = s.smsDelivered;
  if (s.smsNoReceipt) smsStates.NO_RECEIPT = s.smsNoReceipt;
  const smsWaiting = s.sentSms - s.smsDelivered - s.smsNoReceipt;
  if (smsWaiting > 0) smsStates.SENT = smsWaiting;
  const waStates: Record<string, number> = {};
  if (s.waDelivered) waStates.DELIVERED = s.waDelivered;
  if (s.waFailed) waStates.FAILED = s.waFailed;
  const waWaiting = s.waSent - s.waDelivered - s.waFailed;
  if (waWaiting > 0) waStates.SENT = waWaiting;
  const reachedBy: Record<string, number> = {};
  if (s.smsDelivered) reachedBy.SMS = s.smsDelivered;
  if (s.waDelivered) reachedBy.WHATSAPP = s.waDelivered;
  if (s.inapp) reachedBy.INAPP = s.inapp;
  const inapp = s.inapp ? { INAPP: { byState: { DELIVERED: s.inapp }, accepted: 0, rejections: 0 } } : {};
  const costSms = s.sentSms * SMS_PRICE;
  const costWa = s.waSent * WA_PRICE;
  const elapsed = c.publishedAt !== null ? Math.max(0, (s.completedAt ?? Date.now()) - c.publishedAt) * c.speed : null;
  return {
    id: c.id, examId: EXAM, revision: c.revision, kind: c.kind, state: s.phase === 'COLLECTING' ? 'COLLECTING' : s.complete ? 'COMPLETE' : 'ACTIVE', phase: s.phase,
    params: { windowSeconds: c.windowSeconds, smsRatePerSec: c.smsRate, waRatePerSec: c.waRate, smsReceiptTimeoutSec: c.smsTimeout, waReceiptTimeoutSec: c.waTimeout },
    rows: { expected: s.phase === 'COLLECTING' ? null : c.targets, seen: s.seen },
    targets: { total: s.phase === 'COLLECTING' ? s.seen : c.targets, planned: s.planned, unplanned: (s.phase === 'COLLECTING' ? s.seen : c.targets) - s.planned },
    plan: s.phase === 'COLLECTING' ? null : plan,
    plannedByChannel: { SMS: s.phase === 'COLLECTING' ? 0 : (plan?.smsPlanned ?? 0), WHATSAPP: s.phase === 'COLLECTING' ? 0 : (plan?.waPlanned ?? 0) },
    actual: { ...(s.sentSms ? { SMS: { byState: smsStates, accepted: s.sentSms, rejections: s.sentSms ? 17 : 0 } } : {}), ...(s.waSent ? { WHATSAPP: { byState: waStates, accepted: s.waSent, rejections: 0 } } : {}), ...inapp },
    delivered: s.smsDelivered + s.waDelivered, reached: s.reached, reachedByChannel: reachedBy, pending: Math.max(0, s.planned - s.reached), fallbacks: s.fallbacks, vendorRejections: { SMS: s.sentSms ? 17 : 0, WHATSAPP: 0 },
    cost: { pricePaise: { SMS: SMS_PRICE, WHATSAPP: WA_PRICE }, estimatedPaise: plan?.cost.totalPaise ?? null, actualPaise: costSms + costWa, actualByChannelPaise: { SMS: costSms, WHATSAPP: costWa }, note: 'actual = messages the vendor accepted (202) x price; ambiguous (UNKNOWN) sends are not counted' },
    durations: {
      publishedAt: c.publishedAt !== null && Date.now() >= c.publishedAt ? isoAt(c.publishedAt) : null, plannedAt: c.publishedAt !== null && s.phase !== 'COLLECTING' ? isoAt(c.publishedAt + 400) : null, planningDoneAt: s.phase === 'SENDING' || s.complete ? isoAt((c.publishedAt ?? 0) + (15 / c.speed) * 1000) : null,
      firstSendAt: s.phase === 'SENDING' || s.complete ? isoAt(s.firstSend!) : null, lastSendAt: s.phase === 'SENDING' || s.complete ? isoAt(s.lastSend!) : null, completedAt: s.completedAt ? isoAt(s.completedAt) : null, elapsedMs: elapsed !== null && s.phase !== 'COLLECTING' ? Math.round(elapsed) : null, windowMs: c.windowSeconds * 1000,
      withinWindow: s.complete && elapsed !== null ? elapsed <= c.windowSeconds * 1000 : null,
    },
  };
}

reg('GET', '/api/v1/exams/:examId/notifications/campaigns', CAMP_VIEW, (c) => {
  if (empty(c)) return { examId: EXAM, campaigns: [] };
  return {
    examId: EXAM,
    campaigns: [...CAMPS]
      .sort((a, b) => b.revision - a.revision)
      .map((x) => {
        const d = campaignDetail(x);
        return { id: x.id, revision: x.revision, kind: x.kind, state: d.state, windowSeconds: x.windowSeconds, publishedAt: d.durations.publishedAt, plannedAt: d.durations.plannedAt, planningDoneAt: d.durations.planningDoneAt, completedAt: d.durations.completedAt, rows: d.rows, plan: d.plan ? { targets: d.plan.targets, smsPlanned: d.plan.smsPlanned, waPlanned: d.plan.waPlanned, feasible: d.plan.feasible, finishSeconds: d.plan.finishSeconds } : null };
      }),
  };
});
reg('GET', '/api/v1/exams/:examId/notifications/campaigns/:id', CAMP_VIEW, (c) => {
  const camp = CAMPS.find((x) => x.id === c.params.id);
  if (!camp) throw notFound('campaign not found');
  return campaignDetail(camp);
});
reg('GET', '/api/v1/exams/:examId/notifications/campaigns/:id/unreached', CAMP_VIEW, (c) => {
  const camp = CAMPS.find((x) => x.id === c.params.id);
  if (!camp) throw notFound('campaign not found');
  const d = campaignDetail(camp);
  const limit = Math.min(1000, Number(c.query.get('limit') ?? 100));
  const from = c.query.get('cursor') ? Number(c.query.get('cursor')) : 0;
  const total = d.pending;
  const rows = Array.from({ length: Math.max(0, Math.min(limit, total - from)) }, (_, k) => {
    const i = from + k;
    const w = whoOf(1 + ((i * 7919) % 900_000));
    const planned = i % 5 === 0 ? 'WHATSAPP' : 'SMS';
    const state = i % 3 === 0 ? 'SENT' : i % 3 === 1 ? 'NO_RECEIPT' : 'RESERVED';
    const channels = d.phase === 'SENDING' ? (i % 7 === 0 ? [] : [{ channel: planned, state, attempts: 1 }]) : [{ channel: planned, state, attempts: 1 }];
    return { notificationId: uuidFrom(`n:${camp.id}:${i}`), candidateId: w.candidateId, plannedChannel: planned, createdAt: isoAt((camp.publishedAt ?? T0) + 1_500), channels };
  });
  const next = from + limit < total ? String(from + limit) : null;
  return { campaignId: camp.id, unreached: rows, nextCursor: next };
});

reg('POST', '/api/v1/exams/:examId/notifications/campaigns', ['results_officer'], (c) => {
  const b = c.body as { revision?: number; kind?: 'RESULT' | 'RESULT_REVISED'; windowSeconds?: number; smsReceiptTimeoutSec?: number; waReceiptTimeoutSec?: number; smsRatePerSec?: number; waRatePerSec?: number };
  if (!b.revision || b.revision < 1) throw bad('revision is required', [{ path: 'revision', message: 'a result revision number, 1 or more' }]);
  let camp = CAMPS.find((x) => x.revision === b.revision);
  const make = !camp;
  if (!camp) {
    camp = { id: newId('camp'), revision: b.revision, kind: b.kind ?? (b.revision === 1 ? 'RESULT' : 'RESULT_REVISED'), targets: 0, windowSeconds: 1800, smsRate: 100, waRate: 500, smsTimeout: 120, waTimeout: 600, publishedAt: null, speed: 1 };
    CAMPS.push(camp);
  }
  if (camp.publishedAt === null) {
    camp.windowSeconds = b.windowSeconds ?? camp.windowSeconds;
    camp.smsRate = b.smsRatePerSec ?? camp.smsRate;
    camp.waRate = b.waRatePerSec ?? camp.waRate;
    camp.kind = b.kind ?? camp.kind;
  }
  camp.smsTimeout = b.smsReceiptTimeoutSec ?? camp.smsTimeout;
  camp.waTimeout = b.waReceiptTimeoutSec ?? camp.waTimeout;
  const body = { created: make, replanned: false, campaign: campaignDetail(camp) };
  return make ? created(body) : body;
});

reg('POST', '/api/v1/exams/:examId/notifications/campaigns/:id/reconcile', ['results_officer'], (c) => {
  const camp = CAMPS.find((x) => x.id === c.params.id);
  if (!camp) throw notFound('campaign not found');
  const s = simulate(camp);
  return { report: { examId: EXAM, at: isoAt(Date.now()), timedOut: s.smsNoReceipt, escalatedWhatsapp: s.smsNoReceipt, escalatedInapp: s.inapp, swept: 0, completed: s.complete ? [camp.id] : [] }, requeued: 0, campaign: { id: camp.id, state: s.complete ? 'COMPLETE' : 'ACTIVE', completedAt: s.completedAt ? isoAt(s.completedAt) : null } };
});

interface MAlert { id: string; kind: string; severity: 'info' | 'warning' | 'critical'; service: string; subject: string; message: string; ref: Record<string, unknown>; createdAt: string; ackedBy: string | null; ackedAt: string | null; smsNotificationId: string | null }
const ALERTS: MAlert[] = [
  { id: uuidFrom('alert:1'), kind: 'payment.disputed', severity: 'warning', service: 'payments', subject: 'Payment needs a decision', message: 'The payment provider’s confirmation and our own check disagree for 3 payments; finance reviews them.', ref: { disputes: 3 }, createdAt: isoAt(T0 - 3 * HOUR), ackedBy: null, ackedAt: null, smsNotificationId: null },
  { id: uuidFrom('alert:2'), kind: 'CARD_RENDER_FAILED', severity: 'warning', service: 'admitcards', subject: '3 admit cards could not be generated', message: 'Three admit cards failed five times and are set aside; a repair run puts them back in line.', ref: { parked: 3 }, createdAt: isoAt(T0 - 50 * MIN), ackedBy: null, ackedAt: null, smsNotificationId: null },
  { id: uuidFrom('alert:3'), kind: 'CAPACITY_SHORTFALL', severity: 'critical', service: 'allocation', subject: 'Applicants without a seat', message: '14 applicants need a ground-floor seat and none is free in their preferred districts.', ref: { unallocated: 14 }, createdAt: isoAt(T0 - 26 * HOUR), ackedBy: ACCOUNTS.find((a) => a.role === 'controller')!.sub, ackedAt: isoAt(T0 - 25 * HOUR), smsNotificationId: uuidFrom('sms:alert3') },
  { id: uuidFrom('alert:4'), kind: 'NOTIFY_WITHDRAWAL_AFTER_PUBLISH', severity: 'warning', service: 'notifications', subject: 'revision 1', message: 'result.revision_withdrawn arrived for a revision that was already published; notifications continue', ref: { reason: 'staging error' }, createdAt: isoAt(T0 - 25 * HOUR), ackedBy: ACCOUNTS.find((a) => a.role === 'results_officer')!.sub, ackedAt: isoAt(T0 - 24 * HOUR), smsNotificationId: null },
];
reg('GET', '/api/v1/exams/:examId/notifications/alerts', STAFF, (c) => {
  if (empty(c)) return { examId: EXAM, alerts: [] };
  const state = c.query.get('state') ?? 'all';
  return { examId: EXAM, alerts: ALERTS.filter((a) => state === 'all' || (state === 'open' ? !a.ackedBy : !!a.ackedBy)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
});
reg('POST', '/api/v1/exams/:examId/notifications/alerts/:id/ack', ACK_ROLES, (c) => {
  const a = ALERTS.find((x) => x.id === c.params.id);
  if (!a) throw notFound('alert not found');
  if (a.ackedBy) return { id: a.id, acked: true, ackedBy: a.ackedBy, ackedAt: a.ackedAt, alreadyAcked: true };
  a.ackedBy = c.session!.sub;
  a.ackedAt = isoAt(Date.now());
  return { id: a.id, acked: true, ackedBy: a.ackedBy, ackedAt: a.ackedAt, alreadyAcked: false };
});
reg('GET', '/api/v1/exams/:examId/notifications/summary', CAMP_VIEW, (c) => {
  const open = ALERTS.filter((a) => !a.ackedBy);
  const reissued = DOWNSTREAM.notifiedSoFar();
  const camps = empty(c) ? [] : CAMPS.map((x) => campaignDetail(x));
  return {
    examId: EXAM,
    notifications: { total: sum(camps.map((x) => x.targets.planned)) + reissued, byKind: { ...(camps.length ? { RESULT: { REACHED: sum(camps.map((x) => x.reached)), PENDING: sum(camps.map((x) => x.pending)) } } : {}), CARD_REISSUED: { REACHED: reissued } }, byState: {} },
    deliveries: { byChannel: {} },
    campaigns: camps.map((x) => ({ id: x.id, revision: x.revision, kind: x.kind, state: x.state, targets: x.plan?.targets ?? null, plannedSms: x.plan?.smsPlanned ?? null, plannedWhatsapp: x.plan?.waPlanned ?? null, rows: x.rows, publishedAt: x.durations.publishedAt, completedAt: x.durations.completedAt })),
    alerts: { open: open.length, openCritical: open.filter((a) => a.severity === 'critical').length },
  };
});

void ANY;
void pickFrom;
void traceOf;
