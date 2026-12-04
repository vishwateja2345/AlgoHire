import type { Explain, ResultRow } from '@ph/contracts';
import type { GateRevision } from './gate';

type Selection = ResultRow['selection'];
type Change = ResultRow['change'];

/** The public, precomputed form of one result row (what is stored in result_rows.doc). Never carries the sheet image key. */
export interface ResultDoc {
  name: string;
  shift: number;
  rank: number;
  position: number;
  marks: { rawX100: number; correct: number; wrong: number; blank: number; normalisedX100: number; shift: number };
  keyVersion: number;
  specVersion: number;
  selection: Selection;
  change: Change;
  explain: Explain | null;
  /** a sheet exists for this row; only this marker is ever exposed, never the image */
  sheet: boolean;
}

export function publicDocOf(row: ResultRow): ResultDoc {
  return {
    name: row.name,
    shift: row.shift,
    rank: row.rank,
    position: row.position,
    marks: { rawX100: row.rawX100, correct: row.correct, wrong: row.wrong, blank: row.blank, normalisedX100: row.normalisedX100, shift: row.shift },
    keyVersion: row.keyVersion,
    specVersion: row.specVersion,
    selection: row.selection,
    change: row.change,
    explain: row.explain,
    sheet: row.imageKey.length > 0,
  };
}

export interface LookupBody {
  rollNo: string;
  name: string;
  revision: number;
  publishedAt: string;
  kind: string | null;
  keyVersion: number;
  specVersion: number;
  marks: ResultDoc['marks'];
  rank: number;
  selection: Selection;
  /** every visible revision, oldest first (the last entry is the current one) */
  revisions: Array<{
    revision: number;
    publishedAt: string;
    kind: string | null;
    reason: string | null;
    normalisedX100: number;
    rank: number;
    selection: Selection;
    change: Change;
  }>;
  explain: Explain | null;
  sheet: { available: boolean };
}

export interface VisibleEntry {
  rev: GateRevision;
  doc: ResultDoc;
}

/**
 * The candidate's document = the highest visible revision, plus the history of the earlier visible ones, each with its
 * own reason, marks, rank and per-candidate change. `publishedAt` is the instant the revision became visible (its
 * announced minute), so it does not depend on the informational result.published event having arrived.
 */
export function buildLookupBody(rollNo: string, entries: readonly VisibleEntry[]): LookupBody {
  const sorted = [...entries].sort((a, b) => a.rev.revision - b.rev.revision);
  const top = sorted[sorted.length - 1]!;
  const at = (r: GateRevision) => new Date(r.publishAtMs!).toISOString();
  return {
    rollNo,
    name: top.doc.name,
    revision: top.rev.revision,
    publishedAt: at(top.rev),
    kind: top.rev.kind,
    keyVersion: top.doc.keyVersion,
    specVersion: top.doc.specVersion,
    marks: top.doc.marks,
    rank: top.doc.rank,
    selection: top.doc.selection,
    revisions: sorted.map((e) => ({
      revision: e.rev.revision,
      publishedAt: at(e.rev),
      kind: e.rev.kind,
      reason: e.rev.reason,
      normalisedX100: e.doc.marks.normalisedX100,
      rank: e.doc.rank,
      selection: e.doc.selection,
      change: e.doc.change,
    })),
    explain: top.doc.explain,
    sheet: { available: top.doc.sheet },
  };
}

/** Plain-language "why did my marks change" for the helpdesk, from the visible documents only. */
export function explainMarksChange(entries: readonly VisibleEntry[]): string | null {
  const sorted = [...entries].sort((a, b) => a.rev.revision - b.rev.revision);
  if (sorted.length === 0) return null;
  const fmt = (x100: number) => (x100 / 100).toFixed(2);
  const top = sorted[sorted.length - 1]!;
  if (sorted.length === 1) {
    return `Result revision ${top.rev.revision} (${(top.rev.kind ?? 'INITIAL').toLowerCase()}) is the only published result: normalised marks ${fmt(top.doc.marks.normalisedX100)}, rank ${top.doc.rank}. Marks have not changed since publication.`;
  }
  const prev = sorted[sorted.length - 2]!;
  const delta = top.doc.marks.normalisedX100 - prev.doc.marks.normalisedX100;
  const parts = [
    `Result revision ${prev.rev.revision} showed normalised marks ${fmt(prev.doc.marks.normalisedX100)} (rank ${prev.doc.rank}); revision ${top.rev.revision} shows ${fmt(top.doc.marks.normalisedX100)} (rank ${top.doc.rank}), a change of ${delta >= 0 ? '+' : ''}${fmt(delta)}.`,
    `Reason recorded for revision ${top.rev.revision}: ${top.rev.reason ?? 'not recorded'}.`,
  ];
  const ex = top.doc.explain;
  if (ex && ex.reasons.length > 0) {
    const qs = ex.reasons.map((r) => `Q${r.q} (${r.kind.toLowerCase().replace('_', ' ')}: ${r.before} -> ${r.after}, your answer ${r.yourAnswer || 'blank'}, ${r.deltaX100 >= 0 ? '+' : ''}${fmt(r.deltaX100)})`);
    parts.push(`Answer-key changes that affected this candidate: ${qs.join('; ')}.`);
  }
  if (ex?.normalisation) parts.push(`Shift ${ex.normalisation.shift} normalisation parameters were also updated (shift mean ${ex.normalisation.prevShiftMean.toFixed(2)} -> ${ex.normalisation.shiftMean.toFixed(2)}).`);
  return parts.join(' ');
}
