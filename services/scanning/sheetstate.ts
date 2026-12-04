import { emit } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { FLAG_KINDS, placeholderCandidateId } from './domain';
import type { FlagKind, ReviewKind } from './domain';

export type SheetStatus = 'RECEIVED' | 'READ' | 'UNREADABLE' | 'CORRUPT';

export interface SheetRow {
  exam_id: string;
  sheet_id: string;
  roll_no: string;
  candidate_id: string | null;
  shift: number | null;
  allocated_shift: number | null;
  image_key: string;
  image_sha256: string;
  status: SheetStatus;
  hub_id: string;
  batch_id: string;
  responses: string | null;
  read_by: 'OMR' | 'HUMAN' | null;
  review_id: string | null;
  confidence: number | null;
  reason: string | null;
  voided: boolean;
  void_reason: string | null;
  rev: number;
  flag_announced: boolean;
}

export interface ReviewRow {
  id: string;
  seq: number;
  exam_id: string;
  kind: ReviewKind;
  sheet_id: string;
  roll_no: string;
  state: 'OPEN' | 'CLAIMED' | 'RESOLVED';
  claimed_by: string | null;
  claim_expires_at: Date | null;
  detail: Record<string, unknown>;
  resolution: Record<string, unknown> | null;
  created_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
}

export const candidateOf = (s: Pick<SheetRow, 'exam_id' | 'roll_no' | 'candidate_id'>): string => s.candidate_id ?? placeholderCandidateId(s.exam_id, s.roll_no);

/** Takes the row lock every state change of a sheet starts with (readers, attendance, reviewers, uploads all queue on it). */
export async function lockSheet(tx: Tx, examId: string, rollNo: string): Promise<SheetRow | undefined> {
  return (await tx.query<SheetRow>(`select * from sheets where exam_id = $1 and roll_no = $2 for update`, [examId, rollNo])).rows[0];
}

export async function lockSheetById(tx: Tx, examId: string, sheetId: string): Promise<SheetRow | undefined> {
  return (await tx.query<SheetRow>(`select * from sheets where exam_id = $1 and sheet_id = $2 for update`, [examId, sheetId])).rows[0];
}

/** Takes candidate and allocated shift from the seat map (read AFTER the sheet row is locked, see reconcileFlags). */
export async function attachSeat(tx: Tx, s: SheetRow): Promise<SheetRow> {
  const seat = (await tx.query<{ candidate_id: string; shift: number; active: boolean }>(`select candidate_id, shift, active from roll_map where exam_id = $1 and roll_no = $2`, [s.exam_id, s.roll_no])).rows[0];
  if (!seat) return s;
  return (
    await tx.query<SheetRow>(`update sheets set candidate_id = $3, allocated_shift = $4 where exam_id = $1 and sheet_id = $2 returning *`, [s.exam_id, s.sheet_id, seat.candidate_id, seat.active ? seat.shift : null])
  ).rows[0]!;
}

/* ------------------------------------------------------------------ review items */

/** Opens an item, or returns the one that is already open for (sheet, kind): the partial unique index is the arbiter. */
export async function openReviewItem(
  tx: Tx,
  s: Pick<SheetRow, 'exam_id' | 'sheet_id' | 'roll_no'>,
  kind: ReviewKind,
  detail: Record<string, unknown>,
  nowIso: string,
): Promise<{ id: string; created: boolean }> {
  const ins = await tx.query<{ id: string }>(
    `insert into review_items (exam_id, kind, sheet_id, roll_no, detail, created_at) values ($1, $2, $3, $4, $5::jsonb, $6)
     on conflict (exam_id, sheet_id, kind) where state <> 'RESOLVED' do nothing returning id`,
    [s.exam_id, kind, s.sheet_id, s.roll_no, JSON.stringify(detail), nowIso],
  );
  if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
  const ex = await tx.query<{ id: string }>(`select id from review_items where exam_id = $1 and sheet_id = $2 and kind = $3 and state <> 'RESOLVED'`, [s.exam_id, s.sheet_id, kind]);
  return { id: ex.rows[0]!.id, created: false };
}

