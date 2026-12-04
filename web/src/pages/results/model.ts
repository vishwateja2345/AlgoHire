/* Shapes and arithmetic of the result experience.
   The API speaks in hundredths of a mark. Nothing in here invents a number: whatever cannot be derived from a response is left
   undefined and the caller hides the widget that needed it. */
import { fmtCount, fmtDay, fmtDelta, fmtHm } from '../../lib/format';

/** "Fri 12 Jun 2026, 10:00 IST": the one way every date on the result pages is written */
export const fmtWhen = (x: string | number | Date | null | undefined): string => (x === null || x === undefined || x === '' ? '—' : `${fmtDay(x)}, ${fmtHm(x)} IST`);

/* ------------------------------------------------------------------ the candidate's document (lookup / results/me) */
export interface Selection {
  deptId: string;
  postId: string;
  postTitle: string;
}
export interface RevisionChange {
  prevRevision: number;
  prevRank: number | null;
  prevNormalisedX100: number | null;
  prevSelection: Selection | null;
}
export interface ExplainReason {
  q: number;
  kind: 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED' | string;
  before: string;
  after: string;
  yourAnswer: string;
  deltaX100: number;
}
/** Means and SDs here are in MARKS (e.g. 74.2), not hundredths. */
export interface NormChange {
  shift: number;
  prevShiftMean: number;
  prevShiftSd: number;
  shiftMean: number;
  shiftSd: number;
  prevOverallMean: number;
  prevOverallSd: number;
  overallMean: number;
  overallSd: number;
}
export interface Explain {
  prev: { keyVersion: number; specVersion: number; rawX100: number; normalisedX100: number };
  rawDeltaX100: number;
  normalisedDeltaX100: number;
  reasons: ExplainReason[];
  normalisation: NormChange | null;
}
export interface RevisionEntry {
  revision: number;
  publishedAt: string;
  kind: string | null;
  reason: string | null;
  normalisedX100: number;
  rank: number;
  selection: Selection | null;
  change: RevisionChange | null;
}
export interface Marks {
  rawX100: number;
  correct: number;
  wrong: number;
  blank: number;
  normalisedX100: number;
  shift: number;
}
export interface ResultDoc {
  rollNo: string;
  name: string;
  revision: number;
  publishedAt: string;
  kind: string | null;
  keyVersion: number;
  specVersion: number;
  marks: Marks;
  rank: number;
  selection: Selection | null;
  revisions: RevisionEntry[];
  explain: Explain | null;
  sheet: { available: boolean };
}

const n0 = (x: unknown, d = 0): number => (typeof x === 'number' && Number.isFinite(x) ? x : d);
const s0 = (x: unknown): string => (typeof x === 'string' ? x : '');
const sel = (x: any): Selection | null => (x && typeof x === 'object' && typeof x.postId === 'string' ? { deptId: s0(x.deptId), postId: x.postId, postTitle: s0(x.postTitle) } : null);

/** The server's document with safe defaults, revisions oldest first (the real API sends them that way; a mock might not). */
export function normaliseDoc(raw: any): ResultDoc {
  const m = raw?.marks ?? {};
  const revisions: RevisionEntry[] = (Array.isArray(raw?.revisions) ? raw.revisions : [])
    .map((r: any) => ({
      revision: n0(r.revision),
      publishedAt: s0(r.publishedAt),
      kind: typeof r.kind === 'string' ? r.kind : null,
      reason: typeof r.reason === 'string' && r.reason ? r.reason : null,
      normalisedX100: n0(r.normalisedX100),
      rank: n0(r.rank),
      selection: sel(r.selection),
      change: r.change && typeof r.change === 'object' ? { prevRevision: n0(r.change.prevRevision), prevRank: typeof r.change.prevRank === 'number' ? r.change.prevRank : null, prevNormalisedX100: typeof r.change.prevNormalisedX100 === 'number' ? r.change.prevNormalisedX100 : null, prevSelection: sel(r.change.prevSelection) } : null,
    }))
    .sort((a: RevisionEntry, b: RevisionEntry) => a.revision - b.revision);
  const ex = raw?.explain;
  const explain: Explain | null =
    ex && typeof ex === 'object'
      ? {
          prev: { keyVersion: n0(ex.prev?.keyVersion), specVersion: n0(ex.prev?.specVersion), rawX100: n0(ex.prev?.rawX100), normalisedX100: n0(ex.prev?.normalisedX100) },
          rawDeltaX100: n0(ex.rawDeltaX100),
          normalisedDeltaX100: n0(ex.normalisedDeltaX100),
          reasons: (Array.isArray(ex.reasons) ? ex.reasons : []).map((r: any) => ({ q: n0(r.q), kind: s0(r.kind), before: s0(r.before), after: s0(r.after), yourAnswer: s0(r.yourAnswer), deltaX100: n0(r.deltaX100) })).sort((a: ExplainReason, b: ExplainReason) => a.q - b.q),
          normalisation: ex.normalisation && typeof ex.normalisation === 'object' ? (ex.normalisation as NormChange) : null,
        }
      : null;
  return {
    rollNo: s0(raw?.rollNo),
    name: s0(raw?.name),
    revision: n0(raw?.revision, 1),
    publishedAt: s0(raw?.publishedAt),
    kind: typeof raw?.kind === 'string' ? raw.kind : null,
    keyVersion: n0(raw?.keyVersion),
    specVersion: n0(raw?.specVersion),
    marks: { rawX100: n0(m.rawX100), correct: n0(m.correct), wrong: n0(m.wrong), blank: n0(m.blank), normalisedX100: n0(m.normalisedX100), shift: n0(m.shift) },
    rank: n0(raw?.rank),
    selection: sel(raw?.selection),
    revisions,
    explain,
    sheet: { available: !!raw?.sheet?.available },
  };
}

