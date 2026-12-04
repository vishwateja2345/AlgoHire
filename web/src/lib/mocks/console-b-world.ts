/* The mock world behind the Scanning, Answer keys and Results desks (lib/mocks/console-b*.ts).
   One coherent system that evolves by what staff do and by time: resolving a review item moves the scanning counters, which
   moves the "complete" flag, which moves the results gate; publishing a key starts a re-score run whose chunks finish over
   a few seconds; staging a revision walks STAGING -> STAGED -> PUBLISHED on the (mock) exam clock. Reloading the page resets it.
   Timestamps are exam-clock instants (mockNow); the pace of simulated work uses the wall clock. */
import { DEPARTMENT_NAMES } from '../reference';
import { DAY, HOUR, MIN, between, hex, iso, mockNow, pickFrom, rng, scn, setScenario, uuidFrom } from './core';
import { W } from './state';
import { DEFAULT_EXAM, ME, T0, person, rollNo as mkRoll } from './world';
import type { Degrade } from './console-b-sheets';

export const FEE_PAISE = 10_000;
export const SHIFTS = [1, 2, 3];
export const QN = 150;
export const DROPPED = '!';
const wall = (): number => Date.now();

/* ================================================================== scanning */
export type Kind = 'UNREADABLE' | 'CORRUPT' | 'ABSENT_CONFLICT' | 'CONFLICTING_UPLOAD' | 'NOT_ALLOCATED';
export interface MItem {
  seq: number;
  id: string;
  kind: Kind;
  state: 'OPEN' | 'CLAIMED' | 'RESOLVED';
  rollNo: string;
  sheetId: string;
  claimedBy: string | null;
  claimedByName?: string;
  claimExpiresAtMs: number | null;
  detail: Record<string, unknown>;
  resolution: Record<string, unknown> | null;
  createdAtMs: number;
  resolvedAtMs: number | null;
  resolvedBy: string | null;
  shift: number;
  hubId: string;
  batchId: string;
  truth: string;
  degrade: Degrade;
  secondRoll?: string;
  secondTruth?: string;
  secondSha?: string;
}
export interface MBatch {
  hubId: string;
  batchId: string;
  expected: number;
  stored: number;
  duplicates: number;
  conflicts: number;
  state: 'OPEN' | 'COMPLETE';
  createdAtMs: number;
  completedAtMs: number | null;
  /** an upload that is still arriving */
  live?: { startWall: number; base: number; perStep: number };
}
export interface MHub {
  hubId: string;
  batches: MBatch[];
}

/* ================================================================== keys */
export interface KeyDelta {
  shift: number;
  q: number;
  before: string;
  after: string;
}
export interface MKey {
  version: number;
  status: 'PROVISIONAL' | 'REVISED';
  basedOn: number | null;
  reason: string;
  createdBy: string;
  publishedAtMs: number;
  finalisedAtMs: number | null;
  objectionDeadlineMs: number | null;
  forced: boolean;
  shifts: Record<number, string[]>;
  changes: KeyDelta[];
}
export interface MObj {
  seq: number;
  objectionId: string;
  batchId: string;
  candidateId: string;
  rollNo: string;
  shift: number;
  q: number;
  claimed: string;
  reason: string;
  status: 'AWAITING_PAYMENT' | 'FILED' | 'UPHELD' | 'REJECTED';
  filedAgainstVersion: number;
  decidedInVersion: number | null;
  decidedAtMs: number | null;
  note: string | null;
  createdAtMs: number;
}

/* ================================================================== scoring */
export interface MRescore {
  runId: string;
  keyVersion: number;
  reason: string;
  total: number;
  chunksTotal: number;
  createdAtMs: number;
  startWall: number;
  /** finished before this session started */
  doneAtStart: boolean;
}
export interface MSpec {
  version: number;
  spec: { method: string; sd: 'population' | 'sample'; rounding: number; overrides: Record<string, { mean?: number; sd?: number }> };
  reason: string;
  createdBy: string;
  createdAtMs: number;
}
export interface MNorm {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  trigger: 'RESCORE' | 'MANUAL';
  createdBy: string;
  createdAtMs: number;
  startWall: number;
  eligible: number;
  inputDigest: string;
  doneAtStart: boolean;
}

/* ================================================================== results */
export interface MRev {
  revision: number;
  kind: 'INITIAL' | 'CORRECTION';
  status: 'STAGING' | 'STAGED' | 'PUBLISHED' | 'WITHDRAWN' | 'SUPERSEDED';
  publishAtMs: number;
  publishedAtMs: number | null;
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  count: number;
  digest: string;
  reason: string | null;
  previousRevision: number | null;
  changedCount: number;
  tieGroups: number;
  tieCandidates: number;
  lookupReady: boolean;
  createdBy: string;
  createdAtMs: number;
  stagedAtMs: number | null;
  withdrawnAtMs: number | null;
  withdrawReason: string | null;
  startWall: number;
  /** already past staging when the session started */
  settled: boolean;
}

export interface MCentre {
  centreId: string;
  entries: number;
  absent: number;
  batches: number;
  firstRecordedAtMs: number;
  lastRecordedAtMs: number;
  lastReceivedAtMs: number;
  outOfOrder: boolean;
}

export interface World {
  examId: string;
  populated: boolean;
  // scanning
  items: MItem[];
  hubs: MHub[];
  counters: { read: number; unreadable: number; corrupt: number; received: number; voided: number; stored: number; present: number; absent: number; awaitingRescan: Array<{ at: number; roll: string }> };
  readPendingAtStart: number;
  startWall: number;
  attendance: Map<string, { status: 'PRESENT' | 'ABSENT'; at: number; seq: number }>;
  attSeq: number;
  /** attendance as each centre has reported it (late and out-of-order arrivals included) */
  centres: Map<string, MCentre>;
  centresExpected: number;
  // keys
  versions: MKey[];
  objections: MObj[];
  // scoring
  rescores: MRescore[];
  specs: MSpec[];
  norms: MNorm[];
  // results
  revisions: MRev[];
  meritDropped: boolean;
  rebuilds: number;
}

const worlds = new Map<string, World>();
export function worldOf(examId: string): World {
  let w = worlds.get(examId);
  if (!w) {
    w = build(examId, examId === DEFAULT_EXAM.id && !scn.empty);
    worlds.set(examId, w);
  }
  return w;
}

/* ------------------------------------------------------------------ the review queue size can be chosen: ?queue=12 */
function queueSize(published: boolean): number {
  try {
    const q = new URLSearchParams(location.search).get('queue');
    if (q !== null && /^\d{1,4}$/.test(q)) {
      sessionStorage.setItem('ph.mock.queue', q);
      return Number(q);
    }
    const s = sessionStorage.getItem('ph.mock.queue');
    if (s !== null && /^\d{1,4}$/.test(s)) return Number(s);
  } catch {
    /* storage can be blocked */
  }
  return published ? 6 : 142;
}

/* ------------------------------------------------------------------ a late upload still arriving can be switched off: ?late=0 (handy for walking the publication gate without waiting) */
function lateUploadOn(): boolean {
  try {
    const q = new URLSearchParams(location.search).get('late');
    if (q === '0' || q === '1') {
      sessionStorage.setItem('ph.mock.late', q);
      return q === '1';
    }
    return sessionStorage.getItem('ph.mock.late') !== '0';
  } catch {
    return true;
  }
}

