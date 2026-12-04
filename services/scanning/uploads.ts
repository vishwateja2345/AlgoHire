import { createHash, randomUUID } from 'node:crypto';
import { QUEUES } from '@ph/contracts';
import { AppError, TransientError, conflict, emit, enqueue, notFound, unprocessable, withTx } from '@ph/kernel';
import type { Pool, Queryable, Tx } from '@ph/kernel';
import { BUCKET, MAX_CHUNK_BYTES, MAX_ROLLS_INLINE, conflictImageKey, primaryImageKey, readJobId, rescanImageKey, sheetIdOf } from './domain';
import { Semaphore, withTimeout } from './deps';
import type { ScanDeps } from './deps';
import { scanUploadBytes, scanUploads } from './metrics';

/**
 * Accepting a sheet holds a database connection (and the roll lock) across an object-store write. Bounding how many
 * run at once keeps connections free for everything else when the object store is slow, instead of letting every
 * pooled connection end up waiting on it.
 */
const acceptGate = new Semaphore(Number(process.env.SCAN_ACCEPT_CONCURRENCY ?? 6));
import { Staging } from './staging';
import { autoResolve, lockSheet, openReviewItem, reconcileFlags } from './sheetstate';

/**
 * Resumable, idempotent upload protocol. The guarantee (invariant 4): however a hub misbehaves or the
 * platform crashes, every roll that was fully uploaded ends up with exactly one sheet row, its bytes
 * in the object store, exactly one read job per working image, and nothing was overwritten.
 *
 *   session     POST .../sheets      one row per (batch, roll, sha256): re-posting returns the same session
 *   chunks      PATCH /uploads/:id   staged in Redis with an atomic compare-and-append (offset == STRLEN)
 *   accept      last chunk           verify SHA-256 -> ONE transaction under pg_advisory_xact_lock(exam:roll):
 *                                    decide (new / duplicate / conflict / replacement), write the object,
 *                                    insert sheet + image rows, enqueue the read job, complete the session
 *
 * Why the lock: the object key `<exam>/<roll>.png` is written by S3 PUT, which cannot be made
 * conditional. Serialising per roll guarantees that key is only ever written while no sheet row points
 * at it, so a concurrent upload with different bytes can never replace the bytes of a stored sheet.
 * A crash anywhere leaves either nothing (rolled back; the hub retries) or a complete sheet.
 */

export class OffsetMismatchError extends AppError {
  constructor(
    public readonly offset: number,
    public readonly size: number,
  ) {
    super(409, 'OFFSET_MISMATCH', `server offset is ${offset}`, { offset, size });
  }
}

export interface UploadRow {
  upload_id: string;
  exam_id: string;
  hub_id: string;
  batch_id: string;
  roll_no: string;
  sha256: string;
  size: number;
  state: 'OPEN' | 'COMPLETE' | 'ABORTED';
  outcome: 'STORED' | 'REPLACED' | 'DUPLICATE' | 'CONFLICT' | null;
}

export interface UploadView {
  uploadId: string;
  examId: string;
  hubId: string;
  batchId: string;
  rollNo: string;
  sheetId: string;
  sha256: string;
  size: number;
  /** durable state of the session */
  state: UploadRow['state'];
  /** what the hub should do: OPEN = keep sending, COMPLETE = done, DUPLICATE = nothing to send, CONFLICT = a different image exists (bytes are kept as a second image) */
  status: 'OPEN' | 'COMPLETE' | 'DUPLICATE' | 'CONFLICT';
  outcome: UploadRow['outcome'];
  offset: number;
}

export interface BatchView {
  examId: string;
  hubId: string;
  batchId: string;
  state: 'OPEN' | 'COMPLETE';
  expected: number;
  stored: number;
  missing: number;
  duplicatesIgnored: number;
  conflicts: number;
  createdAt: string;
  completedAt: string | null;
  storedRolls?: string[];
  storedRollsTruncated?: boolean;
}

/* ------------------------------------------------------------------ batches */