/** "Result Notification" for the first revision, "Supplementary Result Notification No. n" for corrections. */
export const revisionTitle = (rev: number, kind?: string | null): string => (rev <= 1 || kind === 'INITIAL' ? 'Result Notification' : `Supplementary Result Notification No. ${rev - 1}`);
export const docRef = (shortName: string, revision: number, roll: string): string => `${shortName}/${revision}/${roll}`;

/* ------------------------------------------------------------------ public statistics (GET /results/stats), optional */
export interface Moments {
  mean?: number | null;
  sd?: number | null;
  meanMarks?: number | null;
  sdMarks?: number | null;
}
export interface Bucket {
  from: number;
  to: number;
  count: number;
}
export interface Cutoff {
  deptId: string;
  postId: string;
  postTitle: string;
  selected: number;
  lastSelectedRank: number;
  lastSelectedNormalisedX100: number;
}
export interface ResultStats {
  revision: number;
  publishedAt?: string;
  candidates: number;
  mean?: number | null;
  sd?: number | null;
  max?: number | null;
  min?: number | null;
  histogram: Bucket[];
  /** RAW marks per shift: the inputs of the normalisation formula */
  shifts: Array<{ shift: number; n: number } & Moments>;
  /** RAW marks over everyone */
  overall: Moments;
  cutoffs: Cutoff[];
}

/** Everything in the statistics is hundredths of a mark. Returns null when the body is not usable, so the page just hides the widgets. */
export function normaliseStats(raw: any): ResultStats | null {
  if (!raw || typeof raw !== 'object' || typeof raw.candidates !== 'number' || raw.candidates <= 0) return null;
  const histogram: Bucket[] = (Array.isArray(raw.histogram) ? raw.histogram : [])
    .filter((b: any) => b && Number.isFinite(b.from) && Number.isFinite(b.to) && Number.isFinite(b.count))
    .map((b: any) => ({ from: b.from, to: b.to, count: b.count }))
    .sort((a: Bucket, b: Bucket) => a.from - b.from);
  return {
    revision: n0(raw.revision),
    publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : undefined,
    candidates: raw.candidates,
    mean: raw.mean ?? null,
    sd: raw.sd ?? null,
    max: raw.max ?? null,
    min: raw.min ?? null,
    histogram,
    shifts: (Array.isArray(raw.shifts) ? raw.shifts : []).filter((s: any) => s && Number.isFinite(s.shift)),
    overall: raw.overall && typeof raw.overall === 'object' ? raw.overall : {},
    cutoffs: (Array.isArray(raw.cutoffs) ? raw.cutoffs : [])
      .filter((c: any) => c && typeof c.postId === 'string' && Number.isFinite(c.lastSelectedRank) && Number.isFinite(c.lastSelectedNormalisedX100))
      .map((c: any) => ({ deptId: s0(c.deptId), postId: c.postId, postTitle: s0(c.postTitle), selected: n0(c.selected), lastSelectedRank: c.lastSelectedRank, lastSelectedNormalisedX100: c.lastSelectedNormalisedX100 })),
  };
}