/* ------------------------------------------------------------------ keys: the demo key, version by version */
export function baseKey(shift: number): string[] {
  const r = rng(`key:${shift}`);
  const out = Array.from({ length: QN }, () => (r() < 0.035 ? pickFrom(r, ['AB', 'AC', 'BD']) : pickFrom(r, ['A', 'B', 'C', 'D'])));
  if (shift === 2) {
    out[16] = 'B';
    out[40] = 'B';
    out[87] = 'D';
    out[102] = 'A';
  }
  return out;
}
const snap = (v: MKey[]): Record<number, string[]> => (v.length ? v[v.length - 1]!.shifts : Object.fromEntries(SHIFTS.map((s) => [s, baseKey(s)])));
export function diffSnaps(a: Record<number, string[]>, b: Record<number, string[]>): KeyDelta[] {
  const out: KeyDelta[] = [];
  for (const s of SHIFTS) for (let i = 0; i < QN; i++) if (a[s]![i] !== b[s]![i]) out.push({ shift: s, q: i + 1, before: a[s]![i]!, after: b[s]![i]! });
  return out;
}
export const acceptedSet = (e: string): Set<string> => new Set(e === DROPPED ? [] : e.split(''));
export function deltaKind(before: string, after: string): 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED' {
  if (after === DROPPED) return 'DROPPED';
  if (before === DROPPED) return 'ANSWER_CHANGED';
  const b = acceptedSet(before);
  const a = acceptedSet(after);
  return [...b].every((x) => a.has(x)) && a.size > b.size ? 'ALTERNATE_ACCEPTED' : 'ANSWER_CHANGED';
}
export const canonEntry = (s: string): string => (s === DROPPED ? s : [...new Set(s.toUpperCase().split(''))].sort().join(''));
export function decisionNote(q: number, before: string, after: string, version: number): string {
  const shown = (a: string) => (a === DROPPED ? 'dropped' : a);
  if (before === after) return `Q${q} key unchanged (${shown(after)}) in version ${version}`;
  if (after === DROPPED) return `Q${q} was dropped in version ${version} (key was ${before})`;
  return `Q${q} key changed from ${shown(before)} to ${after} in version ${version}`;
}

function applyChanges(base: Record<number, string[]>, ch: Array<{ shift: number; q: number; after: string }>): Record<number, string[]> {
  const next: Record<number, string[]> = Object.fromEntries(SHIFTS.map((s) => [s, [...base[s]!]]));
  for (const c of ch) {
    const was = next[c.shift]![c.q - 1]!;
    next[c.shift]![c.q - 1] = c.after === was ? (was === 'C' ? 'B' : 'C') : c.after;
  }
  return next;
}

const HOT: Record<number, number[]> = { 1: [9, 52, 77, 131, 23, 108], 2: [41, 17, 88, 103, 64, 129, 5], 3: [120, 15, 94, 66, 140, 33] };
const REASONS = [
  'Option {x} is correct as per the prescribed text, chapter 4.',
  'Two options are correct here; the key accepts only one.',
  'The question is ambiguous: the stem allows {x} as well.',
  'The 1996 amendment makes {x} the right answer, not the one in the key.',
  'The statement in option {x} is true as per the latest circular.',
  'The key marks a different option; {x} is supported by the passage.',
  'As per the standard reference, {x} is correct.',
];

export function decideFiled(w: World, keyVersion: number): { decided: number; upheld: number; rejected: number } {
  const key = (v: number) => w.versions.find((k) => k.version === v);
  const target = key(keyVersion);
  let up = 0;
  let rej = 0;
  const now = mockNow();
  const decide = (filedAgainst: number, shift: number, q: number): { upheld: boolean; note: string } | null => {
    const from = key(filedAgainst);
    if (!from || !target || filedAgainst > keyVersion) return null;
    const before = from.shifts[shift]![q - 1]!;
    const after = target.shifts[shift]![q - 1]!;
    return { upheld: before !== after, note: decisionNote(q, before, after, keyVersion) };
  };
  for (const o of w.objections) {
    if (o.status !== 'FILED') continue;
    const d = decide(o.filedAgainstVersion, o.shift, o.q);
    if (!d) continue;
    o.status = d.upheld ? 'UPHELD' : 'REJECTED';
    o.decidedInVersion = keyVersion;
    o.decidedAtMs = now;
    o.note = d.note;
    d.upheld ? up++ : rej++;
  }
  // the demo candidate's own objections (filed in the candidate portal) are decided by the same rule
  for (const o of W.objections) {
    if (o.status !== 'FILED') continue;
    const d = decide(o.filedAgainstVersion, o.shift, o.q);
    if (!d) continue;
    o.status = d.upheld ? 'UPHELD' : 'REJECTED';
    o.decidedInVersion = keyVersion;
    o.note = d.note;
    o.refundPaise = d.upheld ? FEE_PAISE : 0;
    if (d.upheld) {
      const it = W.intents.find((i) => i.purpose === 'OBJECTION_FEE' && i.refId === o.batchId);
      W.ledger.push({ id: `led_ref_${o.objectionId}`, kind: 'REFUND', amountPaise: -FEE_PAISE, ref: `refund:objection:${o.objectionId}`, intentId: it?.id ?? null, createdAt: iso() });
    }
    d.upheld ? up++ : rej++;
  }
  return { decided: up + rej, upheld: up, rejected: rej };
}

function genObjections(w: World): void {
  const r = rng('objections:b');
  const total = 12_406;
  const share = [0.33, 0.4, 0.27];
  const hasV2 = w.versions.some((v) => v.version === 2);
  for (let i = 0; i < total; i++) {
    const u = r();
    const shift = u < share[0]! ? 1 : u < share[0]! + share[1]! ? 2 : 3;
    const hot = HOT[shift]!;
    const q = r() < 0.58 ? hot[Math.min(hot.length - 1, Math.floor(r() * r() * hot.length * 1.6))]! : between(r, 1, QN);
    const real = baseKey(shift)[q - 1]!;
    const claimed = pickFrom(r, ['A', 'B', 'C', 'D'].filter((c) => !real.includes(c)));
    const person1 = person(1 + Math.floor(r() * 872_000));
    const late = hasV2 && r() < 0.05;
    w.objections.push({
      seq: i + 1,
      objectionId: `o_${hex(r, 10)}`,
      batchId: `b_${hex(r, 10)}`,
      candidateId: person1.candidateId,
      rollNo: person1.rollNo,
      shift,
      q,
      claimed,
      reason: pickFrom(r, REASONS).replace('{x}', claimed),
      status: r() < 0.05 ? 'AWAITING_PAYMENT' : 'FILED',
      filedAgainstVersion: late ? 2 : 1,
      decidedInVersion: null,
      decidedAtMs: null,
      note: null,
      createdAtMs: T0 - 8 * DAY + Math.floor((i / total) * 7.5 * DAY),
    });
  }
}