/** Resolves every open item of the given kinds; returns how many were open. */
export async function autoResolve(tx: Tx, examId: string, sheetId: string, kinds: readonly ReviewKind[], reason: string, nowIso: string, exceptId: string | null = null): Promise<number> {
  const r = await tx.query(
    `update review_items set state = 'RESOLVED', resolution = $5::jsonb, resolved_at = $6, resolved_by = 'system'
      where exam_id = $1 and sheet_id = $2 and kind = any($3::text[]) and state <> 'RESOLVED' and ($4::uuid is null or id <> $4::uuid)`,
    [examId, sheetId, kinds, exceptId, JSON.stringify({ auto: true, reason }), nowIso],
  );
  return r.rowCount ?? 0;
}

export async function resolveReviewItem(tx: Tx, id: string, resolution: Record<string, unknown>, by: string, nowIso: string): Promise<boolean> {
  const r = await tx.query(`update review_items set state = 'RESOLVED', resolution = $2::jsonb, resolved_at = $3, resolved_by = $4 where id = $1 and state <> 'RESOLVED'`, [
    id,
    JSON.stringify(resolution),
    nowIso,
    by,
  ]);
  return r.rowCount === 1;
}

/* ------------------------------------------------------------------ announcements (events) */

export async function emitRead(tx: Tx, s: SheetRow): Promise<void> {
  await emit(tx, {
    type: 'sheet.read',
    examId: s.exam_id,
    key: s.sheet_id,
    payload: {
      sheetId: s.sheet_id,
      candidateId: candidateOf(s),
      rollNo: s.roll_no,
      shift: s.shift!,
      responses: s.responses!,
      imageKey: s.image_key,
      imageSha256: s.image_sha256,
      readBy: s.read_by!,
      hubId: s.hub_id,
      reviewId: s.review_id,
      rev: s.rev,
    },
  });
}

/** Bumps the revision (and optionally the announced-flag) in one statement; every sheet.* event carries the revision it created. */
async function bump(tx: Tx, s: SheetRow, nowIso: string, flagAnnounced?: boolean): Promise<SheetRow> {
  const r = await tx.query<SheetRow>(
    `update sheets set rev = rev + 1, flag_announced = coalesce($3, flag_announced), updated_at = $4 where exam_id = $1 and sheet_id = $2 returning *`,
    [s.exam_id, s.sheet_id, flagAnnounced ?? null, nowIso],
  );
  return r.rows[0]!;
}

/** Re-announces the reading of a sheet (new revision): used when the candidate becomes known after the sheet was read. */
export async function reannounceRead(tx: Tx, s: SheetRow, nowIso: string): Promise<SheetRow> {
  const next = await bump(tx, s, nowIso);
  await emitRead(tx, next);
  return next;
}

const FLAG_PRIORITY: FlagKind[] = ['CONFLICTING_UPLOAD', 'ABSENT_CONFLICT', 'NOT_ALLOCATED'];
const FLAG_TEXT: Record<FlagKind, string> = {
  ABSENT_CONFLICT: 'the candidate is marked ABSENT but an answer sheet was received',
  CONFLICTING_UPLOAD: 'a second, different image was uploaded for this roll number',
  NOT_ALLOCATED: 'the roll number has no active seat allocation',
};

async function syncDerived(tx: Tx, s: SheetRow, kind: FlagKind, desired: boolean, detail: Record<string, unknown>, clearReason: string, nowIso: string): Promise<void> {
  if (desired) await openReviewItem(tx, s, kind, detail, nowIso);
  else await autoResolve(tx, s.exam_id, s.sheet_id, [kind], clearReason, nowIso);
}