/** mean or SD of a Moments block, in marks */
const inMarks = (m: Moments | undefined, k: 'mean' | 'sd'): number | null => {
  if (!m) return null;
  const x100 = m[k];
  if (typeof x100 === 'number') return x100 / 100;
  const marks = k === 'mean' ? m.meanMarks : m.sdMarks;
  return typeof marks === 'number' ? marks : null;
};

/* ------------------------------------------------------------------ the marks ledger */
export interface LedgerLine {
  key: 'correct' | 'wrong' | 'blank' | 'dropped' | 'other';
  label: string;
  count: number | null;
  eachX100: number | null;
  totalX100: number;
}
export interface Ledger {
  lines: LedgerLine[];
  questions: number;
  bonus: number;
}

/**
 * The raw marks, line by line. Marking is +1 / −0.25 / 0, and a question the Board drops is credited to everybody. The result
 * document carries correct / wrong / blank but not the dropped count, so it is recovered from the arithmetic (raw − correct×1 + wrong×0.25);
 * the authenticated view passes the exact `bonus` from the scoring service instead. Anything that does not fit goes on an honest "other" line.
 */
export function ledgerOf(m: Marks, bonusHint?: number | null): Ledger {
  const base = m.correct * 100 - m.wrong * 25;
  const rest = m.rawX100 - base;
  let bonus = 0;
  let other = 0;
  if (typeof bonusHint === 'number' && bonusHint * 100 === rest) bonus = bonusHint;
  else if (rest >= 0 && rest % 100 === 0) bonus = rest / 100;
  else other = rest;
  const lines: LedgerLine[] = [
    { key: 'correct', label: 'Correct answers', count: m.correct, eachX100: 100, totalX100: m.correct * 100 },
    { key: 'wrong', label: 'Wrong answers', count: m.wrong, eachX100: -25, totalX100: m.wrong * -25 },
    { key: 'blank', label: 'Not attempted (blank or more than one option marked)', count: m.blank, eachX100: 0, totalX100: 0 },
  ];
  if (bonus > 0) lines.push({ key: 'dropped', label: 'Dropped questions, credited to every candidate', count: bonus, eachX100: 100, totalX100: bonus * 100 });
  if (other !== 0) lines.push({ key: 'other', label: 'Other credit recorded by the Board', count: null, eachX100: null, totalX100: other });
  return { lines, questions: m.correct + m.wrong + m.blank + bonus, bonus };
}

/* ------------------------------------------------------------------ rank, percentile */
/** share of candidates ranked below this one; null when N is unknown or inconsistent with the rank */
export function percentileOf(rank: number, n: number | null | undefined): number | null {
  if (!n || n <= 0 || rank < 1 || rank > n) return null;
  return (n - rank) / n;
}
/** one decimal, rounded DOWN so that nobody is told they beat 100% of candidates unless they are first */
export const fmtPercentile = (p: number): string => `${(Math.floor(p * 1000 + 1e-9) / 10).toFixed(1)}%`;

/* ------------------------------------------------------------------ normalisation, with the candidate's own numbers */
export interface NormInputs {
  shift: number;
  shiftMean: number;
  shiftSd: number;
  overallMean: number;
  overallSd: number;
  source: 'stats' | 'explain';
}

/**
 * Parameters of (raw − shift mean) ÷ shift SD × overall SD + overall mean, in marks. From the public statistics when they describe this very
 * revision; otherwise from the explanation of a corrected result (which carries the current parameters); otherwise nothing.
 */
export function normInputs(doc: ResultDoc, stats: ResultStats | null): NormInputs | null {
  const shift = doc.marks.shift;
  if (stats && stats.revision === doc.revision) {
    const s = stats.shifts.find((x) => x.shift === shift);
    const sm = inMarks(s, 'mean');
    const ss = inMarks(s, 'sd');
    const om = inMarks(stats.overall, 'mean');
    const os = inMarks(stats.overall, 'sd');
    if (sm !== null && ss !== null && om !== null && os !== null && ss > 0) return { shift, shiftMean: sm, shiftSd: ss, overallMean: om, overallSd: os, source: 'stats' };
  }
  const n = doc.explain?.normalisation;
  if (n && n.shift === shift && n.shiftSd > 0) return { shift, shiftMean: n.shiftMean, shiftSd: n.shiftSd, overallMean: n.overallMean, overallSd: n.overallSd, source: 'explain' };
  return null;
}
export const applyNorm = (rawMarks: number, p: NormInputs): number => ((rawMarks - p.shiftMean) / p.shiftSd) * p.overallSd + p.overallMean;