function genVersions(w: World, level: 'none' | 'provisional' | 'final', corrected: boolean): void {
  if (level === 'none') return;
  const v1: MKey = {
    version: 1,
    status: 'PROVISIONAL',
    basedOn: null,
    reason: 'Provisional key published after the examination.',
    createdBy: 'system',
    publishedAtMs: T0 - 9 * DAY,
    finalisedAtMs: null,
    objectionDeadlineMs: level === 'provisional' ? W.keyDeadline : T0 - 6 * DAY,
    forced: false,
    shifts: Object.fromEntries(SHIFTS.map((s) => [s, baseKey(s)])),
    changes: [],
  };
  w.versions.push(v1);
  if (level === 'provisional') return;
  const v2shifts = applyChanges(v1.shifts, [{ shift: 1, q: 9, after: 'C' }, { shift: 2, q: 41, after: 'D' }, { shift: 3, q: 120, after: DROPPED }]);
  w.versions.push({
    version: 2,
    status: 'REVISED',
    basedOn: 1,
    reason: 'Revised after expert review of the objections: two answers changed and one question dropped.',
    createdBy: 'system',
    publishedAtMs: T0 - 6 * DAY,
    finalisedAtMs: T0 - 5 * DAY,
    objectionDeadlineMs: null,
    forced: false,
    shifts: v2shifts,
    changes: diffSnaps(v1.shifts, v2shifts),
  });
  if (corrected) {
    const v3shifts = applyChanges(v2shifts, [{ shift: 2, q: 17, after: 'C' }, { shift: 2, q: 88, after: DROPPED }, { shift: 2, q: 103, after: 'AC' }]);
    w.versions.push({
      version: 3,
      status: 'REVISED',
      basedOn: 2,
      reason: 'Correction after expert review of shift 2 (Q17, Q88, Q103).',
      createdBy: 'system',
      publishedAtMs: T0 - 3 * HOUR,
      finalisedAtMs: T0 - 150 * MIN,
      objectionDeadlineMs: null,
      forced: true,
      shifts: v3shifts,
      changes: diffSnaps(v2shifts, v3shifts),
    });
  }
}

/* ------------------------------------------------------------------ scanning: hubs, batches, the queue */
const pad2 = (n: number): string => String(n).padStart(2, '0');
function genHubs(w: World, lateUpload: boolean): void {
  const day = ['12DEC', '12DEC', '13DEC'];
  for (let h = 1; h <= 30; h++) {
    const r = rng(`hub:${h}`);
    const nb = 6 + (h % 3);
    const batches: MBatch[] = [];
    for (let b = 0; b < nb; b++) {
      const s = (b % 3) + 1;
      const expected = 3000 + Math.floor(r() * 150) * 10;
      const done = T0 - (21 - b * 2.2 - r() * 1.5) * HOUR;
      batches.push({ hubId: `hub-${pad2(h)}`, batchId: `B-${day[s - 1]}-S${s}-${pad2(b + 1)}`, expected, stored: expected, duplicates: r() < 0.12 ? Math.floor(r() * 40) : 0, conflicts: 0, state: 'COMPLETE', createdAtMs: done - 25 * MIN, completedAtMs: done });
    }
    w.hubs.push({ hubId: `hub-${pad2(h)}`, batches });
  }
  const bat = (hub: number, i: number) => w.hubs[hub - 1]!.batches[i]!;
  // a hub that uploaded a whole batch twice: every sheet of the second pass was "already received"
  bat(8, 2).duplicates = bat(8, 2).expected;
  bat(5, 1).duplicates = 188;
  bat(22, 3).conflicts = 2;
  if (!lateUpload) return;
  // a late upload that is still arriving (it breaks and resumes: the hub re-posts the batch and carries on)
  const live = bat(17, w.hubs[16]!.batches.length - 1);
  live.state = 'OPEN';
  live.completedAtMs = null;
  live.createdAtMs = T0 - 38 * MIN;
  live.live = { startWall: wall(), base: live.expected - 640, perStep: 6 };
  live.stored = live.expected - 640;
}

function genItems(w: World, n: number): void {
  const corrupt = n === 0 ? 0 : Math.max(n >= 10 ? 3 : 1, Math.round(n * 0.021));
  const absent = Math.round(n * 0.063);
  const conflict = n >= 20 ? 2 : n >= 8 ? 1 : 0;
  const rest = Math.round(n * 0.07);
  const unreadable = Math.max(0, n - corrupt - absent - conflict - rest);
  const kinds: Kind[] = [
    ...Array<Kind>(unreadable).fill('UNREADABLE'),
    ...Array<Kind>(corrupt).fill('CORRUPT'),
    ...Array<Kind>(absent).fill('ABSENT_CONFLICT'),
    ...Array<Kind>(conflict).fill('CONFLICTING_UPLOAD'),
    ...Array<Kind>(rest).fill('NOT_ALLOCATED'),
  ].slice(0, n);
  const r = rng('review:items');
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j]!, kinds[i]!];
  }
  const used = new Set<number>();
  const reasonsUnread = ['AMBIGUOUS_ROWS=9', 'AMBIGUOUS_ROWS=14', 'HEADER_CHECKSUM_FAILED', 'FIDUCIAL_NOT_SOLID corner=3', 'FAINT_MARKS rows=21', 'SKEW_TOO_LARGE', 'ROLL_MISMATCH printed=SG26004417'];
  const degradeOf = (reason: string): Degrade => (reason.startsWith('FAINT') ? 'faint' : reason.startsWith('SKEW') ? 'skew' : reason.startsWith('FIDUCIAL') ? 'blur' : reason.startsWith('HEADER') ? 'noise' : pickFrom(r, ['stain', 'faint', 'blur', 'noise'] as Degrade[]));
  kinds.forEach((kind, i) => {
    let roll = between(r, 1000, 871_000);
    while (used.has(roll)) roll++;
    used.add(roll);
    const shift = 1 + (roll % 3);
    const hubN = 1 + (roll % 30);
    const hub = `hub-${pad2(hubN)}`;
    const hb = w.hubs[hubN - 1]?.batches.find((b) => b.batchId.includes(`S${shift}`))?.batchId ?? `B-12DEC-S${shift}-01`;
    const rr = rng(`review:${roll}`);
    const truth = Array.from({ length: QN }, () => (rr() < 0.05 ? '-' : rr() < 0.012 ? '*' : pickFrom(rr, ['A', 'B', 'C', 'D']))).join('');
    const sha = hex(rr, 64);
    const detail: Record<string, unknown> = {};
    let degrade: Degrade = 'none';
    let secondRoll: string | undefined;
    let secondTruth: string | undefined;
    let secondSha: string | undefined;
    if (kind === 'UNREADABLE') {
      const reason = pickFrom(rr, reasonsUnread);
      degrade = degradeOf(reason);
      detail.reason = reason;
      detail.imageSha256 = sha;
      if (i % 6 !== 5) {
        // the machine's reading, with the cells it was unsure about
        const guess = [...truth];
        const low: number[] = [];
        const nLow = between(rr, 4, 13);
        for (let k = 0; k < nLow; k++) {
          const q = between(rr, 1, QN);
          low.push(q);
          if (rr() < 0.5) guess[q - 1] = pickFrom(rr, ['A', 'B', 'C', 'D', '-']);
        }
        if (rr() < 0.4) guess[between(rr, 0, QN - 1)] = '?';
        detail.machine = { answers: guess.join(''), lowConfidence: [...new Set(low)].sort((a, b) => a - b), confidence: Number((0.52 + rr() * 0.3).toFixed(2)) };
      }
    } else if (kind === 'CORRUPT') {
      detail.reason = pickFrom(rr, ['TRUNCATED_PNG', 'INVALID_PNG_SIGNATURE', 'CRC_FAILURE']);
      detail.imageSha256 = sha;
      detail.hubId = hub;
      detail.batchId = hb;
      detail.note = 'rescan needed';
    } else if (kind === 'ABSENT_CONFLICT') {
      detail.reason = 'ATTENDANCE_ABSENT';
    } else if (kind === 'NOT_ALLOCATED') {
      detail.reason = rr() < 0.5 ? 'SEAT_RELEASED' : 'NO_ALLOCATION';
    } else {
      // either a clean re-scan of the same sheet (keep the second) or another candidate's sheet filed under this roll (keep the first)
      const same = rr() >= 0.6;
      secondRoll = same ? mkRoll(roll) : mkRoll(between(rr, 1000, 871_000));
      secondTruth = same ? truth.split('').map((c, k) => (k % 11 === 4 ? pickFrom(rr, ['A', 'B', 'C', 'D']) : c)).join('') : Array.from({ length: QN }, () => pickFrom(rr, ['A', 'B', 'C', 'D', '-'])).join('');
      secondSha = hex(rr, 64);
      degrade = same ? 'faint' : 'none';
      detail.firstSha256 = sha;
      detail.secondSha256 = secondSha;
      detail.hubId = hub;
      detail.batchId = hb;
    }
    const created = T0 - (n - i) * ((18 * HOUR) / Math.max(n, 1)) - Math.floor(rr() * 6 * MIN) - 4 * MIN;
    const it: MItem = {
      seq: i + 1,
      id: uuidFrom(`review-item:${roll}:${kind}`),
      kind,
      state: 'OPEN',
      rollNo: mkRoll(roll),
      sheetId: uuidFrom(`sheet:${roll}`),
      claimedBy: null,
      claimExpiresAtMs: null,
      detail,
      resolution: null,
      createdAtMs: created,
      resolvedAtMs: null,
      resolvedBy: null,
      shift,
      hubId: hub,
      batchId: hb,
      truth,
      degrade,
      secondRoll,
      secondTruth,
      secondSha,
    };
    if (i % 17 === 3) {
      it.state = 'CLAIMED';
      it.claimedBy = uuidFrom(i % 2 ? 'acct:scanning_ops' : 'reviewer:other');
      it.claimedByName = i % 2 ? 'T. Venkatesh' : 'R. Anuradha';
      it.claimExpiresAtMs = T0 + (1 + (i % 8)) * MIN;
    } else if (i % 23 === 5) {
      it.state = 'CLAIMED';
      it.claimedBy = uuidFrom('reviewer:other');
      it.claimedByName = 'R. Anuradha';
      it.claimExpiresAtMs = T0 - 3 * MIN; // lapsed: reads as open again
    }
    w.items.push(it);
  });
}

