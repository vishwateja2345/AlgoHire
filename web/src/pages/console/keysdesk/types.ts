export type KeyStatus = 'PROVISIONAL' | 'REVISED';

export interface KeyVersion {
  version: number;
  status: KeyStatus;
  basedOn: number | null;
  reason: string;
  createdBy?: string;
  publishedAt: string;
  finalisedAt: string | null;
  objectionDeadline: string | null;
  forced?: boolean;
  final?: boolean;
  changeCount?: number;
}
export interface VersionsResp {
  latestVersion: number | null;
  finalVersion: number | null;
  versions: KeyVersion[];
}
export interface KeyDelta {
  shift: number;
  q: number;
  before: string;
  after: string;
  kind?: 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED';
}
export interface VersionDetail extends KeyVersion {
  shifts: Record<string, string[]>;
  changes: KeyDelta[];
}
export interface DiffResp {
  from: number;
  to: number;
  changes: KeyDelta[];
}

export type ObjStatus = 'AWAITING_PAYMENT' | 'FILED' | 'UPHELD' | 'REJECTED';
export interface Objection {
  objectionId: string;
  batchId: string;
  candidateId: string;
  rollNo: string;
  shift: number;
  q: number;
  claimed: string;
  reason: string;
  status: ObjStatus;
  filedAgainstVersion: number;
  decidedInVersion: number | null;
  decidedAt: string | null;
  note: string | null;
  createdAt: string;
}
export interface Contested {
  shift: number;
  q: number;
  total: number;
  awaitingPayment: number;
  filed: number;
  upheld: number;
  rejected: number;
}
export interface ObjSummary {
  total: number;
  candidates: number;
  byStatus: Record<ObjStatus, number>;
  byShift: Record<string, Record<string, number>>;
  mostContested: Contested[];
  batches: Array<{ status: string; batches: number; amountPaise: number }>;
}
export interface ScoringSummary {
  keyVersions: Array<{ version: number; status: string; final: boolean; scored: number; pending: number }>;
  latestKeyVersion: number | null;
  pendingScoring: number;
  rescoreRuns: Array<{ runId: string; keyVersion: number; state: string; total: number; chunksTotal: number; chunksDone: number }>;
}

export const SHIFTS = [1, 2, 3];
export const QN = 150;
export const DROPPED = '!';

/** "B" -> B, "AC" -> A or C, "!" -> dropped */
export function entryText(e: string | undefined): string {
  if (e === undefined) return '—';
  if (e === DROPPED) return 'dropped';
  return e.split('').join(' or ');
}
export const KIND_TEXT: Record<string, string> = { ANSWER_CHANGED: 'Answer changed', ALTERNATE_ACCEPTED: 'Alternate answer accepted', DROPPED: 'Question dropped' };

/** the kind the service would report, worked out locally for a staged change */
export function kindOf(before: string, after: string): NonNullable<KeyDelta['kind']> {
  if (after === DROPPED) return 'DROPPED';
  if (before === DROPPED) return 'ANSWER_CHANGED';
  const b = new Set(before.split(''));
  const a = new Set(after.split(''));
  return [...b].every((x) => a.has(x)) && a.size > b.size ? 'ALTERNATE_ACCEPTED' : 'ANSWER_CHANGED';
}