interface BatchRow {
  expected: number;
  state: 'OPEN' | 'COMPLETE';
  created_at: Date;
  completed_at: Date | null;
  stored: number;
  duplicates: number;
  conflicts: number;
}

const BATCH_SQL = `
  select b.expected, b.state, b.created_at, b.completed_at,
         (select count(distinct u.roll_no) from uploads u where u.exam_id = b.exam_id and u.hub_id = b.hub_id and u.batch_id = b.batch_id and u.state = 'COMPLETE')::int as stored,
         (select count(*) from uploads u where u.exam_id = b.exam_id and u.hub_id = b.hub_id and u.batch_id = b.batch_id and u.outcome = 'DUPLICATE')::int
           + (select coalesce(sum(u.reposts), 0) from uploads u where u.exam_id = b.exam_id and u.hub_id = b.hub_id and u.batch_id = b.batch_id)::int as duplicates,
         (select count(*) from uploads u where u.exam_id = b.exam_id and u.hub_id = b.hub_id and u.batch_id = b.batch_id and u.outcome = 'CONFLICT')::int as conflicts
    from batches b where b.exam_id = $1 and b.hub_id = $2 and b.batch_id = $3`;

export async function getBatch(q: Queryable, examId: string, hubId: string, batchId: string, withRolls = true): Promise<BatchView | null> {
  const r = (await (q as Pool).query<BatchRow>(BATCH_SQL, [examId, hubId, batchId])).rows[0];
  if (!r) return null;
  const view: BatchView = {
    examId,
    hubId,
    batchId,
    state: r.state,
    expected: r.expected,
    stored: r.stored,
    missing: Math.max(0, r.expected - r.stored),
    duplicatesIgnored: r.duplicates,
    conflicts: r.conflicts,
    createdAt: r.created_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
  };
  if (withRolls) {
    const rolls = await (q as Pool).query<{ roll_no: string }>(
      `select distinct roll_no from uploads where exam_id = $1 and hub_id = $2 and batch_id = $3 and state = 'COMPLETE' order by roll_no limit $4`,
      [examId, hubId, batchId, MAX_ROLLS_INLINE + 1],
    );
    view.storedRolls = rolls.rows.slice(0, MAX_ROLLS_INLINE).map((x) => x.roll_no);
    view.storedRollsTruncated = rolls.rows.length > MAX_ROLLS_INLINE;
  }
  return view;
}

/** Idempotent create-or-get. Re-posting never resets state; changing `expected` is refused (use a new batch id). */
export async function ensureBatch(d: ScanDeps, a: { examId: string; hubId: string; batchId: string; expected: number }): Promise<{ view: BatchView; created: boolean }> {
  const ins = await d.pool.query(`insert into batches (exam_id, hub_id, batch_id, expected, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing`, [
    a.examId,
    a.hubId,
    a.batchId,
    a.expected,
    d.clock.iso(a.examId),
  ]);
  const view = (await getBatch(d.pool, a.examId, a.hubId, a.batchId))!;
  if (view.expected !== a.expected) throw conflict(`batch ${a.batchId} already exists with expectedSheets=${view.expected}; use a new batchId for a different plan`, 'BATCH_EXPECTED_MISMATCH', { expected: view.expected });
  return { view, created: ins.rowCount === 1 };
}