/* ------------------------------------------------------------------ attendance as the centres reported it: a few arrived late or out of order, two have not reported */
const NOT_REPORTED = ['C-211', 'C-398'];
function seedCentres(w: World): void {
  // [centre, entries, absent, batches, hours between the last entry on the device and its arrival, out of order]
  const seed: Array<[string, number, number, number, number, boolean]> = [
    ['C-017', 4310, 212, 3, 5.2, false],
    ['C-044', 3980, 301, 2, 2.67, false],
    ['C-089', 4120, 188, 4, 0.05, true],
    ['C-102', 4005, 264, 3, 1.42, true],
    ['C-156', 4240, 330, 2, 7.05, false],
    ['C-203', 3890, 175, 3, 0.1, true],
    ['C-247', 4075, 241, 2, 3.3, false],
    ['C-291', 4160, 199, 2, 0.92, false],
    ['C-338', 3955, 402, 2, 9.68, false],
    ['C-366', 4190, 233, 3, 0.04, true],
    ['C-412', 4020, 286, 2, 4.03, false],
  ];
  seed.forEach(([id, entries, absent, batches, lateH, ooo], i) => {
    const rec = T0 - (19 - (i % 5)) * HOUR;
    w.centres.set(id, { centreId: id, entries, absent, batches, firstRecordedAtMs: rec - 3 * HOUR, lastRecordedAtMs: rec, lastReceivedAtMs: rec + Math.round(lateH * HOUR), outOfOrder: ooo });
  });
}
/** the optional `attendance.centres` of the scanning summary: how many centres have reported, and which ones were late or out of order */
export function centreSummary(w: World) {
  const rows = [...w.centres.values()];
  const lateMs = (c: MCentre) => c.lastReceivedAtMs - c.lastRecordedAtMs;
  const reported = w.centresExpected - NOT_REPORTED.filter((id) => !w.centres.has(id)).length;
  return {
    expected: w.centresExpected,
    reported,
    late: rows.filter((c) => lateMs(c) > 10 * MIN).length,
    outOfOrder: rows.filter((c) => c.outOfOrder).length,
    rows: rows
      .sort((a, b) => lateMs(b) - lateMs(a))
      .map((c) => ({ centreId: c.centreId, entries: c.entries, absent: c.absent, batches: c.batches, firstRecordedAt: iso(c.firstRecordedAtMs), lastRecordedAt: iso(c.lastRecordedAtMs), lastReceivedAt: iso(c.lastReceivedAtMs), outOfOrder: c.outOfOrder })),
  };
}

