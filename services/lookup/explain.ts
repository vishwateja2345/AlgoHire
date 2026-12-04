import { positionOf, reasonText } from './cardstatus';
import type { CardRowView, RunView } from './cardstatus';

/** A timeline row as the read side sees it. */
export interface TimelineRow {
  at: string;
  kind: string;
  title: string;
  detail: Record<string, any>;
  traceId?: string;
}

const placeOf = (d: any): string => `${d.centre?.name ?? 'the centre'}${d.centre?.district ? `, ${d.centre.district}` : ''} (${d.shift?.label ?? 'shift'}, seat ${d.seatNo})`;
const SHORT: Record<string, string> = { SEAT_CHANGED: 'seat changed', PHOTO_UPDATED: 'photo updated', WITHDRAWN: 'application withdrawn', REISSUED: 're-issued' };

/**
 * "Admit card v2 issued – seat moved from X to Y": derived from the candidate's own entries at READ time, so the wording is
 * right whatever order the underlying events were projected in.
 */
export function enrichTimeline(rows: readonly TimelineRow[]): TimelineRow[] {
  const issued = rows.filter((r) => r.kind === 'CARD_ISSUED').sort((a, b) => a.detail.version - b.detail.version);
  const invalidation = new Map<number, string>();
  for (const r of rows) if (r.kind === 'CARD_INVALIDATED') invalidation.set(r.detail.version, r.detail.reason);
  const rewritten = new Map<TimelineRow, string>();
  issued.forEach((cur, i) => {
    const prev = issued[i - 1];
    if (!prev) return;
    const moved = prev.detail.centre?.name !== cur.detail.centre?.name || prev.detail.seatNo !== cur.detail.seatNo || prev.detail.shift?.label !== cur.detail.shift?.label;
    const reason = invalidation.get(prev.detail.version);
    const why = moved ? `seat moved from ${placeOf(prev.detail)} to ${placeOf(cur.detail)}` : reason ? (SHORT[reason] ?? reason.toLowerCase()) : null;
    if (why) rewritten.set(cur, `Admit card v${cur.detail.version} issued – ${why}`);
  });
  return rows.map((r) => (rewritten.has(r) ? { ...r, title: rewritten.get(r)! } : r));
}

export interface VersionView {
  version: number;
  status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN';
  reason: string | null;
  invalidatedAtMs: number | null;
  centreName: string | null;
  seatNo: number | null;
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
// helpdesk-facing wording (the candidate-facing phrases in cardstatus.ts address "you")
const NEUTRAL: Record<string, string> = { SEAT_CHANGED: 'seat or centre changed', PHOTO_UPDATED: 'photo updated', WITHDRAWN: 'application withdrawn', REISSUED: 're-issued' };
const neutral = (r: string | null): string => (r ? (NEUTRAL[r] ?? r.toLowerCase()) : 'a newer card exists');

/** Plain-language answer to "where is my admit card", for the helpdesk. */
export function explainCard(current: CardRowView | null, versions: readonly VersionView[], run: RunView | null): string {
  if (!current) return 'No admit card has been generated for this roll number yet, and the candidate is not in any card run.';
  const older = [...versions].filter((v) => v.version < current.version).sort((a, b) => a.version - b.version);
  const history = older.length
    ? ` Earlier version${older.length > 1 ? 's' : ''}: ${older.map((v) => `v${v.version} ${v.status === 'WITHDRAWN' ? 'withdrawn' : 'was replaced'}${v.invalidatedAtMs !== null ? ` on ${day(v.invalidatedAtMs)}` : ''} (${neutral(v.reason)}${v.centreName ? `, was at ${v.centreName}${v.seatNo !== null ? ` seat ${v.seatNo}` : ''}` : ''})`).join('; ')}.`
    : '';
  switch (current.state) {
    case 'ISSUED': {
      const where = current.centre ? `${current.centre.name}${current.centre.district ? `, ${current.centre.district}` : ''}` : 'the allotted centre';
      const when = current.shift ? `${current.shift.label}${current.shift.date ? ` on ${current.shift.date} at ${current.shift.startTime}` : ''}` : 'the allotted shift';
      return `Admit card v${current.version} is ready and valid: ${where}, ${when}${current.seatNo !== null ? `, seat ${current.seatNo}` : ''}. The candidate can download it now.${history}`;
    }
    case 'REPLACED': {
      const pos = current.ordinal !== null && current.queuedAtMs !== null && current.invalidatedAtMs !== null && current.queuedAtMs >= current.invalidatedAtMs ? positionOf(current.ordinal, run) : null;
      return `Admit card v${current.version} is no longer valid because ${reasonText(current.reason)}; a replacement is being generated${pos ? ` (about ${pos.aheadOfYou} cards ahead, roughly ${Math.ceil(pos.etaSeconds / 60)} min)` : ''}. The candidate must not use the old card.${history}`;
    }
    case 'WITHDRAWN':
      return `The application was withdrawn, so admit card v${current.version} was cancelled${current.invalidatedAtMs !== null ? ` on ${day(current.invalidatedAtMs)}` : ''}.${history}`;
    case 'QUEUED': {
      if (current.ordinal === null) return 'The admit card is queued for generation; no queue position has been reported yet.';
      const pos = positionOf(current.ordinal, run);
      return pos.aheadOfYou === 0
        ? 'The admit card is being generated right now and should be ready in a moment.'
        : `The admit card is queued for generation: position ${pos.ordinal} in the run, about ${pos.aheadOfYou} cards ahead, roughly ${Math.ceil(pos.etaSeconds / 60)} min at the current rate.`;
    }
  }
}