export async function completeBatch(d: ScanDeps, a: { examId: string; hubId: string; batchId: string }): Promise<BatchView & { alreadyComplete: boolean }> {
  const alreadyComplete = await withTx(d.pool, async (tx) => {
    const b = (await tx.query<{ expected: number; state: string }>(`select expected, state from batches where exam_id = $1 and hub_id = $2 and batch_id = $3 for update`, [a.examId, a.hubId, a.batchId])).rows[0];
    if (!b) throw notFound('batch not found', 'BATCH_NOT_FOUND');
    if (b.state === 'COMPLETE') return true;
    const v = (await getBatch(tx, a.examId, a.hubId, a.batchId, false))!;
    if (v.stored < b.expected) {
      throw conflict(`batch is incomplete: ${v.stored} of ${b.expected} sheets stored`, 'BATCH_INCOMPLETE', { expected: b.expected, stored: v.stored, missing: b.expected - v.stored });
    }
    await tx.query(`update batches set state = 'COMPLETE', completed_at = $4 where exam_id = $1 and hub_id = $2 and batch_id = $3 and state = 'OPEN'`, [a.examId, a.hubId, a.batchId, d.clock.iso(a.examId)]);
    await emit(tx, {
      type: 'batch.completed',
      examId: a.examId,
      key: `${a.hubId}/${a.batchId}`,
      payload: { hubId: a.hubId, batchId: a.batchId, expected: b.expected, stored: v.stored, duplicatesIgnored: v.duplicatesIgnored },
    });
    return false;
  });
  return { ...(await getBatch(d.pool, a.examId, a.hubId, a.batchId))!, alreadyComplete };
}

/* ------------------------------------------------------------------ sessions */

const viewOf = (row: UploadRow, offset: number, advisoryConflict = false, repost = false): UploadView => {
  const status: UploadView['status'] =
    row.state === 'COMPLETE'
      ? repost || row.outcome === 'DUPLICATE'
        ? 'DUPLICATE'
        : row.outcome === 'CONFLICT'
          ? 'CONFLICT'
          : 'COMPLETE'
      : advisoryConflict
        ? 'CONFLICT'
        : 'OPEN';
  return {
    uploadId: row.upload_id,
    examId: row.exam_id,
    hubId: row.hub_id,
    batchId: row.batch_id,
    rollNo: row.roll_no,
    sheetId: sheetIdOf(row.exam_id, row.roll_no),
    sha256: row.sha256,
    size: row.size,
    state: row.state,
    status,
    outcome: row.outcome,
    offset: row.state === 'COMPLETE' ? row.size : offset,
  };
};

export async function loadUpload(q: Queryable, uploadId: string): Promise<UploadRow | undefined> {
  return (await (q as Pool).query<UploadRow>(`select * from uploads where upload_id = $1`, [uploadId])).rows[0];
}

/** A session still being filled is advisory-"CONFLICT" when the roll already has a different, pending-or-read image. */
async function describe(d: ScanDeps, row: UploadRow, repost = false): Promise<UploadView> {
  if (row.state === 'COMPLETE') return viewOf(row, row.size, false, repost);
  const offset = await new Staging(d.redis).offset(row.upload_id);
  const s = (await d.pool.query<{ status: string; image_sha256: string }>(`select status, image_sha256 from sheets where exam_id = $1 and roll_no = $2`, [row.exam_id, row.roll_no])).rows[0];
  return viewOf(row, offset, !!s && s.image_sha256 !== row.sha256 && (s.status === 'RECEIVED' || s.status === 'READ'));
}

export async function getUploadView(d: ScanDeps, uploadId: string): Promise<UploadView | null> {
  const row = await loadUpload(d.pool, uploadId);
  return row ? describe(d, row) : null;
}

/**
 * Creates (or returns) the session for (batch, roll, sha256).
 *   - the same content is already stored for the roll (from any hub, any batch) -> DUPLICATE, nothing to send
 *   - otherwise OPEN; whether the bytes become a new sheet, a replacement or a second image is decided
 *     when they arrive, under the roll lock (the world may change while the hub is sending).
 */