/* ------------------------------------------------------------------ the whole world */
function build(examId: string, populated: boolean): World {
  const w: World = {
    examId,
    populated,
    items: [],
    hubs: [],
    counters: { read: 0, unreadable: 0, corrupt: 0, received: 0, voided: 0, stored: 0, present: 0, absent: 0, awaitingRescan: [] },
    readPendingAtStart: populated ? 24 : 0,
    startWall: wall(),
    attendance: new Map(),
    attSeq: 0,
    centres: new Map(),
    centresExpected: 450,
    versions: [],
    objections: [],
    rescores: [],
    specs: [],
    norms: [],
    revisions: [],
    meritDropped: false,
    rebuilds: 0,
  };
  w.specs.push({ version: 1, spec: { method: 'zscore-v1', sd: 'population', rounding: 2, overrides: {} }, reason: 'default specification: z-score, population SD, 2 decimals, no overrides', createdBy: 'system', createdAtMs: T0 - 10 * DAY });
  if (!populated) return w;

  const published = scn.results === 'live' || scn.results === 'corrected';
  const corrected = scn.results === 'corrected';
  const level: 'none' | 'provisional' | 'final' = published ? 'final' : scn.keys;
  genVersions(w, level, corrected && level === 'final');
  if (level !== 'none') {
    genObjections(w);
    for (const v of w.versions) if (v.version >= 2) decideFiled(w, v.version);
  }
  w.readPendingAtStart = published ? 0 : 24;
  seedCentres(w);
  genHubs(w, !published && lateUploadOn());
  genItems(w, queueSize(published));
  const c = w.counters;
  c.stored = w.hubs.reduce((s, h) => s + h.batches.reduce((t, b) => t + b.stored, 0), 0);
  const expected = w.hubs.reduce((s, h) => s + h.batches.reduce((t, b) => t + b.expected, 0), 0);
  c.present = expected;
  c.absent = Math.round(expected * 0.0887);
  c.unreadable = w.items.filter((i) => i.kind === 'UNREADABLE').length;
  c.corrupt = w.items.filter((i) => i.kind === 'CORRUPT').length;
  c.received = w.readPendingAtStart;
  c.voided = 12;
  c.read = c.stored - c.unreadable - c.corrupt - c.received;

  // scoring: one re-score run per key version, all finished before this session
  const total = c.read;
  w.versions.forEach((v) => w.rescores.push({ runId: uuidFrom(`rescore:${v.version}`), keyVersion: v.version, reason: v.version === 1 ? 'first key version' : `key version ${v.version} published`, total, chunksTotal: 9, createdAtMs: v.publishedAtMs + MIN, startWall: 0, doneAtStart: true }));
  if (level !== 'none') {
    const latest = w.versions[w.versions.length - 1]!;
    w.norms.push({ normRunId: uuidFrom(`norm:${latest.version}:prov`), keyVersion: latest.version, specVersion: 1, final: false, trigger: 'RESCORE', createdBy: 'system', createdAtMs: latest.publishedAtMs + 9 * MIN, startWall: 0, eligible: eligibleNow(w), inputDigest: digestFor(w, latest.version), doneAtStart: true });
    if (published) {
      w.norms.push({ normRunId: uuidFrom(`norm:${latest.version}:final`), keyVersion: latest.version, specVersion: 1, final: true, trigger: 'MANUAL', createdBy: uuidFrom('acct:results_officer'), createdAtMs: (latest.finalisedAtMs ?? T0 - 2 * HOUR) + 12 * MIN, startWall: 0, eligible: eligibleNow(w), inputDigest: digestFor(w, latest.version), doneAtStart: true });
    }
  }
  genRevisions(w, scn.results);
  return w;
}

/* ================================================================== derived numbers (scanning) */
export const FLAG_KINDS: Kind[] = ['ABSENT_CONFLICT', 'CONFLICTING_UPLOAD', 'NOT_ALLOCATED'];
export const unresolved = (w: World): MItem[] => w.items.filter((i) => i.state !== 'RESOLVED');
export const openOf = (w: World, kind: Kind): number => unresolved(w).filter((i) => i.kind === kind).length;
export function missingSheets(w: World): number {
  return w.hubs.reduce((s, h) => s + h.batches.reduce((t, b) => t + Math.max(0, b.expected - b.stored), 0), 0);
}
export const flaggedOpen = (w: World): number => unresolved(w).filter((i) => FLAG_KINDS.includes(i.kind)).length;
export function eligibleNow(w: World): number {
  return Math.max(0, w.counters.read - w.counters.voided - flaggedOpen(w));
}
export function digestFor(w: World, keyVersion: number): string {
  return hex(rng(`digest:${w.examId}:${keyVersion}:${eligibleNow(w)}:${w.counters.read}`), 64);
}

export function coverage(w: World) {
  tick(w);
  const c = w.counters;
  const open = (k: Kind) => openOf(w, k);
  const awaiting = c.awaitingRescan.length;
  const cov = {
    examId: w.examId,
    asOf: iso(),
    presentCount: c.present,
    absentCount: c.absent,
    sheetsStored: c.stored,
    presentWithoutSheet: missingSheets(w),
    presentAwaitingRescan: awaiting,
    readPending: c.received,
    unreadableOpen: open('UNREADABLE'),
    corruptOpen: open('CORRUPT'),
    flaggedOpen: open('ABSENT_CONFLICT'),
    conflictOpen: open('CONFLICTING_UPLOAD'),
    notAllocatedOpen: open('NOT_ALLOCATED'),
    voided: c.voided,
    complete: false,
    reasons: [] as string[],
  };
  const why = (n: number, text: string) => n > 0 && cov.reasons.push(`${n} ${text}`);
  why(cov.readPending, 'stored sheets are waiting for machine reading');
  why(cov.unreadableOpen, 'unreadable sheets are waiting for human transcription');
  why(cov.corruptOpen, 'corrupt sheets need a decision (rescan or void)');
  why(cov.flaggedOpen, 'sheets of candidates marked absent need a decision');
  why(cov.conflictOpen, 'roll numbers have conflicting uploads');
  why(cov.notAllocatedOpen, 'sheets belong to roll numbers with no seat allocation');
  why(cov.presentWithoutSheet, 'present candidates have no sheet');
  why(cov.presentAwaitingRescan, 'present candidates have a corrupt or unreadable sheet awaiting a rescan');
  cov.complete = cov.reasons.length === 0;
  return cov;
}

/* ================================================================== time: everything that happens by itself */
export const CHUNK_MS = 2800;
export function tick(w: World): void {
  if (!w.populated) return;
  const nowW = wall();
  // late upload arriving: each step lands a few sheets, which the workers read at once
  for (const h of w.hubs)
    for (const b of h.batches) {
      if (!b.live) continue;
      const steps = Math.floor((nowW - b.live.startWall) / 3000);
      const target = Math.min(b.expected, b.live.base + steps * b.live.perStep);
      if (target > b.stored) {
        const add = target - b.stored;
        w.counters.stored += add;
        w.counters.read += add;
        b.stored = target;
      }
      if (b.stored >= b.expected) {
        b.state = 'COMPLETE';
        b.completedAtMs = mockNow();
        b.live = undefined;
      }
    }
  // machine reading catches up
  const readLeft = Math.max(0, w.readPendingAtStart - Math.floor((nowW - w.startWall) / 1000));
  if (readLeft < w.counters.received) {
    w.counters.read += w.counters.received - readLeft;
    w.counters.received = readLeft;
  }
  // a re-scan the hub was asked for arrives
  w.counters.awaitingRescan = w.counters.awaitingRescan.filter((a) => {
    if (nowW < a.at) return true;
    w.counters.corrupt = Math.max(0, w.counters.corrupt - 1);
    w.counters.read += 1;
    return false;
  });
}

/* ------------------------------------------------------------------ scoring: derived */
export const latestKey = (w: World): MKey | undefined => w.versions[w.versions.length - 1];
export const finalKey = (w: World): MKey | undefined => [...w.versions].reverse().find((v) => v.finalisedAtMs !== null);

