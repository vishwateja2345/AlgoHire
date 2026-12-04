/* Shapes the Results desk reads (result publication, scoring and department notification), and the small pure helpers that turn them into words.
   Every field the real service may leave out is optional here: the desk shows what it has and says what it lacks. Nothing in this file is shown to a person as it is:
   codes and identifiers are always turned into words first. */

/* ------------------------------------------------------------------ results service */
export type RevStatus = 'STAGING' | 'STAGED' | 'PUBLISHED' | 'SUPERSEDED' | 'WITHDRAWN';

export interface Manifest {
  examId?: string;
  revision: number;
  kind: 'INITIAL' | 'CORRECTION';
  status: RevStatus;
  live?: boolean;
  visible?: boolean;
  supersededBy?: number | null;
  publishAt: string;
  publishedAt: string | null;
  normRunId: string | null;
  keyVersion: number;
  specVersion: number;
  count: number | null;
  digest: string | null;
  reason: string | null;
  previousRevision: number | null;
  changedCount: number | null;
  ties?: { groups: number; candidates: number; rule: string };
  lookupReady: boolean;
  staging?: { pagesEmitted: number; pagesTotal: number | null };
  createdBy?: string;
  createdAt: string;
  stagedAt: string | null;
  withdrawnAt: string | null;
  withdrawReason: string | null;
}

export interface Blocker {
  code: string;
  message: string;
  transient?: boolean;
  detail?: unknown;
}

export interface PipelineRun {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  eligible: number | null;
  marksReceived: number;
  inputDigest: string | null;
  completedAt: string | null;
}

export interface Pipeline {
  examId?: string;
  now: string;
  keys: { latest: number | null; final: number | null };
  normRuns: PipelineRun[];
  inputs: { marks: number; candidates: number; posts: number; vacancies: number };
  preflight: { ok: boolean; normRunId: string | null; blockers: string[]; blockerDetails?: Blocker[]; warnings: string[] };
  liveRevision: number | null;
  revisions: Manifest[];
}

/** supersededBy is not in the pipeline's manifests: the revision that replaced this one is the next one that names it as previous */
export function replacedBy(all: Manifest[], r: Manifest): number | null {
  if (r.supersededBy) return r.supersededBy;
  return all.find((x) => x.previousRevision === r.revision && (x.status === 'PUBLISHED' || x.status === 'SUPERSEDED'))?.revision ?? null;
}

/** The state of a revision in the words the desk uses: Staged (prepared, waiting for the public results page to confirm), Ready (sealed for the public results page, waiting for its time), Published, Withdrawn, Replaced. Colour is never used for a state: only the words differ. */
export function revState(r: Pick<Manifest, 'status' | 'lookupReady'>): { label: string; hint: string } {
  switch (r.status) {
    case 'STAGING':
      return { label: 'Being prepared', hint: 'The merit list and selections are being worked out and sent, sealed, to the public results page.' };
    case 'STAGED':
      return r.lookupReady
        ? { label: 'Ready', hint: 'Sealed for the public results page. Nobody can see it before its time; it goes live by itself at that minute.' }
        : { label: 'Staged', hint: 'Prepared and stored. Waiting for the public results page to confirm it holds the sealed list.' };
    case 'PUBLISHED':
      return { label: 'Published', hint: 'Live: this is what candidates and departments see.' };
    case 'SUPERSEDED':
      return { label: 'Replaced', hint: 'It was live; a later numbered revision replaced it. It stays on record and shows as no longer valid.' };
    case 'WITHDRAWN':
      return { label: 'Withdrawn', hint: 'Taken back before its time. It was never visible and never will be.' };
  }
}

/** an unpublished revision can still be withdrawn; a published one is corrected by a new revision */
export const isWithdrawable = (r: Manifest): boolean => r.status === 'STAGING' || r.status === 'STAGED';
export const isReadable = (r: Manifest): boolean => r.status === 'PUBLISHED' || r.status === 'SUPERSEDED';