export async function openUpload(
  d: ScanDeps,
  a: { examId: string; hubId: string; batchId: string; rollNo: string; sha256: string; size: number },
): Promise<{ view: UploadView; created: boolean }> {
  let created = false;
  let repost = false;
  const row = await withTx(d.pool, async (tx) => {
    created = false;
    repost = false;
    const batch = (await tx.query<{ state: string }>(`select state from batches where exam_id = $1 and hub_id = $2 and batch_id = $3`, [a.examId, a.hubId, a.batchId])).rows[0];
    if (!batch) throw notFound(`batch ${a.batchId} does not exist for hub ${a.hubId}; create it first`, 'BATCH_NOT_FOUND');
    const existing = (await tx.query<UploadRow>(`select * from uploads where exam_id = $1 and hub_id = $2 and batch_id = $3 and roll_no = $4 and sha256 = $5`, [a.examId, a.hubId, a.batchId, a.rollNo, a.sha256])).rows[0];
    if (existing) {
      if (existing.size !== a.size) throw unprocessable('this upload session was declared with a different size', 'SIZE_MISMATCH', { size: existing.size });
      if (existing.state === 'ABORTED') {
        const re = await tx.query<UploadRow>(`update uploads set state = 'OPEN' where upload_id = $1 and state = 'ABORTED' returning *`, [existing.upload_id]);
        return re.rows[0] ?? existing;
      }
      if (existing.state === 'COMPLETE') {
        // the hub is sending something that is already stored (it uploaded this batch before): nothing to send, and it is counted
        repost = true;
        await tx.query(`update uploads set reposts = reposts + 1 where upload_id = $1`, [existing.upload_id]);
      }
      return existing;
    }
    const known = (await tx.query(`select 1 from sheet_images where exam_id = $1 and roll_no = $2 and image_sha256 = $3`, [a.examId, a.rollNo, a.sha256])).rowCount === 1;
    if (batch.state === 'COMPLETE' && !known) throw conflict(`batch ${a.batchId} is complete; start a new batch for additional sheets`, 'BATCH_CLOSED');
    const nowIso = d.clock.iso(a.examId);
    const ins = await tx.query<UploadRow>(
      `insert into uploads (upload_id, exam_id, hub_id, batch_id, roll_no, sha256, size, state, outcome, completed_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (exam_id, hub_id, batch_id, roll_no, sha256) do nothing returning *`,
      [randomUUID(), a.examId, a.hubId, a.batchId, a.rollNo, a.sha256, a.size, known ? 'COMPLETE' : 'OPEN', known ? 'DUPLICATE' : null, known ? nowIso : null],
    );
    if (ins.rows[0]) {
      created = true;
      if (known) {
        await tx.query(`insert into uploads_log (upload_id, exam_id, hub_id, batch_id, roll_no, sha256, outcome, detail, at) values ($1, $2, $3, $4, $5, $6, 'DUPLICATE', $7::jsonb, $8)`, [
          ins.rows[0].upload_id,
          a.examId,
          a.hubId,
          a.batchId,
          a.rollNo,
          a.sha256,
          JSON.stringify({ at: 'session' }),
          nowIso,
        ]);
      }
      return ins.rows[0];
    }
    // a concurrent identical request created it first
    return (await tx.query<UploadRow>(`select * from uploads where exam_id = $1 and hub_id = $2 and batch_id = $3 and roll_no = $4 and sha256 = $5`, [a.examId, a.hubId, a.batchId, a.rollNo, a.sha256])).rows[0]!;
  });
  return { view: await describe(d, row, repost), created };
}

export async function abortUpload(d: ScanDeps, uploadId: string): Promise<UploadView | null> {
  const r = await d.pool.query<UploadRow>(`update uploads set state = 'ABORTED' where upload_id = $1 and state = 'OPEN' returning *`, [uploadId]);
  if (r.rows[0]) await new Staging(d.redis).clear(uploadId);
  return getUploadView(d, uploadId);
}

/* ------------------------------------------------------------------ chunks */

/**
 * Appends a chunk at `offset`. Returns the session view; when the last byte arrives the upload is
 * verified and accepted in the same call. A request that carries no data at offset == size re-triggers
 * acceptance (a hub resuming after the server died between "last byte staged" and "sheet stored").
 */