/**
 * Brings the flag state of a sheet in line with the facts and announces transitions to scoring.
 *
 *   derived flags   ABSENT_CONFLICT (attendance says ABSENT) and NOT_ALLOCATED (no active seat) exist exactly
 *                   while their condition holds and the sheet is READ; they open/resolve themselves here.
 *   explicit flags  CONFLICTING_UPLOAD is opened by the upload path and closed by a reviewer.
 *   announcement    `sheet.flagged` once when the first flag opens, `sheet.cleared` once when the last one is
 *                   gone AND the sheet is READ (a sheet that is being re-read stays "flagged" to scoring until
 *                   the new reading is announced). `flag_announced` records what scoring was last told.
 *
 * The caller holds the sheet row lock (see lockSheet). That lock plus "write my side first, then read the
 * other side" ordering (worker: set READ then read attendance; attendance: upsert then lock sheets) is what
 * makes a READ sheet of an ABSENT candidate impossible without a flag, whichever transaction commits first.
 */
export async function reconcileFlags(tx: Tx, s0: SheetRow, nowIso: string): Promise<SheetRow> {
  let s = s0;
  if (s.voided) return s;
  if (s.status === 'READ') {
    const att = (await tx.query<{ status: string }>(`select status from attendance where exam_id = $1 and roll_no = $2`, [s.exam_id, s.roll_no])).rows[0];
    const seat = (await tx.query<{ active: boolean }>(`select active from roll_map where exam_id = $1 and roll_no = $2`, [s.exam_id, s.roll_no])).rows[0];
    await syncDerived(tx, s, 'ABSENT_CONFLICT', att?.status === 'ABSENT', { reason: 'ATTENDANCE_ABSENT' }, 'ATTENDANCE_PRESENT', nowIso);
    await syncDerived(tx, s, 'NOT_ALLOCATED', !seat?.active, { reason: seat ? 'SEAT_RELEASED' : 'NO_ALLOCATION' }, 'ALLOCATION_ARRIVED', nowIso);
  }
  const open = (
    await tx.query<{ kind: FlagKind }>(`select kind from review_items where exam_id = $1 and sheet_id = $2 and kind = any($3::text[]) and state <> 'RESOLVED'`, [
      s.exam_id,
      s.sheet_id,
      FLAG_KINDS,
    ])
  ).rows;
  const flagged = open.length > 0;
  if (flagged && !s.flag_announced) {
    const kind = FLAG_PRIORITY.find((k) => open.some((o) => o.kind === k))!;
    s = await bump(tx, s, nowIso, true);
    await emit(tx, {
      type: 'sheet.flagged',
      examId: s.exam_id,
      key: s.sheet_id,
      payload: { sheetId: s.sheet_id, candidateId: candidateOf(s), rollNo: s.roll_no, reason: kind, detail: FLAG_TEXT[kind], rev: s.rev },
    });
  } else if (!flagged && s.flag_announced && s.status === 'READ') {
    s = await bump(tx, s, nowIso, false);
    await emit(tx, { type: 'sheet.cleared', examId: s.exam_id, key: s.sheet_id, payload: { sheetId: s.sheet_id, candidateId: candidateOf(s), rollNo: s.roll_no, rev: s.rev } });
  }
  return s;
}

/** Permanently excludes a sheet from scoring (idempotent). Other open items of the sheet are closed with it. */
export async function voidSheet(tx: Tx, s: SheetRow, reason: string, nowIso: string, exceptItemId: string | null = null): Promise<SheetRow> {
  if (s.voided) return s;
  const r = await tx.query<SheetRow>(
    `update sheets set voided = true, void_reason = $3, rev = rev + 1, updated_at = $4 where exam_id = $1 and sheet_id = $2 and not voided returning *`,
    [s.exam_id, s.sheet_id, reason, nowIso],
  );
  const v = r.rows[0];
  if (!v) return s;
  await autoResolve(tx, s.exam_id, s.sheet_id, ['UNREADABLE', 'CORRUPT', ...FLAG_KINDS], 'SHEET_VOIDED', nowIso, exceptItemId);
  await emit(tx, { type: 'sheet.voided', examId: v.exam_id, key: v.sheet_id, payload: { sheetId: v.sheet_id, candidateId: candidateOf(v), rollNo: v.roll_no, reason, rev: v.rev } });
  return v;
}