export function rescoreView(w: World, r: MRescore) {
  const done = r.doneAtStart;
  const chunksDone = done ? r.chunksTotal : Math.min(r.chunksTotal, Math.floor((wall() - r.startWall) / CHUNK_MS));
  const allChunks = chunksDone >= r.chunksTotal;
  const settled = done || (allChunks && wall() - r.startWall > r.chunksTotal * CHUNK_MS + 3000);
  return {
    runId: r.runId,
    keyVersion: r.keyVersion,
    state: settled ? 'DONE' : allChunks ? 'SCORED' : 'RUNNING',
    reason: r.reason,
    total: r.total,
    chunksTotal: r.chunksTotal,
    chunksDone,
    scoredByChunks: Math.round((r.total * chunksDone) / r.chunksTotal),
    createdAt: iso(r.createdAtMs),
    completedAt: settled ? iso(done ? r.createdAtMs + 9 * MIN : mockNow()) : null,
    lastProgressAt: iso(done ? r.createdAtMs + 8 * MIN : mockNow() - ((wall() - r.startWall) % CHUNK_MS)),
  };
}
export function scoredAt(w: World, keyVersion: number): number {
  const r = w.rescores.find((x) => x.keyVersion === keyVersion);
  if (!r) return 0;
  const v = rescoreView(w, r);
  return Math.min(eligibleNow(w), Math.round((eligibleNow(w) * v.chunksDone) / v.chunksTotal));
}
export function startRescore(w: World, keyVersion: number, reason: string): void {
  w.rescores.push({ runId: uuidFrom(`rescore:${keyVersion}:${wall()}`), keyVersion, reason, total: w.counters.read, chunksTotal: 9, createdAtMs: mockNow(), startWall: wall(), doneAtStart: false });
}

/* ------------------------------------------------------------------ normalisation */
export function normView(w: World, n: MNorm) {
  const state = n.doneAtStart || wall() - n.startWall > 5500 ? 'DONE' : 'RUNNING';
  const emitted = state === 'DONE' ? Math.ceil(n.eligible / 500) : Math.floor(((wall() - n.startWall) / 5500) * Math.ceil(n.eligible / 500));
  return {
    normRunId: n.normRunId,
    keyVersion: n.keyVersion,
    specVersion: n.specVersion,
    final: n.final,
    state,
    trigger: n.trigger,
    createdBy: n.createdBy,
    createdAt: iso(n.createdAtMs),
    eligible: n.eligible,
    inputDigest: n.inputDigest,
    computedAt: state === 'DONE' ? iso(n.createdAtMs + 20_000) : null,
    batches: { emitted, total: Math.ceil(n.eligible / 500) },
    completedAt: state === 'DONE' ? iso(n.doneAtStart ? n.createdAtMs + 40_000 : mockNow()) : null,
    failReason: null,
  };
}

export function normStats(w: World, n: MNorm) {
  const spec = w.specs.find((s) => s.version === n.specVersion)!.spec;
  const shifts: Record<string, { n: number; mean: number; sd: number; overridden: { mean: boolean; sd: boolean } }> = {};
  const parts = [0.3331, 0.3352, 0.3317];
  let sumN = 0;
  let sumMean = 0;
  let sumSq = 0;
  SHIFTS.forEach((s, i) => {
    const r = rng(`stats:${n.keyVersion}:${s}`);
    const cnt = Math.round(n.eligible * parts[i]!);
    // shifts differ a little in difficulty: that is what normalisation corrects
    const mean = Number((71.6 + i * 2.35 + r() * 0.9 + n.keyVersion * 0.12).toFixed(2));
    const sd = Number((20.4 + r() * 1.2).toFixed(2));
    const ov = spec.overrides[String(s)];
    // as the scoring service reports it: which numbers a specification pinned; mean and sd are the ones actually used
    shifts[String(s)] = { n: cnt, mean: ov?.mean ?? mean, sd: ov?.sd ?? sd, overridden: { mean: ov?.mean !== undefined, sd: ov?.sd !== undefined } };
    sumN += cnt;
    sumMean += cnt * mean;
    sumSq += cnt * (sd * sd + mean * mean);
  });
  const om = sumMean / sumN;
  return { unit: 'marks', overall: { n: sumN, mean: Number(om.toFixed(2)), sd: Number(Math.sqrt(sumSq / sumN - om * om).toFixed(2)) }, shifts };
}

export function startNorm(w: World, o: { keyVersion: number; specVersion: number; final: boolean; by: string }): MNorm {
  const n: MNorm = {
    normRunId: uuidFrom(`norm:${o.keyVersion}:${o.specVersion}:${o.final}:${wall()}`),
    keyVersion: o.keyVersion,
    specVersion: o.specVersion,
    final: o.final,
    trigger: 'MANUAL',
    createdBy: o.by,
    createdAtMs: mockNow(),
    startWall: wall(),
    eligible: eligibleNow(w),
    inputDigest: digestFor(w, o.keyVersion),
    doneAtStart: false,
  };
  w.norms.push(n);
  return n;
}

/** the reasons a FINAL normalisation is refused, worded as the scoring service words them */
export function finalNormReasons(w: World, keyVersion: number): string[] {
  const out: string[] = [];
  const latest = latestKey(w);
  if (!latest) return ['no key version has been published'];
  if (keyVersion !== latest.version) out.push(`key version ${keyVersion} is not the latest published version (${latest.version}): results must be built on the newest key`);
  const fin = finalKey(w);
  if (!fin) out.push('no key version has been finalised');
  else if (fin.version !== keyVersion) out.push(`key version ${keyVersion} is not final (the final version is ${fin.version})`);
  const rs = w.rescores.find((r) => r.keyVersion === keyVersion);
  if (!rs) out.push(`key version ${keyVersion} has no re-score run yet`);
  else {
    const v = rescoreView(w, rs);
    if (v.state === 'RUNNING') out.push(`key version ${keyVersion} is still being scored (${v.chunksDone}/${v.chunksTotal} chunks): every shift must be scored against it first`);
  }
  const pending = Math.max(0, eligibleNow(w) - scoredAt(w, latest.version));
  if (pending > 0) out.push(`${fmt(pending)} eligible sheet(s) are not scored against key version ${latest.version}`);
  const cov = coverage(w);
  if (!cov.complete) out.push(`scanning coverage is not complete: ${cov.reasons.join('; ')}`);
  return out;
}
const fmt = (n: number): string => n.toLocaleString('en-IN');

