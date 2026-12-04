/**
 * Admit-card projection as PURE functions (no I/O): the database layer loads a candidate's facts, folds the new
 * events in with `applyFact`, and stores what `derive` returns.
 *
 * Every merge below is commutative, associative and idempotent (min / max / first-non-null over event content), so
 * the result depends only on WHICH events were seen: duplicated, delayed, reordered or replayed events converge
 * to the same state. Rules the model guarantees:
 *   - a token that has ever been invalidated (card.invalidated, even if card.issued has not arrived yet: a
 *     "tombstone") or superseded by a newer version is never VALID again;
 *   - at most one token per candidate is VALID, and it is the newest version;
 *   - an older version never overwrites a newer one in the candidate's current card.
 */
export type CardReason = 'SEAT_CHANGED' | 'PHOTO_UPDATED' | 'WITHDRAWN' | 'REISSUED';
export type VersionStatus = 'VALID' | 'SUPERSEDED' | 'WITHDRAWN';
export type CardState = 'QUEUED' | 'ISSUED' | 'REPLACED' | 'WITHDRAWN';

export interface IssuedFacts {
  atMs: number;
  centre: { id: string; name: string; district: string; address: string };
  shift: { id: number; label: string; date: string; startTime: string; endTime: string };
  seatNo: number;
  accommodations: { groundFloor: boolean; scribe: boolean };
  runId: string | null;
  photoVersion: number;
  urgent: boolean;
}
export interface InvalidationFacts {
  atMs: number;
  reason: CardReason;
}
export interface VersionFacts {
  token: string;
  version: number;
  issued: IssuedFacts | null;
  invalidation: InvalidationFacts | null;
}
export interface QueueFact {
  atMs: number;
  runId: string;
  ordinal: number;
}
export interface CandidateCards {
  candidateId: string;
  rollNo: string;
  versions: Map<number, VersionFacts>;
  queue: QueueFact | null;
}

export type CardFact =
  | { kind: 'issued'; candidateId: string; rollNo: string; version: number; token: string; issued: IssuedFacts }
  | { kind: 'invalidated'; candidateId: string; rollNo: string; version: number; token: string; invalidation: InvalidationFacts }
  | { kind: 'queued'; candidateId: string; rollNo: string; queue: QueueFact };

/** Two different tokens for the same candidate and version: a producer bug, never retried. */
export class TokenConflictError extends Error {
  constructor(candidateId: string, version: number, a: string, b: string) {
    super(`card version ${version} of candidate ${candidateId} has two different tokens (${a} / ${b})`);
    this.name = 'TokenConflictError';
  }
}

export const emptyCandidate = (candidateId: string, rollNo: string): CandidateCards => ({ candidateId, rollNo, versions: new Map(), queue: null });

/** JSON with sorted keys: equal facts always serialise equally, whatever order their keys were built in (jsonb reorders keys). */
export const canonicalJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** Earliest issue wins; equal times fall back to the canonical JSON so the choice never depends on arrival order. */
export function mergeIssued(a: IssuedFacts | null, b: IssuedFacts | null): IssuedFacts | null {
  if (!a) return b;
  if (!b) return a;
  if (a.atMs !== b.atMs) return a.atMs < b.atMs ? a : b;
  return canonicalJson(a) <= canonicalJson(b) ? a : b;
}

/** Withdrawal outranks every other reason; the invalidation time is the earliest one ever reported. */
const REASON_RANK: Record<CardReason, number> = { WITHDRAWN: 0, PHOTO_UPDATED: 1, SEAT_CHANGED: 2, REISSUED: 3 };
export function mergeInvalidation(a: InvalidationFacts | null, b: InvalidationFacts | null): InvalidationFacts | null {
  if (!a) return b;
  if (!b) return a;
  return { atMs: Math.min(a.atMs, b.atMs), reason: REASON_RANK[a.reason] <= REASON_RANK[b.reason] ? a.reason : b.reason };
}

/** Latest queueing wins (the candidate's "where is mine" position); ties fall back to run id and ordinal. */
export function mergeQueue(a: QueueFact | null, b: QueueFact | null): QueueFact | null {
  if (!a) return b;
  if (!b) return a;
  if (a.atMs !== b.atMs) return a.atMs > b.atMs ? a : b;
  if (a.runId !== b.runId) return a.runId > b.runId ? a : b;
  return a.ordinal >= b.ordinal ? a : b;
}

export function applyFact(c: CandidateCards, f: CardFact): CandidateCards {
  const rollNo = c.rollNo || f.rollNo;
  if (f.kind === 'queued') return { ...c, rollNo, queue: mergeQueue(c.queue, f.queue) };
  const existing = c.versions.get(f.version);
  if (existing && existing.token !== f.token) throw new TokenConflictError(c.candidateId, f.version, existing.token, f.token);
  const base: VersionFacts = existing ?? { token: f.token, version: f.version, issued: null, invalidation: null };
  const next: VersionFacts =
    f.kind === 'issued'
      ? { ...base, issued: mergeIssued(base.issued, f.issued) }
      : { ...base, invalidation: mergeInvalidation(base.invalidation, f.invalidation) };
  const versions = new Map(c.versions);
  versions.set(f.version, next);
  return { ...c, rollNo, versions };
}