/* ------------------------------------------------------------------ revision history chips */
export interface Chip {
  tone: 'ok' | 'bad' | 'warn' | 'info';
  text: string;
}
/** What this revision did to the candidate, against the revision before it. The first revision has no chips. */
export function chipsOf(e: RevisionEntry): Chip[] {
  const c = e.change;
  if (!c) return [];
  const out: Chip[] = [];
  if (c.prevNormalisedX100 !== null) {
    const d = e.normalisedX100 - c.prevNormalisedX100;
    out.push(d === 0 ? { tone: 'info', text: 'Marks unchanged' } : { tone: d > 0 ? 'ok' : 'warn', text: `Marks ${fmtDelta(d)}` });
  }
  if (c.prevRank !== null) {
    const r = c.prevRank - e.rank;
    out.push(r === 0 ? { tone: 'info', text: 'Rank unchanged' } : { tone: r > 0 ? 'ok' : 'warn', text: `Rank ${r > 0 ? 'up' : 'down'} ${fmtCount(Math.abs(r))}` });
  }
  const a = c.prevSelection;
  const b = e.selection;
  if (!a && b) out.push({ tone: 'ok', text: 'Selection gained' });
  else if (a && !b) out.push({ tone: 'bad', text: 'Selection lost' });
  else if (a && b) out.push(a.postId === b.postId ? { tone: 'info', text: 'Selection unchanged' } : { tone: 'info', text: 'Post changed' });
  return out;
}

/* ------------------------------------------------------------------ cut-offs and the histogram */
export interface CutoffView {
  cutoff: Cutoff;
  /** places between the candidate's rank and the last selected rank (positive: inside) */
  rankGap: number;
  /** marks between the candidate's normalised marks and the last selected marks, in hundredths (positive: above) */
  marksGapX100: number;
  inside: boolean;
}
export function cutoffView(postId: string | null | undefined, stats: ResultStats | null, rank: number, normX100: number): CutoffView | null {
  const cutoff = postId ? stats?.cutoffs.find((c) => c.postId === postId) : undefined;
  if (!cutoff) return null;
  const rankGap = cutoff.lastSelectedRank - rank;
  return { cutoff, rankGap, marksGapX100: normX100 - cutoff.lastSelectedNormalisedX100, inside: rankGap >= 0 };
}

/** index of the bucket holding these marks (the last bucket also holds its own upper edge), or -1 */
export function bucketIndex(hist: readonly Bucket[], x100: number): number {
  for (let i = 0; i < hist.length; i++) if (x100 >= hist[i]!.from && x100 < hist[i]!.to) return i;
  const last = hist[hist.length - 1];
  return last && x100 === last.to ? hist.length - 1 : -1;
}

/* ------------------------------------------------------------------ explanation text */
export const yourAnswerText = (a: string): string => (a === '-' || a === '' ? 'Left blank' : a === '*' ? 'More than one option marked' : `Marked ${a}`);
export function reasonText(r: ExplainReason): string {
  if (r.kind === 'DROPPED') return `Question dropped (key was ${r.before === '!' ? 'already dropped' : r.before}); every candidate is credited`;
  if (r.kind === 'ALTERNATE_ACCEPTED') return `Another answer is now accepted (key ${r.before} → ${r.after})`;
  return `Key changed ${r.before === '!' ? 'from dropped' : r.before} → ${r.after}`;
}

/* ------------------------------------------------------------------ "has this reveal played in this browser session?" */
const memKey = (exam: string, roll: string, rev: number, what: 'reveal' | 'confetti'): string => `ph.reveal.${exam}.${roll}.${rev}.${what}`;
export function playedBefore(exam: string, roll: string, rev: number, what: 'reveal' | 'confetti'): boolean {
  try {
    return sessionStorage.getItem(memKey(exam, roll, rev, what)) === '1';
  } catch {
    return false;
  }
}
export function rememberPlayed(exam: string, roll: string, rev: number, what: 'reveal' | 'confetti'): void {
  try {
    sessionStorage.setItem(memKey(exam, roll, rev, what), '1');
  } catch {
    /* storage blocked: the sequence may play again, which is harmless */
  }
}