/* ------------------------------------------------------------------ scoring service */
export interface RescoreRun {
  runId: string;
  keyVersion: number;
  state: 'RUNNING' | 'SCORED' | 'DONE' | 'FAILED' | string;
  reason?: string | null;
  total: number;
  chunksTotal: number;
  chunksDone: number;
  scoredByChunks?: number;
  createdAt?: string;
  completedAt?: string | null;
  lastProgressAt?: string | null;
}
export interface ScoringSummary {
  sheets?: { known: number; read: number; eligible: number; ineligible: number; flagged: number; voided: number };
  keyVersions: Array<{ version: number; status: string; final: boolean; scored: number; pending: number }>;
  latestKeyVersion: number | null;
  finalKeyVersion: number | null;
  pendingScoring: number;
  rescoreRuns: RescoreRun[];
}
export interface ScoringRuns {
  runs: RescoreRun[];
}
export interface ResumeOutcome {
  runId?: string;
  keyVersion: number;
  state?: string;
  requeuedChunks?: number;
  audited?: boolean;
  missingScores?: number;
}

export interface ShiftOverride {
  mean?: number;
  sd?: number;
}
export interface NormSpec {
  method: string;
  sd: 'population' | 'sample';
  rounding: number;
  overrides: Record<string, ShiftOverride>;
}
export interface SpecView {
  version: number;
  spec: NormSpec;
  reason: string;
  createdBy: string;
  createdAt: string;
}
export interface SpecList {
  latestVersion: number;
  specs: SpecView[];
}
export const overridesOf = (s: NormSpec | null | undefined): Array<[string, ShiftOverride]> =>
  Object.entries(s?.overrides ?? {})
    .filter(([, v]) => v && (v.mean !== undefined || v.sd !== undefined))
    .sort(([a], [b]) => Number(a) - Number(b));

export interface NormRun {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  state: 'RUNNING' | 'DONE' | 'FAILED' | string;
  trigger?: string;
  createdBy?: string;
  createdAt: string;
  eligible: number | null;
  inputDigest: string | null;
  computedAt?: string | null;
  batches?: { emitted: number; total: number | null };
  completedAt?: string | null;
  failReason?: string | null;
}
export interface NormRunList {
  runs: NormRun[];
}
/** the service reports which of a shift's two numbers a specification pinned: `{mean: true, sd: false}`; the mean and sd shown are the ones actually used */
export interface Pinned {
  mean?: boolean | number;
  sd?: boolean | number;
}
export const isPinned = (p: Pinned | null | undefined): boolean => !!p && (!!p.mean || !!p.sd);
export interface NormStats {
  unit?: string;
  overall: { n: number; mean: number; sd: number };
  shifts: Record<string, { n: number; mean: number; sd: number; overridden: Pinned | null }>;
}
export interface NormRunDetail extends NormRun {
  spec: NormSpec | null;
  statistics: NormStats | null;
}

/* ------------------------------------------------------------------ merit, selections, diff */
export interface Selection {
  deptId: string;
  postId: string;
  postTitle?: string | null;
}
export interface MeritItem {
  position: number;
  rank: number;
  rollNo: string;
  name: string;
  normalisedX100: number;
  rawX100: number;
  wrong: number;
  shift: number;
  selection: Selection | null;
}
export interface MeritPage {
  revision: number;
  status: RevStatus;
  valid: boolean;
  supersededBy: number | null;
  count: number;
  digest: string | null;
  items: MeritItem[];
  nextCursor: number | null;
}
export interface SelectedRow {
  rollNo: string;
  name: string;
  rank: number;
  position: number;
  normalisedX100: number;
}
export interface PostSelection {
  postId: string;
  title: string;
  vacancies: number;
  selected: SelectedRow[];
}
export interface DeptSelection {
  deptId: string;
  deptName: string;
  posts: PostSelection[];
}
export interface SelectionsResp {
  revision: number;
  status: RevStatus;
  valid: boolean;
  supersededBy: number | null;
  departments: DeptSelection[];
}
export interface RollHistoryRow {
  revision: number;
  valid: boolean;
  reason: string | null;
  publishedAt: string;
  rank: number;
  position: number;
  normalisedX100: number;
  rawX100: number;
  wrong: number;
  shift: number;
  selection: Selection | null;
}
export interface RollHistory {
  rollNo: string;
  name: string;
  liveRevision: number;
  current: RollHistoryRow | null;
  history: RollHistoryRow[];
}

