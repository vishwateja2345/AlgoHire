import { z } from 'zod';
import { QUEUES } from '@ph/contracts';
import { conflict, enqueue, notFound, stableStringify, unprocessable, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { ROLL_RE, RESPONSE_RE } from '@ph/domain';
import { CLAIM_TTL_MS, readJobId, sheetIdOf } from './domain';
import type { ReviewKind } from './domain';
import type { ScanDeps } from './deps';
import { correctAttendance } from './attendance';
import { questionsPerShift } from './reader';
import { attachSeat, emitRead, lockSheetById, reannounceRead, reconcileFlags, resolveReviewItem, autoResolve, voidSheet } from './sheetstate';
import type { ReviewRow, SheetRow } from './sheetstate';

/* ------------------------------------------------------------------ request bodies (one shape per item kind) */
const Note = z.string().max(500).optional();
const Sha = z.string().regex(/^[0-9a-f]{64}$/);

export const UnreadableBody = z.object({
  answers: z.string().min(1).max(150).regex(RESPONSE_RE, 'A-D, "-" (blank) or "*" (multi-marked) per question'),
  shift: z.number().int().min(1).max(9).optional(),
  imageSha256: Sha.optional(),
  note: Note,
});
export const AbsentBody = z.object({ decision: z.enum(['ACCEPT_SHEET', 'REJECT_SHEET']), note: Note });
export const CorruptBody = z.object({ decision: z.enum(['AWAIT_RESCAN', 'VOID']), note: Note });
export const ConflictBody = z.object({ keep: z.enum(['FIRST', 'SECOND']), secondSha256: Sha.optional(), note: Note });
export const NotAllocatedBody = z.object({ decision: z.enum(['VOID', 'ASSIGN']), rollNo: z.string().regex(ROLL_RE).optional(), note: Note });
/** Documentation / first-pass validation; the handler re-parses the raw body with the schema of the item's kind. */
export const ResolveBody = z.union([UnreadableBody, AbsentBody, CorruptBody, ConflictBody, NotAllocatedBody]);

/* ------------------------------------------------------------------ views */
export interface ReviewView {
  id: string;
  examId: string;
  kind: ReviewKind;
  /** OPEN also covers a claim that has expired on the exam clock */
  state: 'OPEN' | 'CLAIMED' | 'RESOLVED';
  rollNo: string;
  sheetId: string;
  claimedBy: string | null;
  claimExpiresAt: string | null;
  detail: Record<string, unknown>;
  resolution: Record<string, unknown> | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  imageUrl: string;
}

export function toView(r: ReviewRow, now: Date): ReviewView {
  const expired = r.state === 'CLAIMED' && !!r.claim_expires_at && r.claim_expires_at <= now;
  return {
    id: r.id,
    examId: r.exam_id,
    kind: r.kind,
    state: expired ? 'OPEN' : r.state,
    rollNo: r.roll_no,
    sheetId: r.sheet_id,
    claimedBy: expired ? null : r.claimed_by,
    claimExpiresAt: expired || !r.claim_expires_at ? null : r.claim_expires_at.toISOString(),
    detail: r.detail,
    resolution: r.resolution,
    createdAt: r.created_at.toISOString(),
    resolvedAt: r.resolved_at ? r.resolved_at.toISOString() : null,
    resolvedBy: r.resolved_by,
    imageUrl: `/api/v1/exams/${encodeURIComponent(r.exam_id)}/sheets/${encodeURIComponent(r.roll_no)}/image`,
  };
}

export type ItemStateFilter = 'OPEN' | 'CLAIMED' | 'RESOLVED' | 'UNRESOLVED';

export async function listItems(
  d: ScanDeps,
  examId: string,
  q: { kind?: ReviewKind; state?: ItemStateFilter; limit: number; cursor?: number },
): Promise<{ items: ReviewView[]; nextCursor: string | null }> {
  const now = d.clock.now(examId);
  const stateSql = {
    OPEN: `(r.state = 'OPEN' or (r.state = 'CLAIMED' and r.claim_expires_at <= $2::timestamptz))`,
    CLAIMED: `(r.state = 'CLAIMED' and r.claim_expires_at > $2::timestamptz)`,
    RESOLVED: `r.state = 'RESOLVED'`,
    UNRESOLVED: `r.state <> 'RESOLVED'`,
  };
  const rows = (
    await d.pool.query<ReviewRow>(
      `select r.* from review_items r
        where r.exam_id = $1 and $2::timestamptz is not null and ($3::text is null or r.kind = $3) and ${q.state ? stateSql[q.state] : 'true'} and ($4::bigint is null or r.seq > $4)
        order by r.seq limit $5`,
      [examId, now.toISOString(), q.kind ?? null, q.cursor ?? null, q.limit],
    )
  ).rows;
  return { items: rows.map((r) => toView(r, now)), nextCursor: rows.length === q.limit ? String(rows[rows.length - 1]!.seq) : null };
}

export async function getItem(d: ScanDeps, examId: string, id: string): Promise<ReviewView | null> {
  const r = (await d.pool.query<ReviewRow>(`select * from review_items where exam_id = $1 and id = $2`, [examId, id])).rows[0];
  return r ? toView(r, d.clock.now(examId)) : null;
}

/* ------------------------------------------------------------------ claim */
export async function claimItem(d: ScanDeps, examId: string, id: string, actor: string): Promise<ReviewView> {
  const now = d.clock.now(examId);
  const expires = new Date(now.getTime() + CLAIM_TTL_MS);
  const r = await d.pool.query<ReviewRow>(
    `update review_items set state = 'CLAIMED', claimed_by = $3, claim_expires_at = $4
      where exam_id = $1 and id = $2 and (state = 'OPEN' or (state = 'CLAIMED' and (claimed_by = $3 or claim_expires_at <= $5))) returning *`,
    [examId, id, actor, expires.toISOString(), now.toISOString()],
  );
  if (r.rows[0]) return toView(r.rows[0], now);
  const cur = (await d.pool.query<ReviewRow>(`select * from review_items where exam_id = $1 and id = $2`, [examId, id])).rows[0];
  if (!cur) throw notFound('review item not found', 'REVIEW_ITEM_NOT_FOUND');
  if (cur.state === 'RESOLVED') throw conflict('review item is already resolved', 'ALREADY_RESOLVED', { resolution: cur.resolution });
  throw conflict(`review item is claimed by ${cur.claimed_by} until ${cur.claim_expires_at?.toISOString()}`, 'CLAIMED_BY_OTHER', { claimedBy: cur.claimed_by, claimExpiresAt: cur.claim_expires_at?.toISOString() });
}

/* ------------------------------------------------------------------ resolve */
interface Ctx {
  d: ScanDeps;
  tx: Tx;
  examId: string;
  actor: string;
  nowIso: string;
  item: ReviewRow;
  sheet: SheetRow;
  raw: unknown;
}
interface Done {
  resolution: Record<string, unknown>;
  /** sheet as changed by the resolution (defaults to the locked one) */
  sheet?: SheetRow;
  /** re-evaluate flags after the item is closed (so a cleared flag is announced) */
  reconcile?: boolean;
}

/**
 * Resolves an item; idempotent (the same decision again returns the stored resolution without side effects,
 * a different decision gets 409). Lock order matches every other flow: attendance (only for ACCEPT_SHEET),
 * then the sheet row, then the item row. Everything - sheet change, attendance correction, events, closing
 * the item - commits together or not at all.
 */
export async function resolveItem(d: ScanDeps, examId: string, id: string, actor: string, raw: unknown): Promise<{ item: ReviewView; replayed: boolean }> {
  const replay = (item: ReviewRow): { item: ReviewView; replayed: boolean } => {
    const prior = (item.resolution as { request?: unknown } | null)?.request;
    if (prior !== undefined && stableStringify(prior) === stableStringify(raw)) return { item: toView(item, d.clock.now(examId)), replayed: true };
    throw conflict('review item is already resolved', 'ALREADY_RESOLVED', { resolution: item.resolution });
  };
  const first = (await d.pool.query<ReviewRow>(`select * from review_items where exam_id = $1 and id = $2`, [examId, id])).rows[0];
  if (!first) throw notFound('review item not found', 'REVIEW_ITEM_NOT_FOUND');
  if (first.state === 'RESOLVED') return replay(first);

  const out = await withTx(d.pool, async (tx) => {
    const nowIso = d.clock.iso(examId);
    // attendance first (same order as the attendance endpoint), only when this decision changes it
    if (first.kind === 'ABSENT_CONFLICT' && AbsentBody.safeParse(raw).data?.decision === 'ACCEPT_SHEET') await correctAttendance(tx, d, examId, first.roll_no, 'PRESENT');
    const sheet = await lockSheetById(tx, examId, first.sheet_id);
    const item = (await tx.query<ReviewRow>(`select * from review_items where exam_id = $1 and id = $2 for update`, [examId, id])).rows[0]!;
    if (!sheet) throw notFound('sheet not found', 'SHEET_NOT_FOUND');
    if (item.state === 'RESOLVED') return { replay: item };
    if (item.state === 'CLAIMED' && item.claimed_by !== actor && item.claim_expires_at && item.claim_expires_at > new Date(nowIso)) {
      throw conflict(`review item is claimed by ${item.claimed_by}`, 'CLAIMED_BY_OTHER', { claimedBy: item.claimed_by, claimExpiresAt: item.claim_expires_at.toISOString() });
    }
    const c: Ctx = { d, tx, examId, actor, nowIso, item, sheet, raw };
    const done = await RESOLVERS[item.kind](c);
    await resolveReviewItem(tx, item.id, { request: raw, by: actor, at: nowIso, ...done.resolution }, actor, nowIso);
    if (done.reconcile) await reconcileFlags(tx, done.sheet ?? sheet, nowIso);
    return { replay: null };
  });
  if (out.replay) return replay(out.replay);
  return { item: (await getItem(d, examId, id))!, replayed: false };
}

const RESOLVERS: Record<ReviewKind, (c: Ctx) => Promise<Done>> = {
  UNREADABLE: resolveUnreadable,
  CORRUPT: resolveCorrupt,
  ABSENT_CONFLICT: resolveAbsent,
  CONFLICTING_UPLOAD: resolveConflict,
  NOT_ALLOCATED: resolveNotAllocated,
};

/** A person read the image: the sheet becomes READ (readBy HUMAN) and scoring is told exactly like for a machine reading. */
async function resolveUnreadable(c: Ctx): Promise<Done> {
  const b = UnreadableBody.parse(c.raw);
  const { sheet, tx } = c;
  if (sheet.status !== 'UNREADABLE') throw conflict(`the sheet is ${sheet.status} now, not unreadable`, 'SHEET_STATE_CHANGED');
  if (b.imageSha256 && b.imageSha256 !== sheet.image_sha256) throw conflict('the working image changed (rescan or swap) after you opened it; reload the item', 'IMAGE_CHANGED', { imageSha256: sheet.image_sha256 });
  const n = await questionsPerShift(c.d, c.examId);
  if (b.answers.length !== n) throw unprocessable(`expected ${n} answers, got ${b.answers.length}`, 'WRONG_ANSWER_COUNT', { expected: n });
  const seat = (await tx.query<{ shift: number }>(`select shift from roll_map where exam_id = $1 and roll_no = $2 and active`, [c.examId, sheet.roll_no])).rows[0];
  const shift = b.shift ?? sheet.shift ?? seat?.shift;
  if (!shift) throw unprocessable('the shift printed on the sheet is not known; supply "shift"', 'SHIFT_REQUIRED');
  let s = (
    await tx.query<SheetRow>(
      `update sheets set status = 'READ', responses = $3, read_by = 'HUMAN', review_id = $4, shift = $5, reason = null, read_at = $6, rev = rev + 1, updated_at = $6
        where exam_id = $1 and sheet_id = $2 and status = 'UNREADABLE' returning *`,
      [c.examId, sheet.sheet_id, b.answers, c.item.id, shift, c.nowIso],
    )
  ).rows[0]!;
  s = await attachSeat(tx, s);
  await emitRead(tx, s);
  return { resolution: { answers: b.answers, shift, note: b.note ?? null }, sheet: s, reconcile: true };
}

async function resolveCorrupt(c: Ctx): Promise<Done> {
  const b = CorruptBody.parse(c.raw);
  if (b.decision === 'VOID') {
    const v = await voidSheet(c.tx, c.sheet, 'CORRUPT_VOIDED', c.nowIso, c.item.id);
    return { resolution: { decision: b.decision, note: b.note ?? null }, sheet: v };
  }
  // AWAIT_RESCAN: nothing to change; the sheet stays CORRUPT (and keeps the exam from completing) until a rescan replaces it
  return { resolution: { decision: b.decision, note: b.note ?? null } };
}

async function resolveAbsent(c: Ctx): Promise<Done> {
  const b = AbsentBody.parse(c.raw);
  if (b.decision === 'REJECT_SHEET') {
    const v = await voidSheet(c.tx, c.sheet, 'ABSENT_CANDIDATE', c.nowIso, c.item.id);
    return { resolution: { decision: b.decision, note: b.note ?? null }, sheet: v };
  }
  // attendance was corrected to PRESENT (manual record) before the sheet was locked; closing this item lets the flag clear
  return { resolution: { decision: b.decision, note: b.note ?? null, attendance: 'PRESENT' }, reconcile: true };
}

async function resolveConflict(c: Ctx): Promise<Done> {
  const b = ConflictBody.parse(c.raw);
  const { tx, sheet, examId, nowIso } = c;
  if (b.keep === 'FIRST') {
    await tx.query(`update sheet_images set role = 'REJECTED' where exam_id = $1 and roll_no = $2 and role = 'SECOND'`, [examId, sheet.roll_no]);
    return { resolution: { keep: b.keep, note: b.note ?? null }, reconcile: true };
  }
  const second = (
    await tx.query<{ image_sha256: string; image_key: string; hub_id: string; batch_id: string }>(
      `select image_sha256, image_key, hub_id, batch_id from sheet_images
        where exam_id = $1 and roll_no = $2 and role = 'SECOND' and ($3::text is null or image_sha256 = $3) order by created_at desc limit 1`,
      [examId, sheet.roll_no, b.secondSha256 ?? null],
    )
  ).rows[0];
  if (!second) throw conflict('there is no second image to keep', 'NO_SECOND_IMAGE');
  await tx.query(`update sheet_images set role = 'SUPERSEDED' where exam_id = $1 and roll_no = $2 and role = 'WORKING'`, [examId, sheet.roll_no]);
  await tx.query(`update sheet_images set role = 'WORKING', working_since = $4 where exam_id = $1 and roll_no = $2 and image_sha256 = $3`, [examId, sheet.roll_no, second.image_sha256, nowIso]);
  await tx.query(`update sheet_images set role = 'REJECTED' where exam_id = $1 and roll_no = $2 and role = 'SECOND'`, [examId, sheet.roll_no]);
  const s = (
    await tx.query<SheetRow>(
      `update sheets set image_key = $3, image_sha256 = $4, status = 'RECEIVED', responses = null, read_by = null, review_id = null, confidence = null, reason = null,
                         shift = null, hub_id = $5, batch_id = $6, updated_at = $7
        where exam_id = $1 and sheet_id = $2 returning *`,
      [examId, sheet.sheet_id, second.image_key, second.image_sha256, second.hub_id, second.batch_id, nowIso],
    )
  ).rows[0]!;
  // anything pending about the replaced image is moot; the new image gets its own reading
  await autoResolve(tx, examId, sheet.sheet_id, ['UNREADABLE', 'CORRUPT'], 'IMAGE_SWAPPED', nowIso, c.item.id);
  await enqueue(tx, {
    queue: QUEUES.jobsScan,
    examId,
    key: sheet.sheet_id,
    id: readJobId(examId, sheet.roll_no, second.image_sha256),
    payload: { examId, rollNo: sheet.roll_no, sheetId: sheet.sheet_id, imageSha256: second.image_sha256, imageKey: second.image_key },
  });
  return { resolution: { keep: b.keep, secondSha256: second.image_sha256, note: b.note ?? null }, sheet: s, reconcile: true };
}

async function resolveNotAllocated(c: Ctx): Promise<Done> {
  const b = NotAllocatedBody.parse(c.raw);
  const { tx, sheet, examId, nowIso } = c;
  if (b.decision === 'VOID') {
    const v = await voidSheet(tx, sheet, 'NOT_ALLOCATED', nowIso, c.item.id);
    return { resolution: { decision: b.decision, note: b.note ?? null }, sheet: v };
  }
  const target = b.rollNo ?? sheet.roll_no;
  const seat = (await tx.query<{ candidate_id: string; shift: number }>(`select candidate_id, shift from roll_map where exam_id = $1 and roll_no = $2 and active`, [examId, target])).rows[0];
  if (!seat) throw unprocessable(`roll ${target} has no active seat allocation`, target === sheet.roll_no ? 'ROLL_STILL_UNALLOCATED' : 'TARGET_ROLL_NOT_ALLOCATED');

  if (target === sheet.roll_no) {
    // the allocation exists now: attach it and let the flag clear (the candidate becomes known, so scoring hears the reading again)
    let s = await attachSeat(tx, sheet);
    if (!sheet.candidate_id && s.status === 'READ') s = await reannounceRead(tx, s, nowIso);
    return { resolution: { decision: b.decision, rollNo: target, note: b.note ?? null }, sheet: s, reconcile: true };
  }

  // the sheet belongs to another roll number: it is re-homed. A sheet is identified by its roll, so the old
  // sheet is voided and the target roll gets a sheet holding the same image and answers.
  await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${examId}:${target}`]);
  if ((await tx.query(`select 1 from sheets where exam_id = $1 and roll_no = $2`, [examId, target])).rowCount) throw conflict(`roll ${target} already has a sheet`, 'TARGET_ROLL_HAS_SHEET');
  const newId = sheetIdOf(examId, target);
  const created = (
    await tx.query<SheetRow>(
      `insert into sheets (exam_id, sheet_id, roll_no, candidate_id, shift, allocated_shift, image_key, image_sha256, status, hub_id, batch_id, responses, read_by, review_id, confidence, rev, received_at, read_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'READ', $9, $10, $11, $12, $13, $14, 1, $15, $15, $15) returning *`,
      [examId, newId, target, seat.candidate_id, sheet.shift, seat.shift, sheet.image_key, sheet.image_sha256, sheet.hub_id, sheet.batch_id, sheet.responses, sheet.read_by, c.item.id, sheet.confidence, nowIso],
    )
  ).rows[0]!;
  await tx.query(
    `insert into sheet_images (exam_id, roll_no, image_sha256, image_key, role, size, hub_id, batch_id, upload_id, working_since)
     select exam_id, $3, image_sha256, image_key, 'WORKING', size, hub_id, batch_id, null, $4 from sheet_images where exam_id = $1 and roll_no = $2 and image_sha256 = $5`,
    [examId, sheet.roll_no, target, nowIso, sheet.image_sha256],
  );
  const voided = await voidSheet(tx, sheet, `REASSIGNED_TO:${target}`, nowIso, c.item.id);
  await emitRead(tx, created);
  await reconcileFlags(tx, created, nowIso);
  return { resolution: { decision: b.decision, rollNo: target, newSheetId: newId, note: b.note ?? null }, sheet: voided };
}