export async function appendChunk(d: ScanDeps, uploadId: string, offset: number, data: Buffer): Promise<UploadView> {
  const up = await loadUpload(d.pool, uploadId);
  if (!up) throw notFound('upload not found', 'UPLOAD_NOT_FOUND');
  if (up.state === 'COMPLETE') return viewOf(up, up.size);
  if (data.length > MAX_CHUNK_BYTES) throw new AppError(413, 'PAYLOAD_TOO_LARGE', `chunk larger than ${MAX_CHUNK_BYTES} bytes`);
  const staging = new Staging(d.redis);
  const r = await staging.append(up.upload_id, offset, data, up.size);
  if (!r.ok) {
    if (r.reason === 'OVERFLOW') throw unprocessable(`chunk would exceed the declared size of ${up.size} bytes`, 'CHUNK_OVERFLOW', { offset: r.offset, size: up.size });
    // the world may have moved on: if someone completed the upload meanwhile, say so instead of an offset error
    const fresh = await loadUpload(d.pool, uploadId);
    if (fresh?.state === 'COMPLETE') return viewOf(fresh, fresh.size);
    throw new OffsetMismatchError(r.offset, up.size);
  }
  if (r.offset < up.size) {
    scanUploadBytes.inc(data.length);
    return viewOf(up, r.offset);
  }
  scanUploadBytes.inc(data.length);
  return finalizeUpload(d, up);
}

/** Verifies the staged bytes and accepts them. Safe to call any number of times, concurrently. */
export async function finalizeUpload(d: ScanDeps, up: UploadRow): Promise<UploadView> {
  const staging = new Staging(d.redis);
  const bytes = await staging.read(up.upload_id);
  if (!bytes || bytes.length !== up.size) {
    const fresh = await loadUpload(d.pool, up.upload_id);
    if (fresh?.state === 'COMPLETE') return viewOf(fresh, fresh.size);
    throw new OffsetMismatchError(bytes?.length ?? 0, up.size);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== up.sha256) {
    await staging.clear(up.upload_id);
    throw unprocessable('SHA-256 of the received bytes does not match the declared hash; start the upload again from offset 0', 'CHECKSUM_MISMATCH', { offset: 0, size: up.size });
  }
  const outcome = await acceptGate.run(() => acceptImage(d, up, bytes));
  scanUploads.inc({ outcome });
  await staging.clear(up.upload_id).catch(() => undefined);
  const done = (await loadUpload(d.pool, up.upload_id))!;
  return { ...viewOf(done, done.size), outcome };
}

/* ------------------------------------------------------------------ accept */