export interface DerivedVersion {
  token: string;
  version: number;
  status: VersionStatus;
  issuedAtMs: number | null;
  invalidatedAtMs: number | null;
  supersededAtMs: number | null;
  reason: CardReason | null;
  issued: IssuedFacts | null;
}

export interface DerivedCurrent {
  state: CardState;
  version: number;
  token: string | null;
  ordinal: number | null;
  runId: string | null;
  queuedAtMs: number | null;
  centre: IssuedFacts['centre'] | null;
  shift: IssuedFacts['shift'] | null;
  seatNo: number | null;
  accommodations: IssuedFacts['accommodations'] | null;
  issuedAtMs: number | null;
  invalidatedAtMs: number | null;
  reason: CardReason | null;
}

/** Mirrors the generated `status` column of card_versions. */
export function statusOf(inv: InvalidationFacts | null, supersededAtMs: number | null): VersionStatus {
  if (inv && inv.reason === 'WITHDRAWN') return 'WITHDRAWN';
  if (inv || supersededAtMs !== null) return 'SUPERSEDED';
  return 'VALID';
}

export function derive(c: CandidateCards): { versions: DerivedVersion[]; current: DerivedCurrent } {
  const asc = [...c.versions.values()].sort((a, b) => a.version - b.version);
  const versions: DerivedVersion[] = new Array(asc.length);
  let newestTime = Number.POSITIVE_INFINITY; // earliest time at which any newer version is known to exist
  for (let i = asc.length - 1; i >= 0; i--) {
    const v = asc[i]!;
    const supersededAtMs = Number.isFinite(newestTime) ? newestTime : null;
    versions[i] = {
      token: v.token,
      version: v.version,
      status: statusOf(v.invalidation, supersededAtMs),
      issuedAtMs: v.issued?.atMs ?? null,
      invalidatedAtMs: v.invalidation?.atMs ?? null,
      supersededAtMs,
      reason: v.invalidation?.reason ?? null,
      issued: v.issued,
    };
    newestTime = Math.min(newestTime, v.issued?.atMs ?? v.invalidation!.atMs);
  }
  const queue = c.queue;
  const latest = versions[versions.length - 1];
  const base = { ordinal: queue?.ordinal ?? null, runId: queue?.runId ?? null, queuedAtMs: queue?.atMs ?? null };
  if (!latest) {
    return {
      versions,
      current: { state: 'QUEUED', version: 0, token: null, ...base, centre: null, shift: null, seatNo: null, accommodations: null, issuedAtMs: null, invalidatedAtMs: null, reason: null },
    };
  }
  const i = latest.issued;
  return {
    versions,
    current: {
      state: latest.status === 'VALID' ? 'ISSUED' : latest.status === 'WITHDRAWN' ? 'WITHDRAWN' : 'REPLACED',
      version: latest.version,
      token: latest.token,
      ...base,
      centre: i?.centre ?? null,
      shift: i?.shift ?? null,
      seatNo: i?.seatNo ?? null,
      accommodations: i?.accommodations ?? null,
      issuedAtMs: latest.issuedAtMs,
      invalidatedAtMs: latest.invalidatedAtMs,
      reason: latest.reason,
    },
  };
}

/** Folds a set of facts into candidate state in any order. */
export function foldFacts(candidateId: string, rollNo: string, facts: readonly CardFact[], from?: CandidateCards): CandidateCards {
  return facts.reduce(applyFact, from ?? emptyCandidate(candidateId, rollNo));
}

export interface RunProgress {
  total: number;
  done: number;
  failed: number;
  ratePerSec: number | null;
  state: 'RUNNING' | 'COMPLETED';
}

/** Run counters only grow and COMPLETED is final, so a late, older snapshot can never move a run backwards. */
export function mergeRun(cur: RunProgress | null, inc: RunProgress): RunProgress {
  if (!cur) return { ...inc, ratePerSec: inc.ratePerSec ?? 0 };
  const fresher = inc.done + inc.failed >= cur.done + cur.failed;
  return {
    total: Math.max(cur.total, inc.total),
    done: Math.max(cur.done, inc.done),
    failed: Math.max(cur.failed, inc.failed),
    ratePerSec: fresher ? (inc.ratePerSec ?? cur.ratePerSec) : cur.ratePerSec,
    state: cur.state === 'COMPLETED' || inc.state === 'COMPLETED' ? 'COMPLETED' : 'RUNNING',
  };
}
