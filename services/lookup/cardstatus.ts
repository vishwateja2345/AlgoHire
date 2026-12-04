import type { CardReason, CardState } from './cardstate';

/** What the status builders need from cards_current (+ the run the candidate is queued in). */
export interface CardRowView {
  state: CardState;
  version: number;
  token: string | null;
  ordinal: number | null;
  runId: string | null;
  queuedAtMs: number | null;
  centre: { id?: string; name: string; district: string; address?: string } | null;
  shift: { id?: number; label: string; date: string; startTime: string; endTime?: string } | null;
  seatNo: number | null;
  accommodations: { groundFloor: boolean; scribe: boolean } | null;
  issuedAtMs: number | null;
  invalidatedAtMs: number | null;
  reason: CardReason | null;
}
export interface RunView {
  total: number;
  done: number;
  failed: number;
  ratePerSec: number;
  state: 'RUNNING' | 'COMPLETED';
}

export type CardApiState = 'NOT_RELEASED' | 'QUEUED' | 'GENERATING' | 'READY' | 'REPLACED';
export interface CardStatusBody {
  state: CardApiState;
  version?: number;
  token?: string;
  position?: { ordinal: number; aheadOfYou: number; runDone: number; runTotal: number; etaSeconds: number };
  downloadUrl?: string;
  centre?: CardRowView['centre'];
  shift?: CardRowView['shift'];
  seatNo?: number;
  accommodations?: CardRowView['accommodations'];
  issuedAt?: string;
  reason?: string;
  message?: string;
}

const REASON_TEXT: Record<string, string> = {
  SEAT_CHANGED: 'your seat or centre changed',
  PHOTO_UPDATED: 'your photo was updated',
  WITHDRAWN: 'the application was withdrawn',
  REISSUED: 'it was re-issued',
};
export const reasonText = (r: string | null | undefined): string => (r ? (REASON_TEXT[r] ?? r.toLowerCase()) : 'a newer card exists');

/** "Where is mine": aheadOfYou ~ max(0, ordinal - runDone), eta = ceil(aheadOfYou / max(ratePerSec, 1)). */
export function positionOf(ordinal: number, run: RunView | null): NonNullable<CardStatusBody['position']> {
  const runDone = run?.done ?? 0;
  const aheadOfYou = Math.max(0, ordinal - runDone);
  return { ordinal, aheadOfYou, runDone, runTotal: run?.total ?? 0, etaSeconds: Math.ceil(aheadOfYou / Math.max(run?.ratePerSec ?? 0, 1)) };
}

/**
 * Full and owner views include the seat. The signed-in owner also receives the issued card's verification token.
 */
export function buildCardStatus(examId: string, row: CardRowView | null, run: RunView | null, level: 'owner' | 'full' | 'public'): CardStatusBody {
  if (!row) return { state: 'NOT_RELEASED', message: 'Admit cards have not been released for this roll number yet.' };
  const issuedAt = row.issuedAtMs !== null ? new Date(row.issuedAtMs).toISOString() : undefined;
  switch (row.state) {
    case 'ISSUED': {
      const body: CardStatusBody = { state: 'READY', version: row.version, message: 'Your admit card is ready.' };
      if (level !== 'public') {
        body.downloadUrl = `/api/v1/exams/${examId}/cards/me/download`;
        if (row.centre) body.centre = row.centre;
        if (row.shift) body.shift = row.shift;
        if (row.seatNo !== null) body.seatNo = row.seatNo;
        if (row.accommodations) body.accommodations = row.accommodations;
      }
      if (level === 'owner' && row.token) body.token = row.token;
      if (issuedAt) body.issuedAt = issuedAt;
      return body;
    }
    case 'WITHDRAWN':
      return { state: 'NOT_RELEASED', reason: 'APPLICATION_WITHDRAWN', message: 'The application was withdrawn, so the admit card has been cancelled.' };
    case 'REPLACED': {
      const body: CardStatusBody = {
        state: 'REPLACED',
        version: row.version,
        reason: row.reason ?? undefined,
        message: `Your previous admit card (v${row.version}) is no longer valid because ${reasonText(row.reason)}. A new card is being generated; do not use the old one.`,
      };
      const queuedAfterInvalidation = row.queuedAtMs !== null && row.invalidatedAtMs !== null && row.queuedAtMs >= row.invalidatedAtMs;
      if (row.ordinal !== null && queuedAfterInvalidation) body.position = positionOf(row.ordinal, run);
      return body;
    }
    case 'QUEUED': {
      if (row.ordinal === null) return { state: 'QUEUED', message: 'Your admit card is waiting to be generated.' };
      const position = positionOf(row.ordinal, run);
      // the run has already got past this candidate's slot: the card is being finished, not waiting
      const generating = run !== null && position.aheadOfYou === 0;
      return { state: generating ? 'GENERATING' : 'QUEUED', position, message: generating ? 'Your admit card is being generated.' : 'Your admit card is waiting to be generated.' };
    }
  }
}

/** Row of card_versions as the verify endpoint needs it. */
export interface VerifyRow {
  version: number;
  status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN';
  issuedAtMs: number | null;
  invalidatedAtMs: number | null;
  supersededAtMs: number | null;
  reason: string | null;
  centreName: string | null;
  district: string | null;
  shiftLabel: string | null;
  shiftDate: string | null;
  shiftStart: string | null;
}
export interface VerifyBody {
  valid: boolean;
  status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN';
  cardVersion?: number;
  examName?: string;
  centre?: { name: string; district: string };
  shift?: { label: string; date: string; startTime: string };
  issuedAt?: string;
  invalidatedAt?: string;
  reason?: string;
}

/** Same body for a bad signature and for a genuine token nobody has projected yet: nothing to learn from probing. */
export const UNKNOWN_TOKEN: VerifyBody = { valid: false, status: 'UNKNOWN' };

/** Deliberately free of personal data: no name, roll number or photo, only where and when the card admits someone. */
export function buildVerifyBody(row: VerifyRow, examName: string | null): VerifyBody {
  const body: VerifyBody = { valid: row.status === 'VALID', status: row.status, cardVersion: row.version };
  if (examName) body.examName = examName;
  if (row.centreName !== null) body.centre = { name: row.centreName, district: row.district ?? '' };
  if (row.shiftLabel !== null) body.shift = { label: row.shiftLabel, date: row.shiftDate ?? '', startTime: row.shiftStart ?? '' };
  if (row.issuedAtMs !== null) body.issuedAt = new Date(row.issuedAtMs).toISOString();
  if (row.status !== 'VALID') {
    const at = row.invalidatedAtMs ?? row.supersededAtMs;
    if (at !== null) body.invalidatedAt = new Date(at).toISOString();
    body.reason = row.reason ?? 'REISSUED';
  }
  return body;
}