async function acceptImage(d: ScanDeps, up: UploadRow, bytes: Buffer): Promise<NonNullable<UploadRow['outcome']>> {
  const { exam_id: examId, roll_no: rollNo, sha256: sha } = up;
  const sheetId = sheetIdOf(examId, rollNo);
  const nowIso = d.clock.iso(examId);
  const put = (key: string) =>
    withTimeout(d.store.put(BUCKET, key, bytes, 'image/png'), 20_000, `object store put ${key}`).catch((e: Error) => {
      throw new TransientError(`object store unavailable: ${e.message}`); // the hub retries; nothing was committed
    });

  return withTx(d.pool, async (tx: Tx) => {
    await tx.query(`select set_config('lock_timeout', '15s', true)`);
    await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${examId}:${rollNo}`]);

    const cur = (await tx.query<UploadRow>(`select * from uploads where upload_id = $1 for update`, [up.upload_id])).rows[0]!;
    if (cur.state === 'COMPLETE') return cur.outcome!; // completing twice is a no-op

    const sheet = await lockSheet(tx, examId, rollNo);
    const known = sheet ? (await tx.query(`select 1 from sheet_images where exam_id = $1 and roll_no = $2 and image_sha256 = $3`, [examId, rollNo, sha])).rowCount === 1 : false;
    const image = (role: string, key: string, working: boolean) =>
      tx.query(
        `insert into sheet_images (exam_id, roll_no, image_sha256, image_key, role, size, hub_id, batch_id, upload_id, working_since) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [examId, rollNo, sha, key, role, up.size, up.hub_id, up.batch_id, up.upload_id, working ? nowIso : null],
      );
    const readJob = (key: string) =>
      enqueue(tx, { queue: QUEUES.jobsScan, examId, key: sheetId, id: readJobId(examId, rollNo, sha), payload: { examId, rollNo, sheetId, imageSha256: sha, imageKey: key } });

    let outcome: NonNullable<UploadRow['outcome']>;
    let detail: Record<string, unknown> = {};

    if (known) {
      outcome = 'DUPLICATE';
      detail = { at: 'accept' };
    } else if (!sheet) {
      const key = primaryImageKey(examId, rollNo);
      await put(key);
      const ins = await tx.query(
        `insert into sheets (exam_id, sheet_id, roll_no, image_key, image_sha256, status, hub_id, batch_id, received_at, updated_at)
         values ($1, $2, $3, $4, $5, 'RECEIVED', $6, $7, $8, $8) on conflict (exam_id, roll_no) do nothing`,
        [examId, sheetId, rollNo, key, sha, up.hub_id, up.batch_id, nowIso],
      );
      if (ins.rowCount !== 1) throw new TransientError('a sheet row for this roll appeared concurrently; retrying'); // impossible under the lock; the constraint is the backstop
      await image('WORKING', key, true);
      await readJob(key);
      outcome = 'STORED';
    } else if (sheet.voided || sheet.status === 'RECEIVED' || sheet.status === 'READ') {
      // a different image for a roll that has a usable (or deliberately voided) sheet: keep the first as the working
      // image, keep these bytes aside, and let a human decide. Nothing is overwritten.
      const key = conflictImageKey(examId, rollNo, sha);
      await put(key);
      await image('SECOND', key, false);
      if (!sheet.voided) {
        await openReviewItem(tx, sheet, 'CONFLICTING_UPLOAD', { firstSha256: sheet.image_sha256, secondSha256: sha, hubId: up.hub_id, batchId: up.batch_id }, nowIso);
        await reconcileFlags(tx, sheet, nowIso);
      }
      outcome = 'CONFLICT';
      detail = { firstSha256: sheet.image_sha256, voided: sheet.voided };
    } else {
      // the existing sheet is CORRUPT or UNREADABLE: this is a rescan and replaces it (the old bytes stay stored).
      // The primary key may only be reused when NO image of this roll is registered there: a superseded image (e.g. the
      // blurred first scan) can still live at it even though the current working image does not.
      const primary = primaryImageKey(examId, rollNo);
      const primaryTaken = (await tx.query(`select 1 from sheet_images where exam_id = $1 and roll_no = $2 and image_key = $3`, [examId, rollNo, primary])).rowCount === 1;
      const key = primaryTaken ? rescanImageKey(examId, rollNo, sha) : primary;
      await put(key);
      await tx.query(`update sheet_images set role = 'SUPERSEDED' where exam_id = $1 and roll_no = $2 and role = 'WORKING'`, [examId, rollNo]);
      await image('WORKING', key, true);
      await tx.query(
        `update sheets set image_key = $3, image_sha256 = $4, status = 'RECEIVED', responses = null, read_by = null, review_id = null, confidence = null, reason = null,
                           shift = null, hub_id = $5, batch_id = $6, updated_at = $7
          where exam_id = $1 and sheet_id = $2`,
        [examId, sheetId, key, sha, up.hub_id, up.batch_id, nowIso],
      );
      await autoResolve(tx, examId, sheetId, ['UNREADABLE', 'CORRUPT'], 'RESCAN_RECEIVED', nowIso);
      await readJob(key);
      outcome = 'REPLACED';
      detail = { previousStatus: sheet.status, previousSha256: sheet.image_sha256 };
    }

    await tx.query(`update uploads set state = 'COMPLETE', outcome = $2, completed_at = $3 where upload_id = $1`, [up.upload_id, outcome, nowIso]);
    await tx.query(`insert into uploads_log (upload_id, exam_id, hub_id, batch_id, roll_no, sha256, outcome, detail, at) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`, [
      up.upload_id,
      examId,
      up.hub_id,
      up.batch_id,
      rollNo,
      sha,
      outcome,
      JSON.stringify(detail),
      nowIso,
    ]);
    return outcome;
  });
}