export interface DiffSide {
  rank: number;
  normalisedX100: number;
  postId: string | null;
}
export interface DiffItem {
  rollNo: string;
  candidateId?: string;
  change: 'ADDED' | 'REMOVED' | 'CHANGED';
  previous: DiffSide | null;
  current: DiffSide | null;
}
export interface DiffPage {
  revision: number;
  previousRevision: number;
  reason: string | null;
  changedCount: number;
  items: DiffItem[];
  nextCursor: string | null;
}

/* ------------------------------------------------------------------ departments */
export interface DeptRow {
  deptId: string;
  name: string;
  webhookUrl?: string | null;
  posts: Array<{ postId: string; title: string; vacancies: number }>;
  vacancies: number;
  feed: { entries: number; latestRevision: number | null; headSeq: number };
  deliveries: { pending: number; delivered: number; dead: number };
}
export interface DeptList {
  departments: DeptRow[];
}
export type Notified = 'DELIVERED' | 'RETRYING' | 'DEAD' | 'NOT_YET';
/** where one department stands for revision `rev`: on its feed (always pullable), and whether the push reached its server */
export function notifiedState(d: DeptRow, rev: number): Notified {
  if ((d.feed.latestRevision ?? 0) < rev) return 'NOT_YET';
  if (d.deliveries.dead > 0) return 'DEAD';
  if (d.deliveries.pending > 0) return 'RETRYING';
  return 'DELIVERED';
}

/* ------------------------------------------------------------------ rebuild */
export interface DropOutcome {
  examId?: string;
  deletedMerit: number;
  deletedSelections: number;
  revisions: number[];
}
export interface RebuildItem {
  revision: number;
  status: string;
  expectedDigest: string | null;
  rebuiltDigest: string | null;
  ledgerDigest: string | null;
  match: boolean;
  restored: boolean;
  rows?: number;
  note?: string;
}
export interface RebuildOutcome {
  revisions: RebuildItem[];
  allMatch: boolean;
  replayedEvents: number;
  ledgerPages?: number;
}

/* ------------------------------------------------------------------ the gate, in plain words */
export type GateKey = 'key' | 'scoring' | 'scanning' | 'norm' | 'marks' | 'other';
export const GATE_OF: Record<string, GateKey> = {
  NO_FINAL_KEY: 'key',
  FINAL_KEY_NOT_LATEST: 'key',
  KEY_STATE_MISMATCH: 'key',
  PENDING_SCORING: 'scoring',
  RESCORE_RUNNING: 'scoring',
  SCORING_UNREACHABLE: 'scoring',
  SCORING_COVERAGE_INVALID: 'scoring',
  SCANNING_INCOMPLETE: 'scanning',
  SCANNING_UNREACHABLE: 'scanning',
  SCANNING_COVERAGE_INVALID: 'scanning',
  NO_NORM_RUN: 'norm',
  NORM_RUN_NOT_LATEST: 'norm',
  NORM_RUN_NOT_DONE: 'norm',
  NORM_RUN_NOT_FINAL: 'norm',
  NORM_RUN_WRONG_KEY: 'norm',
  NORM_RUN_STALE: 'norm',
  NORM_RUN_NOT_RECEIVED: 'norm',
  NORM_RUN_MISMATCH: 'norm',
  NO_MARKS: 'marks',
  MARKS_INCOMPLETE: 'marks',
  CANDIDATES_MISSING: 'marks',
  ROLL_MISMATCH: 'marks',
};

/** the pipeline sends blockers both as objects and as "CODE: message" lines; objects win */
export function blockersOf(p: Pipeline | undefined): Blocker[] {
  if (!p) return [];
  if (p.preflight.blockerDetails?.length) return p.preflight.blockerDetails;
  return p.preflight.blockers.map((line) => {
    const i = line.indexOf(': ');
    return i > 0 ? { code: line.slice(0, i), message: line.slice(i + 2) } : { code: 'BLOCKED', message: line };
  });
}

