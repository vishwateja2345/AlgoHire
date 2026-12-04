import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EXAM_FACTS } from '@ph/contracts';
import { PermanentError, TransientError, emit, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { decodeSheet } from '@ph/domain';
import type { DecodeResult } from '@ph/domain';
import { BUCKET, quarantineKey } from './domain';
import type { ScanDeps } from './deps';
import { scanDecodeSeconds, scanReads } from './metrics';
import { attachSeat, emitRead, openReviewItem, reconcileFlags } from './sheetstate';
import type { SheetRow } from './sheetstate';

export const ReadJob = z.object({
  examId: z.string(),
  rollNo: z.string(),
  sheetId: z.string(),
  imageSha256: z.string(),
  imageKey: z.string().optional(),
});
export type ReadJob = z.infer<typeof ReadJob>;

export type ReadOutcome = 'READ' | 'UNREADABLE' | 'CORRUPT' | 'STALE';

const questionsCache = new Map<string, { n: number; at: number }>();
export async function questionsPerShift(d: ScanDeps, examId: string): Promise<number> {
  const hit = questionsCache.get(examId);
  if (hit && Date.now() - hit.at < 30_000) return hit.n;
  const r = await d.pool.query<{ questions_per_shift: number }>(`select questions_per_shift from exams where exam_id = $1`, [examId]);
  const n = r.rows[0]?.questions_per_shift ?? EXAM_FACTS.questionsPerShift; // exam.created may not have arrived yet
  questionsCache.set(examId, { n, at: Date.now() });
  return n;
}

/**
 * Reads one uploaded image. Idempotent: the state change is a conditional UPDATE
 * (status = RECEIVED and image sha unchanged), so a redelivered, duplicated or stale job is a no-op and
 * exactly one `sheet.read` (or unreadable / corrupt) announcement exists per image.
 *
 * Nothing here throws for a bad IMAGE: corrupt bytes are quarantined, a review item is opened, an
 * ops.alert is raised and the job completes normally, so a corrupt sheet can never block, retry or
 * crash-loop the queue behind it. Only infrastructure trouble (object store down) is retried.
 */
export async function readSheetJob(d: ScanDeps, job: ReadJob): Promise<ReadOutcome> {
  const outcome = await readOnce(d, job);
  scanReads.inc({ outcome });
  return outcome;
}

async function readOnce(d: ScanDeps, job: ReadJob): Promise<ReadOutcome> {
  const row = (await d.pool.query<SheetRow>(`select * from sheets where exam_id = $1 and sheet_id = $2`, [job.examId, job.sheetId])).rows[0];
  if (!row) {
    d.log.warn({ job }, 'read job for an unknown sheet ignored');
    return 'STALE';
  }
  if (row.status !== 'RECEIVED' || row.image_sha256 !== job.imageSha256) return 'STALE';

  let bytes: Buffer;
  try {
    bytes = await d.store.get(BUCKET, row.image_key);
  } catch (e) {
    throw new TransientError(`cannot fetch ${row.image_key}: ${(e as Error).message}`); // retried with back-off; the object was written before the row existed
  }
  if (createHash('sha256').update(bytes).digest('hex') !== row.image_sha256) {
    // storage returned different bytes than were accepted: never decode (or overwrite) that; a human must look
    return markCorrupt(d, row, bytes, 'STORED_IMAGE_HASH_MISMATCH', 'critical');
  }

  let decoded: DecodeResult;
  const t0 = process.hrtime.bigint();
  try {
    decoded = decodeSheet(bytes);
  } catch (e) {
    decoded = { ok: false, kind: 'CORRUPT', reason: `DECODER_EXCEPTION ${(e as Error).message.slice(0, 100)}` };
  }
  scanDecodeSeconds.observe(Number(process.hrtime.bigint() - t0) / 1e9);

  if (!decoded.ok) {
    if (decoded.kind === 'CORRUPT') return markCorrupt(d, row, bytes, decoded.reason, 'warning');
    return markUnreadable(d, row, decoded.reason);
  }
  if (decoded.rollNo !== row.roll_no) return markUnreadable(d, row, `ROLL_MISMATCH printed=${decoded.rollNo}`);
  const expected = await questionsPerShift(d, row.exam_id);
  if (decoded.responses.length !== expected) return markUnreadable(d, row, `QUESTION_COUNT_MISMATCH read=${decoded.responses.length} expected=${expected}`);
  return markRead(d, row, decoded.responses, decoded.shift, decoded.confidence);
}

async function markRead(d: ScanDeps, row: SheetRow, responses: string, shift: number, confidence: number): Promise<ReadOutcome> {
  const nowIso = d.clock.iso(row.exam_id);
  return withTx(d.pool, async (tx: Tx) => {
    // 1. write my side (this takes the sheet row lock) ...
    const upd = await tx.query<SheetRow>(
      `update sheets set status = 'READ', responses = $3, read_by = 'OMR', shift = $4, confidence = $5, reason = null, read_at = $6, rev = rev + 1, updated_at = $6
        where exam_id = $1 and sheet_id = $2 and status = 'RECEIVED' and image_sha256 = $7 returning *`,
      [row.exam_id, row.sheet_id, responses, shift, confidence, nowIso, row.image_sha256],
    );
    let s = upd.rows[0];
    if (!s) return 'STALE' as const;
    // 2. ... then read the other side (allocation, attendance), so a concurrent change is either seen here or reconciles after us
    s = await attachSeat(tx, s);
    await emitRead(tx, s);
    await reconcileFlags(tx, s, nowIso);
    return 'READ' as const;
  });
}

async function markUnreadable(d: ScanDeps, row: SheetRow, reason: string): Promise<ReadOutcome> {
  const nowIso = d.clock.iso(row.exam_id);
  return withTx(d.pool, async (tx: Tx) => {
    const upd = await tx.query<SheetRow>(
      `update sheets set status = 'UNREADABLE', reason = $3, confidence = null, updated_at = $4
        where exam_id = $1 and sheet_id = $2 and status = 'RECEIVED' and image_sha256 = $5 returning *`,
      [row.exam_id, row.sheet_id, reason, nowIso, row.image_sha256],
    );
    const s = upd.rows[0];
    if (!s) return 'STALE' as const;
    const item = await openReviewItem(tx, s, 'UNREADABLE', { reason, imageSha256: s.image_sha256 }, nowIso);
    await emit(tx, { type: 'sheet.unreadable', examId: s.exam_id, key: s.sheet_id, payload: { sheetId: s.sheet_id, rollNo: s.roll_no, reviewId: item.id, reason } });
    return 'UNREADABLE' as const;
  });
}

async function markCorrupt(d: ScanDeps, row: SheetRow, bytes: Buffer, reason: string, severity: 'warning' | 'critical'): Promise<ReadOutcome> {
  const nowIso = d.clock.iso(row.exam_id);
  // Quarantine first (content-addressed, idempotent). The original object is NOT deleted: a rescan may already
  // have been written to the same key, and an unreferenced object is harmless. The brief's key carries only the first
  // 8 hex digits of the hash; if another image of this roll already sits at that exact key, use the full hash instead.
  let qKey = reason === 'STORED_IMAGE_HASH_MISMATCH' ? row.image_key : quarantineKey(row.exam_id, row.roll_no, row.image_sha256);
  if (qKey !== row.image_key) {
    const clash = await d.pool.query(`select 1 from sheet_images where exam_id = $1 and roll_no = $2 and image_key = $3 and image_sha256 <> $4`, [row.exam_id, row.roll_no, qKey, row.image_sha256]);
    if (clash.rowCount) qKey = `${row.exam_id}/quarantine/${row.roll_no}-${row.image_sha256}.bin`;
    try {
      await d.store.put(BUCKET, qKey, bytes, 'application/octet-stream');
    } catch (e) {
      throw new TransientError(`cannot quarantine ${qKey}: ${(e as Error).message}`);
    }
  }
  return withTx(d.pool, async (tx: Tx) => {
    const upd = await tx.query<SheetRow>(
      `update sheets set status = 'CORRUPT', reason = $3, image_key = $4, confidence = null, updated_at = $5
        where exam_id = $1 and sheet_id = $2 and status = 'RECEIVED' and image_sha256 = $6 returning *`,
      [row.exam_id, row.sheet_id, reason, qKey, nowIso, row.image_sha256],
    );
    const s = upd.rows[0];
    if (!s) return 'STALE' as const;
    await tx.query(`update sheet_images set image_key = $4 where exam_id = $1 and roll_no = $2 and image_sha256 = $3`, [s.exam_id, s.roll_no, s.image_sha256, qKey]);
    const item = await openReviewItem(tx, s, 'CORRUPT', { reason, imageSha256: s.image_sha256, hubId: s.hub_id, batchId: s.batch_id, note: 'rescan needed' }, nowIso);
    await emit(tx, { type: 'sheet.corrupt', examId: s.exam_id, key: s.sheet_id, payload: { sheetId: s.sheet_id, rollNo: s.roll_no, hubId: s.hub_id, batchId: s.batch_id, reason, imageKey: qKey } });
    await emit(tx, {
      type: 'ops.alert',
      examId: s.exam_id,
      key: s.sheet_id,
      payload: {
        kind: 'CORRUPT_SHEET',
        severity,
        service: 'scanning',
        subject: s.roll_no,
        message: `Corrupt sheet image for roll ${s.roll_no} from hub ${s.hub_id}, batch ${s.batch_id} (${reason}): rescan needed`,
        ref: { examId: s.exam_id, sheetId: s.sheet_id, rollNo: s.roll_no, hubId: s.hub_id, batchId: s.batch_id, reviewId: item.id, imageKey: qKey },
      },
    });
    return 'CORRUPT' as const;
  });
}

/** Consumer entry: validates the payload (a malformed job can never succeed -> DLQ) and runs the read. */
export async function handleReadJob(d: ScanDeps, payload: unknown): Promise<ReadOutcome> {
  const parsed = ReadJob.safeParse(payload);
  if (!parsed.success) throw new PermanentError(`bad scan.read job: ${parsed.error.message.slice(0, 200)}`);
  return readSheetJob(d, parsed.data);
}