/* ================================================================== results: the gate, revisions, merit */
export function preflight(w: World, requestedRun: string | null) {
  tick(w);
  const blockers: Array<{ code: string; message: string; transient?: boolean; detail?: unknown }> = [];
  const block = (code: string, message: string, extra: { transient?: boolean; detail?: unknown } = {}) => blockers.push({ code, message, ...extra });
  const latest = latestKey(w);
  const fin = finalKey(w);
  const cov = coverage(w);
  const finalRuns = w.norms.filter((n) => n.final);
  const run = requestedRun ? w.norms.find((n) => n.normRunId === requestedRun) : (finalRuns[finalRuns.length - 1] ?? w.norms[w.norms.length - 1]);
  if (!fin) block('NO_FINAL_KEY', 'no answer-key version has been finalised');
  else if (latest && fin.version !== latest.version) block('FINAL_KEY_NOT_LATEST', `key version ${fin.version} is final but version ${latest.version} is newer`, { detail: { finalKeyVersion: fin.version, latestKeyVersion: latest.version } });
  const pending = latest ? Math.max(0, eligibleNow(w) - scoredAt(w, latest.version)) : 0;
  if (pending > 0) block('PENDING_SCORING', `${fmt(pending)} sheet(s) are not yet scored against the latest key`, { detail: { pendingScoring: pending } });
  const running = w.rescores.filter((r) => rescoreView(w, r).state === 'RUNNING');
  if (running.length) block('RESCORE_RUNNING', `${running.length} re-score run(s) are still running`, { transient: true });
  let marksReceived = 0;
  if (!run) block('NO_NORM_RUN', 'scoring has not produced a final normalisation run');
  else {
    const v = normView(w, run);
    if (v.state !== 'DONE') block('NORM_RUN_NOT_DONE', `normalisation run ${run.normRunId} is ${v.state}, not DONE`, { transient: true });
    if (!run.final) block('NORM_RUN_NOT_FINAL', `normalisation run ${run.normRunId} is not a final run`);
    if (fin && run.keyVersion !== fin.version) block('NORM_RUN_WRONG_KEY', `normalisation run ${run.normRunId} was computed with key version ${run.keyVersion}, not the final version ${fin.version}`, { detail: { runKeyVersion: run.keyVersion, finalKeyVersion: fin.version } });
    if (run.inputDigest !== digestFor(w, run.keyVersion) || run.specVersion !== w.specs[w.specs.length - 1]!.version) {
      block('NORM_RUN_STALE', `normalisation run ${run.normRunId} no longer matches the current scored sheets or the latest normalisation spec; run normalisation again`, { detail: { runInputDigest: run.inputDigest, currentInputDigest: digestFor(w, run.keyVersion), runSpecVersion: run.specVersion, latestSpecVersion: w.specs[w.specs.length - 1]!.version } });
    }
    const ramp = run.doneAtStart ? 1 : Math.min(1, Math.max(0, (wall() - run.startWall - 5500) / 3000));
    marksReceived = Math.round(run.eligible * ramp);
    if (v.state === 'DONE' && marksReceived !== run.eligible) block('MARKS_INCOMPLETE', `${fmt(marksReceived)} of ${fmt(run.eligible)} marks of run ${run.normRunId} have been received`, { transient: true, detail: { received: marksReceived, expected: run.eligible } });
  }
  if (!cov.complete) block('SCANNING_INCOMPLETE', `scanning is not complete: ${cov.reasons.join('; ')}`, { detail: { reasons: cov.reasons } });
  const live = w.revisions.find((r) => r.status === 'STAGING' || r.status === 'STAGED');
  return {
    ok: blockers.length === 0,
    blockers: blockers.map((b) => `${b.code}: ${b.message}`),
    blockerDetails: blockers,
    warnings: [] as string[],
    normRunId: run?.normRunId ?? null,
    marksReceived,
    inFlight: live?.revision ?? null,
  };
}

const sha = (seed: string): string => hex(rng(seed), 64);

function genRevisions(w: World, mode: typeof scn.results): void {
  if (mode !== 'live' && mode !== 'corrected') return;
  const final1 = w.norms.find((n) => n.final)!;
  const eligible = final1.eligible;
  const key1 = w.versions.find((v) => v.version === 2)!;
  const p1 = Math.floor((T0 - 26 * HOUR) / MIN) * MIN;
  const rev1: MRev = {
    revision: 1,
    kind: 'INITIAL',
    status: mode === 'corrected' ? 'SUPERSEDED' : 'PUBLISHED',
    publishAtMs: p1,
    publishedAtMs: p1 + 1400,
    normRunId: final1.normRunId,
    keyVersion: key1.version,
    specVersion: 1,
    count: eligible,
    digest: sha('rev:1'),
    reason: null,
    previousRevision: null,
    changedCount: 0,
    tieGroups: 2_114,
    tieCandidates: 4_388,
    lookupReady: true,
    createdBy: uuidFrom('acct:results_officer'),
    createdAtMs: p1 - 3 * HOUR,
    stagedAtMs: p1 - 3 * HOUR + 2 * MIN,
    withdrawnAtMs: null,
    withdrawReason: null,
    startWall: 0,
    settled: true,
  };
  w.revisions.push(rev1);
  if (mode === 'corrected') {
    const v3 = w.versions.find((v) => v.version === 3);
    const p2 = Math.floor((T0 - 2 * HOUR) / MIN) * MIN;
    w.revisions.push({
      ...rev1,
      revision: 2,
      kind: 'CORRECTION',
      status: 'PUBLISHED',
      publishAtMs: p2,
      publishedAtMs: p2 + 1200,
      keyVersion: v3?.version ?? 3,
      digest: sha('rev:2'),
      reason: 'Answer key corrected after expert review (Q17, Q88, Q103); shift 2 normalisation recomputed.',
      previousRevision: 1,
      changedCount: 6_284,
      createdAtMs: p2 - 20 * MIN,
      stagedAtMs: p2 - 18 * MIN,
    });
  }
}

/** moves STAGING -> STAGED -> PUBLISHED on its own: lookup acknowledges, then the announced minute passes on the exam clock */
export function tickRevisions(w: World): void {
  const nowW = wall();
  const now = mockNow();
  for (const r of w.revisions) {
    if (r.settled || r.status === 'WITHDRAWN' || r.status === 'SUPERSEDED') continue;
    if (r.status === 'STAGING' && nowW - r.startWall > 5000) {
      r.status = 'STAGED';
      r.stagedAtMs = now;
    }
    if (r.status === 'STAGED') {
      if (!r.lookupReady && nowW - r.startWall > 7000) r.lookupReady = true;
      if (r.lookupReady && now >= r.publishAtMs) {
        r.status = 'PUBLISHED';
        r.publishedAtMs = Math.max(r.publishAtMs + 900, now);
        const prev = w.revisions.find((p) => p.revision === r.previousRevision);
        if (prev) prev.status = 'SUPERSEDED';
        if (r.kind === 'CORRECTION') scnPublished(2);
        else scnPublished(1);
      }
    }
  }
}
function scnPublished(rev: number): void {
  // let the public pages (home countdown, result lookup) follow what the desk just did
  setScenario({ results: rev === 1 ? 'announced' : 'corrected' });
}

export function manifestOf(w: World, r: MRev) {
  const now = mockNow();
  const visible = (r.status === 'PUBLISHED' || r.status === 'SUPERSEDED') && r.publishAtMs <= now;
  const next = w.revisions.find((x) => x.previousRevision === r.revision && (x.status === 'PUBLISHED' || x.status === 'SUPERSEDED'));
  const staging = r.status === 'STAGING' ? { pagesEmitted: Math.min(7, Math.floor((wall() - r.startWall) / 700)), pagesTotal: 8 } : { pagesEmitted: 8, pagesTotal: 8 };
  return {
    examId: w.examId,
    revision: r.revision,
    kind: r.kind,
    status: r.status,
    live: r.status === 'PUBLISHED' && r.publishAtMs <= now,
    visible,
    supersededBy: next?.revision ?? null,
    publishAt: iso(r.publishAtMs),
    publishedAt: r.publishedAtMs ? iso(r.publishedAtMs) : null,
    normRunId: r.normRunId,
    keyVersion: r.keyVersion,
    specVersion: r.specVersion,
    count: r.status === 'STAGING' ? null : r.count,
    digest: r.status === 'STAGING' ? null : r.digest,
    reason: r.reason ?? (r.revision === 1 ? 'Initial publication' : null),
    previousRevision: r.previousRevision,
    changedCount: r.changedCount,
    ties: { groups: r.tieGroups, candidates: r.tieCandidates, rule: 'share rank (1,2,2,4); position broken by earlier submittedAt, then rollNo' },
    lookupReady: r.lookupReady,
    staging,
    createdBy: r.createdBy,
    createdAt: iso(r.createdAtMs),
    stagedAt: r.stagedAtMs ? iso(r.stagedAtMs) : null,
    withdrawnAt: r.withdrawnAtMs ? iso(r.withdrawnAtMs) : null,
    withdrawReason: r.withdrawReason,
  };
}