/** a raw identifier that slipped into a server sentence is replaced by words */
export const scrub = (s: string): string =>
  s
    .replace(/^[A-Z][A-Z_]+: /, '')
    .replace(/\b(normalisation )?run [0-9a-f]{8}-[0-9a-f-]{20,}/gi, 'the normalisation run')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'it');

const n0 = (n: unknown): string => (typeof n === 'number' ? n.toLocaleString('en-IN') : '');
const dget = <T,>(b: Blocker, k: string): T | undefined => (b.detail as Record<string, T> | undefined)?.[k];

/** each reason the gate can give, in a sentence a clerk can act on; the server's own wording is used only for a reason this desk has no sentence for */
export function plainBlocker(b: Blocker): string {
  switch (b.code) {
    case 'NO_FINAL_KEY':
      return 'No answer key has been finalised.';
    case 'FINAL_KEY_NOT_LATEST':
      return `Version ${dget<number>(b, 'finalKeyVersion') ?? '?'} is final but version ${dget<number>(b, 'latestKeyVersion') ?? '?'} is newer.`;
    case 'PENDING_SCORING':
      return `${n0(dget<number>(b, 'pendingScoring')) || 'Some'} sheets are not yet scored against the latest key.`;
    case 'RESCORE_RUNNING':
      return 'Re-scoring is still running.';
    case 'SCORING_UNREACHABLE':
      return 'The scoring figures could not be read, so the gate stays closed.';
    case 'SCANNING_UNREACHABLE':
      return 'The scanning figures could not be read, so the gate stays closed.';
    case 'SCANNING_INCOMPLETE':
      return 'Scanning is not complete.';
    case 'NO_NORM_RUN':
      return 'No final normalisation has been run.';
    case 'NORM_RUN_NOT_LATEST':
      return 'A newer final normalisation exists.';
    case 'NORM_RUN_NOT_DONE':
      return 'The final normalisation has not finished.';
    case 'NORM_RUN_NOT_FINAL':
      return 'The latest normalisation is a provisional one, which cannot be published.';
    case 'NORM_RUN_WRONG_KEY':
      return `It used key version ${dget<number>(b, 'runKeyVersion') ?? '?'}, not the final version ${dget<number>(b, 'finalKeyVersion') ?? '?'}.`;
    case 'NORM_RUN_STALE':
      return 'It no longer matches the sheets scored now or the latest normalisation specification.';
    case 'NORM_RUN_NOT_RECEIVED':
    case 'NORM_RUN_MISMATCH':
      return 'The result list has not yet received everything from that normalisation.';
    case 'NO_MARKS':
      return 'The normalisation covers no candidates.';
    case 'MARKS_INCOMPLETE': {
      const got = dget<number>(b, 'received');
      const want = dget<number>(b, 'expected');
      return got !== undefined && want !== undefined ? `${n0(got)} of ${n0(want)} marks have arrived.` : 'Not every mark has arrived yet.';
    }
    case 'CANDIDATES_MISSING':
      return `Application details are missing for ${n0(dget<number>(b, 'count')) || 'some'} marked candidates.`;
    case 'ROLL_MISMATCH':
      return 'Some candidates have a different roll number in their marks and in their application.';
    default:
      return scrub(b.message);
  }
}

/** 1, 2, 3 ... in the order the runs were started: a run is "Run 3", never an identifier */
export function runNumbers<T extends { normRunId: string; createdAt?: string | null; completedAt?: string | null }>(runs: T[] | undefined): Map<string, number> {
  const order = [...(runs ?? [])].sort((a, b) => Date.parse(a.createdAt ?? a.completedAt ?? '') - Date.parse(b.createdAt ?? b.completedAt ?? '') || a.normRunId.localeCompare(b.normRunId));
  return new Map(order.map((r, i) => [r.normRunId, i + 1]));
}

/** a datetime-local value for `ms` (IST) rounded up to the next whole minute */
export const nextMinute = (ms: number): number => Math.ceil(ms / 60_000) * 60_000;
