import { uuidv5 } from '@ph/kernel';

/** Object-store bucket for sheet images. */
export const BUCKET = 'sheets';
/** Largest chunk a hub may PATCH (also enforced by the route's body limit). */
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
/** Staged upload bytes live in Redis this long; a hub resuming after a day starts that sheet again. */
export const STAGING_TTL_SEC = 24 * 3600;
/** A review claim expires after this much exam-clock time. */
export const CLAIM_TTL_MS = 10 * 60 * 1000;
/** Events carrying `items[]` are cut to this size (batch-shaped events, not one event per candidate). */
export const EVENT_BATCH = 500;
/** Longest list of stored roll numbers returned inline by the batch endpoints. */
export const MAX_ROLLS_INLINE = 20_000;

export const FLAG_KINDS = ['ABSENT_CONFLICT', 'CONFLICTING_UPLOAD', 'NOT_ALLOCATED'] as const;
export type FlagKind = (typeof FLAG_KINDS)[number];
export const REVIEW_KINDS = ['UNREADABLE', 'CORRUPT', ...FLAG_KINDS] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** One sheet per roll number, so its id is a pure function of (exam, roll): every replica and every retry agrees. */
export const sheetIdOf = (examId: string, rollNo: string): string => uuidv5(`${examId}:sheet:${rollNo}`);

/**
 * sheet.* events need a candidateId. A roll with no allocation has none yet: use a stable, well-formed
 * placeholder (never equal to a real candidate id) and re-announce the sheet once the allocation arrives.
 */
export const placeholderCandidateId = (examId: string, rollNo: string): string => uuidv5(`${examId}:unallocated:${rollNo}`);

/** The read job of one image: deterministic, so enqueueing the same image twice is one outbox row. */
export const readJobId = (examId: string, rollNo: string, imageSha256: string): string => uuidv5(`${examId}:read:${rollNo}:${imageSha256}`);

export const primaryImageKey = (examId: string, rollNo: string): string => `${examId}/${rollNo}.png`;
export const rescanImageKey = (examId: string, rollNo: string, sha: string): string => `${examId}/rescans/${rollNo}-${sha}.png`;
export const conflictImageKey = (examId: string, rollNo: string, sha: string): string => `${examId}/conflicts/${rollNo}-${sha}.png`;
export const quarantineKey = (examId: string, rollNo: string, sha: string): string => `${examId}/quarantine/${rollNo}-${sha.slice(0, 8)}.bin`;

export const seatKey = (centreId: string, shift: number, seatNo: number): string => `${centreId}/${shift}/${seatNo}`;

/* ------------------------------------------------------------------ attendance: last write wins by device time */

export type AttendanceStatus = 'PRESENT' | 'ABSENT';

export interface AttendanceEntry {
  rollNo: string;
  status: AttendanceStatus;
  /** device time, epoch ms */
  recordedAtMs: number;
}

export interface AttendanceRecord {
  status: AttendanceStatus;
  recordedAtMs: number;
  /** arrival order; breaks ties between equal recordedAtMs ("ties: later arrival wins") */
  arrivalSeq: number;
}

/** (recordedAt, arrivalSeq) lexicographic order: the single rule the SQL upsert predicate also implements. */
export function isNewer(candidate: Pick<AttendanceRecord, 'recordedAtMs' | 'arrivalSeq'>, current: Pick<AttendanceRecord, 'recordedAtMs' | 'arrivalSeq'>): boolean {
  return candidate.recordedAtMs > current.recordedAtMs || (candidate.recordedAtMs === current.recordedAtMs && candidate.arrivalSeq > current.arrivalSeq);
}

/**
 * Within one request only the winning entry per roll needs to reach the database (and
 * "ON CONFLICT DO UPDATE" may not touch a row twice). Later position wins ties, like later arrival.
 * Returns the winners in first-seen order plus the indexes of the entries that lost inside the batch.
 */
export function collapseEntries<T extends { rollNo: string; recordedAtMs: number }>(entries: readonly T[]): { winners: Array<{ index: number; entry: T }>; superseded: number[] } {
  const best = new Map<string, { index: number; entry: T }>();
  const superseded: number[] = [];
  entries.forEach((entry, index) => {
    const cur = best.get(entry.rollNo);
    if (!cur) best.set(entry.rollNo, { index, entry });
    else if (entry.recordedAtMs >= cur.entry.recordedAtMs) {
      superseded.push(cur.index);
      best.set(entry.rollNo, { index, entry });
    } else superseded.push(index);
  });
  return { winners: [...best.values()], superseded };
}

export type AttendanceVerdict = 'APPLIED' | 'UPDATED' | 'STALE';

/**
 * Pure reference model of the attendance table. `state` is mutated in place.
 *  APPLIED  effective status changed (first record, or PRESENT <-> ABSENT)  -> attendance.recorded event
 *  UPDATED  newer timestamp, same status                                    -> stored, no event
 *  STALE    older than what is stored                                       -> ignored
 */
export function foldAttendance(
  state: Map<string, AttendanceRecord>,
  entries: readonly AttendanceEntry[],
  nextSeq: () => number,
): Array<{ rollNo: string; verdict: AttendanceVerdict }> {
  const { winners, superseded } = collapseEntries(entries);
  const out = new Map<number, { rollNo: string; verdict: AttendanceVerdict }>();
  for (const i of superseded) out.set(i, { rollNo: entries[i]!.rollNo, verdict: 'STALE' });
  for (const { index, entry } of winners) {
    const next: AttendanceRecord = { status: entry.status, recordedAtMs: entry.recordedAtMs, arrivalSeq: nextSeq() };
    const cur = state.get(entry.rollNo);
    let verdict: AttendanceVerdict;
    if (!cur) {
      state.set(entry.rollNo, next);
      verdict = 'APPLIED';
    } else if (isNewer(next, cur)) {
      state.set(entry.rollNo, next);
      verdict = cur.status !== next.status ? 'APPLIED' : 'UPDATED';
    } else verdict = 'STALE';
    out.set(index, { rollNo: entry.rollNo, verdict });
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
}