export const liveRevision = (w: World): MRev | undefined => w.revisions.find((r) => r.status === 'PUBLISHED' && r.publishAtMs <= mockNow());

/* ------------------------------------------------------------------ merit, selections, departments (deterministic, generated on demand) */
export const POSTS_PER_DEPT = 2;
export const vacanciesOf = (d: number, k: number): number => 20 + ((d * 37 + k * 11) % 41);
export const postIdOf = (d: number, k: number): string => `dept-${pad2(d)}-P${k}`;
const TOTAL_VAC = (() => {
  let s = 0;
  for (let d = 1; d <= 40; d++) for (let k = 1; k <= POSTS_PER_DEPT; k++) s += vacanciesOf(d, k);
  return s;
})();
export { TOTAL_VAC };

/** every TIE_EVERY-th position shares the figures (and so the rank) of the candidate just above it */
const TIE_EVERY = 371;
const tied = (p: number): boolean => p > 1 && p % TIE_EVERY === 0;
const MARK_STEPS = 11_700;
/** the mark (hundredths) at merit position q is non-increasing in q; also the first and last position that share it */
function markBlock(q: number, n: number): { norm: number; lo: number; hi: number } {
  const kOf = (x: number): number => Math.min(MARK_STEPS - 1, Math.floor(MARK_STEPS * Math.pow(x / n, 0.82)));
  const k = kOf(q);
  let lo = Math.max(1, Math.ceil(n * Math.pow(k / MARK_STEPS, 1 / 0.82)));
  while (lo > 1 && kOf(lo - 1) === k) lo--;
  while (lo < q && kOf(lo) !== k) lo++;
  let hi = q;
  while (hi < n && kOf(hi + 1) === k) hi++;
  return { norm: 14_800 - k, lo, hi };
}

/** the candidate at merit position p of a revision (p is 1-based). The list is ordered: marks fall down the list, and within equal marks the wrong answers rise. A correction reshuffles who stands where. */
export function meritRow(w: World, rev: MRev, p: number) {
  const n = rev.count;
  const salt = rev.revision === 1 ? 0 : 1;
  const q = tied(p) ? p - 1 : p;
  const idx = ((p * 7919 + 13 + salt * 3 * Math.floor(p / 40)) % 872_000) + 1;
  const pr = person(idx);
  const shift = 1 + (idx % 3);
  const { norm, lo, hi } = markBlock(q, n);
  const cap = Math.min(60, Math.max(0, Math.floor((15_000 - norm) / 125)));
  const wrong = Math.min(cap, Math.floor(((q - lo) * (cap + 1)) / Math.max(1, hi - lo + 1)));
  const raw = Math.min(15_000, norm - [90, 0, -70][shift - 1]!); // the shifts differ a little in difficulty, which normalisation evens out
  const rank = tied(p) ? p - 1 : p;
  return { position: p, rank, rollNo: pr.rollNo, name: pr.name, normalisedX100: norm, rawX100: raw, wrong, shift, idx };
}
/** where a roll number stands in a revision (null when it is not on the list) */
export function positionOf(rev: MRev, idx: number): number | null {
  const salt = rev.revision === 1 ? 0 : 1;
  for (let p = 1; p <= rev.count; p++) if (((p * 7919 + 13 + salt * 3 * Math.floor(p / 40)) % 872_000) + 1 === idx) return p;
  return null;
}
export function selectedPostOf(p: number): { deptId: string; postId: string; postTitle: string } | null {
  if (p > TOTAL_VAC) return null;
  // post j of 80 takes every 80th position, so each department's selected candidates are spread through the ranks
  const slot = ((p - 1) % 80) + 1;
  const d = Math.ceil(slot / POSTS_PER_DEPT);
  const k = ((slot - 1) % POSTS_PER_DEPT) + 1;
  return { deptId: `dept-${pad2(d)}`, postId: postIdOf(d, k), postTitle: `${DEPARTMENT_NAMES[d - 1]} · Post ${k}` };
}

export function diffRow(w: World, rev: MRev, i: number) {
  const r = rng(`diff:${rev.revision}:${i}`);
  const p = 1 + Math.floor(r() * (rev.count - 1));
  const cur = meritRow(w, rev, p);
  const prev = w.revisions.find((x) => x.revision === rev.previousRevision);
  const before = prev ? meritRow(w, prev, p) : cur;
  const dr = Math.round((r() - 0.5) * 2 * Math.min(400, 20 + (i % 9) * 40));
  const curPost = selectedPostOf(p);
  const prevPost = selectedPostOf(Math.max(1, p - dr));
  const added = i % 41 === 7;
  const removed = !added && i % 59 === 13;
  return {
    rollNo: cur.rollNo,
    candidateId: person(cur.idx).candidateId,
    change: added ? 'ADDED' : removed ? 'REMOVED' : 'CHANGED',
    previous: added ? null : { rank: Math.max(1, cur.rank - dr), normalisedX100: before.normalisedX100 - (cur.shift === 2 ? 55 + (i % 13) : 0), postId: prevPost?.postId ?? null },
    current: removed ? null : { rank: cur.rank, normalisedX100: cur.normalisedX100, postId: curPost?.postId ?? null },
  };
}

export function deptList(w: World) {
  const rev = liveRevision(w) ?? w.revisions.filter((r) => r.status !== 'WITHDRAWN').pop();
  const latest = rev?.status === 'PUBLISHED' || rev?.status === 'SUPERSEDED' ? rev.revision : null;
  const out = [];
  for (let d = 1; d <= 40; d++) {
    const posts = Array.from({ length: POSTS_PER_DEPT }, (_, j) => ({ postId: postIdOf(d, j + 1), title: `${DEPARTMENT_NAMES[d - 1]} · Post ${j + 1}`, vacancies: vacanciesOf(d, j + 1) }));
    const entries = latest ?? 0;
    // one department's endpoint is down; one is slow: the correction still reached their feed, delivery is retrying
    const failing = d === 17 && entries >= 2;
    const slow = d === 33 && entries >= 2;
    out.push({
      deptId: `dept-${pad2(d)}`,
      name: DEPARTMENT_NAMES[d - 1]!,
      webhookUrl: `https://dept${pad2(d)}.example.gov/hooks/ssrb`,
      createdAt: iso(T0 - 12 * DAY),
      posts,
      vacancies: posts.reduce((s, p) => s + p.vacancies, 0),
      feed: { entries, latestRevision: latest, headSeq: entries },
      deliveries: { pending: failing || slow ? 1 : 0, delivered: entries - (failing || slow ? 1 : 0), dead: 0 },
    });
  }
  return out;
}
