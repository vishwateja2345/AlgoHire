import { z } from 'zod';
import { AppError, Reply, STREAMED, TransientError, created, forbidden, notFound, route, unavailable } from '@ph/kernel';
import type { Ctx, RouteDef } from '@ph/kernel';
import { MAX_IMAGE_BYTES } from '@ph/domain';
import { BUCKET, MAX_CHUNK_BYTES } from './domain';
import type { ScanDeps } from './deps';
import { applyAttendance } from './attendance';
import { coverage, invariants, summary } from './coverage';
import { rollCall } from './rollcall';
import { ResolveBody, claimItem, getItem, listItems, resolveItem } from './review';
import { OffsetMismatchError, abortUpload, appendChunk, completeBatch, ensureBatch, getBatch, getUploadView, loadUpload, openUpload } from './uploads';

// examId and hubId end up in object keys and logs: only safe characters
const ExamId = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/, 'letters, digits and . _ : -');
const HubId = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/, 'letters, digits and . _ : -');
const BatchId = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/, 'letters, digits and . _ : -');
const RollNo = z.string().regex(/^[0-9A-Za-z-]{1,32}$/, 'roll number');
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'lowercase hex SHA-256');
const Uuid = z.string().uuid();
const Iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'ISO-8601 timestamp');

/** Hub tokens are scoped to their own hub; operators (scanning_ops, admin, service) may act for any hub. */
function hubAccess(c: Ctx, hubId: string): void {
  const p = c.principal!;
  if (p.role === 'hub' && p.hubId !== hubId) throw forbidden(`this token belongs to hub ${p.hubId ?? '(none)'}, not ${hubId}`);
}

/** A centre's own account reads and records its own centre only; operators may act for any centre. */
function centreAccess(c: Ctx, centreId: string): void {
  const p = c.principal!;
  if (p.role === 'centre' && p.centreId !== centreId) throw forbidden(`this token belongs to centre ${p.centreId ?? '(none)'}, not ${centreId}`);
}

/** Infrastructure trouble is "retry later" (503), never a 500 that looks like a bug. */
function guard<T>(fn: (c: Ctx) => Promise<T>): (c: Ctx) => Promise<T> {
  return async (c) => {
    try {
      return await fn(c);
    } catch (e) {
      if (e instanceof TransientError) throw unavailable(e.message, 'RETRY_LATER');
      if ((e as { code?: string }).code === '55P03') throw unavailable('the sheet is being processed by another request; retry', 'BUSY');
      // Redis (upload staging) unreachable
      if (e instanceof Error && (e.name === 'MaxRetriesPerRequestError' || /Connection is closed|ECONNREFUSED|Stream isn't writeable/.test(e.message))) throw unavailable('upload staging is unavailable; retry', 'RETRY_LATER');
      throw e;
    }
  };
}

const offsetHeaders = (offset: number) => ({ 'Upload-Offset': String(offset) });

export function routes(d: ScanDeps): RouteDef[] {
  const BATCH_TAG = ['Scanning: hub upload'];
  const REVIEW_TAG = ['Scanning: review queue'];

  return [
    /* ------------------------------------------------------------ hub upload protocol */
    route({
      method: 'post',
      path: '/api/v1/hubs/:hubId/batches',
      summary: 'Create (or fetch) an upload batch; a restarted hub learns what is already stored',
      description:
        'Idempotent on (examId, hubId, batchId): re-posting never resets state and returns the current counts plus the roll numbers already stored, so a hub that crashed can continue instead of starting over. ' +
        'Re-posting with a different expectedSheets is refused (409): use a new batchId for a different plan.',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ hubId: HubId }),
      body: z.object({ examId: ExamId, batchId: BatchId, expectedSheets: z.number().int().min(0).max(100_000) }),
      handler: guard(async (c) => {
        const { hubId } = c.params as { hubId: string };
        hubAccess(c, hubId);
        const b = c.body as { examId: string; batchId: string; expectedSheets: number };
        const { view, created: isNew } = await ensureBatch(d, { examId: b.examId, hubId, batchId: b.batchId, expected: b.expectedSheets });
        return isNew ? created(view) : view;
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/hubs/:hubId/batches',
      summary: 'List the batches of a hub',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ hubId: HubId }),
      query: z.object({ examId: ExamId }),
      handler: guard(async (c) => {
        const { hubId } = c.params as { hubId: string };
        hubAccess(c, hubId);
        const { examId } = c.query as { examId: string };
        const ids = await d.pool.query<{ batch_id: string }>(`select batch_id from batches where exam_id = $1 and hub_id = $2 order by created_at, batch_id limit 1000`, [examId, hubId]);
        const batches = await Promise.all(ids.rows.map((r) => getBatch(d.pool, examId, hubId, r.batch_id, false)));
        return { examId, hubId, batches };
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/hubs/:hubId/batches/:batchId',
      summary: 'Batch status: counts and the roll numbers already stored (what is missing is planned minus stored)',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ hubId: HubId, batchId: BatchId }),
      query: z.object({ examId: ExamId }),
      handler: guard(async (c) => {
        const { hubId, batchId } = c.params as { hubId: string; batchId: string };
        hubAccess(c, hubId);
        const view = await getBatch(d.pool, (c.query as { examId: string }).examId, hubId, batchId);
        if (!view) throw notFound('batch not found', 'BATCH_NOT_FOUND');
        return view;
      }),
    }),
    route({
      method: 'post',
      path: '/api/v1/hubs/:hubId/batches/:batchId/sheets',
      summary: 'Start (or resume) the upload of one sheet image',
      description:
        'Returns an upload session {uploadId, offset, status}. status DUPLICATE: the same image (SHA-256) is already stored for this roll, from any hub or batch, nothing to send. ' +
        'OPEN: send the bytes with PATCH /api/v1/uploads/:uploadId. CONFLICT: a different image already exists for the roll; the bytes are still accepted, kept as a second image and a human decides. ' +
        'If the existing sheet is corrupt or unreadable the new image replaces it (a rescan). Posting the same (roll, sha256) again returns the same session.',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ hubId: HubId, batchId: BatchId }),
      body: z.object({ examId: ExamId, rollNo: RollNo, sha256: Sha256, size: z.number().int().min(1).max(MAX_IMAGE_BYTES) }),
      handler: guard(async (c) => {
        const { hubId, batchId } = c.params as { hubId: string; batchId: string };
        hubAccess(c, hubId);
        const b = c.body as { examId: string; rollNo: string; sha256: string; size: number };
        const { view, created: isNew } = await openUpload(d, { ...b, hubId, batchId });
        return isNew ? new Reply(201, view, offsetHeaders(view.offset)) : new Reply(200, view, offsetHeaders(view.offset));
      }),
    }),
    route({
      method: 'post',
      path: '/api/v1/hubs/:hubId/batches/:batchId/complete',
      summary: 'Declare a batch complete (every expected sheet is stored); emits batch.completed once',
      description: '409 BATCH_INCOMPLETE with the missing count when fewer distinct sheets than expected are stored. Calling it again after success is a no-op.',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ hubId: HubId, batchId: BatchId }),
      body: z.object({ examId: ExamId }),
      handler: guard(async (c) => {
        const { hubId, batchId } = c.params as { hubId: string; batchId: string };
        hubAccess(c, hubId);
        try {
          return await completeBatch(d, { examId: (c.body as { examId: string }).examId, hubId, batchId });
        } catch (e) {
          if (e instanceof AppError && e.code === 'BATCH_INCOMPLETE') {
            const details = e.details as { expected: number; stored: number; missing: number };
            // `missing` is also at the top level: it is what a hub needs to act on
            return new Reply(409, { error: { code: e.code, message: e.message, details }, ...details, traceId: c.traceId });
          }
          throw e;
        }
      }),
    }),
    route({
      method: 'patch',
      path: '/api/v1/uploads/:uploadId',
      summary: 'Append a chunk of an upload at Upload-Offset (resumable; the last chunk stores the sheet)',
      description:
        'Raw bytes (max 4 MB per request) with header `Upload-Offset: <n>`. If n differs from the server offset the answer is 409 OFFSET_MISMATCH with the offset to continue from. ' +
        'When the last byte arrives the SHA-256 is verified (422 CHECKSUM_MISMATCH clears the staged bytes) and the sheet is stored. An empty PATCH at offset == size re-triggers storing. ' +
        'Patching an upload that is already complete is a no-op that returns its outcome.',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ uploadId: Uuid }),
      rawBody: true,
      maxBodyBytes: MAX_CHUNK_BYTES,
      handler: guard(async (c) => {
        const { uploadId } = c.params as { uploadId: string };
        await ownUpload(c, uploadId);
        const hdr = c.req.header('upload-offset');
        const offset = hdr === undefined ? NaN : Number(hdr);
        if (!Number.isInteger(offset) || offset < 0) throw new AppError(400, 'BAD_UPLOAD_OFFSET', 'header Upload-Offset must be a non-negative integer');
        const data = Buffer.isBuffer(c.raw) ? c.raw : Buffer.alloc(0);
        try {
          const view = await appendChunk(d, uploadId, offset, data);
          return new Reply(200, view, offsetHeaders(view.offset));
        } catch (e) {
          if (e instanceof OffsetMismatchError) {
            return new Reply(409, { error: { code: 'OFFSET_MISMATCH', message: e.message, details: { offset: e.offset, size: e.size } }, offset: e.offset, size: e.size, traceId: c.traceId }, offsetHeaders(e.offset));
          }
          throw e;
        }
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/uploads/:uploadId',
      summary: 'Upload progress: how many bytes the server has (resume from here)',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ uploadId: Uuid }),
      handler: guard(async (c) => {
        const { uploadId } = c.params as { uploadId: string };
        await ownUpload(c, uploadId);
        const view = await getUploadView(d, uploadId);
        if (!view) throw notFound('upload not found', 'UPLOAD_NOT_FOUND');
        return new Reply(200, view, offsetHeaders(view.offset));
      }),
    }),
    route({
      method: 'delete',
      path: '/api/v1/uploads/:uploadId',
      summary: 'Abandon an unfinished upload (staged bytes are dropped; posting the same sheet again re-opens it)',
      tags: BATCH_TAG,
      auth: ['hub', 'scanning_ops'],
      params: z.object({ uploadId: Uuid }),
      handler: guard(async (c) => {
        const { uploadId } = c.params as { uploadId: string };
        await ownUpload(c, uploadId);
        return abortUpload(d, uploadId);
      }),
    }),

    /* ------------------------------------------------------------ attendance */
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/attendance',
      summary: 'Record attendance from a centre (last write wins by device time, not by arrival)',
      description:
        'Entries carry the device time `recordedAt`. For each roll the entry with the latest recordedAt wins (ties: later arrival), so a batch uploaded hours late or out of order converges to the same state as an in-order one. ' +
        'The answer is 200 with a per-entry result: APPLIED (effective status changed), UPDATED (newer timestamp, same status), STALE (older than what is stored), REJECTED (roll not seated at this centre / unknown). ' +
        'Sheets already read for a candidate who is now ABSENT are flagged (not scored); a flag clears itself when the candidate is marked PRESENT again.',
      tags: ['Scanning: attendance'],
      auth: ['centre', 'scanning_ops'],
      params: z.object({ examId: ExamId }),
      body: z.object({
        centreId: z.string().min(1).max(32),
        entries: z.array(z.object({ rollNo: RollNo, status: z.enum(['PRESENT', 'ABSENT']), recordedAt: Iso })).min(1).max(5000),
      }),
      handler: guard(async (c) => {
        const { examId } = c.params as { examId: string };
        const b = c.body as { centreId: string; entries: Array<{ rollNo: string; status: 'PRESENT' | 'ABSENT'; recordedAt: string }> };
        centreAccess(c, b.centreId);
        return applyAttendance(d, examId, b);
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/attendance/roll-call',
      summary: 'The roll of one centre: every seat with its attendance so far (exam-day check-in)',
      description:
        'Every ACTIVE seat of the centre with the roll number, seat number, shift and the attendance recorded for it: PRESENT, ABSENT or null (not marked yet), with the device time it was recorded. ' +
        'Per-shift totals come with it. Only roll numbers and seat numbers leave this service, never a name or a photo. An attendance record counts only while it still describes the candidate\'s current seat. ' +
        'A centre account may read its own centre only (403 otherwise); reviewers and scanning operations may read any. Optional `shift` limits the roll to one shift.',
      tags: ['Scanning: attendance'],
      auth: ['centre', 'scanning_ops', 'reviewer'],
      params: z.object({ examId: ExamId }),
      query: z.object({ centreId: z.string().min(1).max(32), shift: z.coerce.number().int().min(1).max(9).optional() }),
      response: '{examId, centreId, shifts:[{shift, seats, present, absent, notMarked}], rows:[{rollNo, seatNo, shift, status: PRESENT|ABSENT|null, recordedAt}]}',
      handler: guard(async (c) => {
        const { examId } = c.params as { examId: string };
        const q = c.query as { centreId: string; shift?: number };
        centreAccess(c, q.centreId);
        c.res.setHeader('cache-control', 'no-store');
        return rollCall(d, examId, q.centreId, q.shift);
      }),
    }),

    /* ------------------------------------------------------------ review queue */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/review/items',
      summary: 'The human review queue (unreadable, corrupt, absent-conflict, conflicting upload, not allocated)',
      description: 'Newest last; page with `cursor` (the nextCursor of the previous page). state OPEN includes claims that expired (10 minutes on the exam clock); UNRESOLVED = OPEN + CLAIMED.',
      tags: REVIEW_TAG,
      auth: ['reviewer', 'scanning_ops'],
      params: z.object({ examId: ExamId }),
      query: z.object({
        kind: z.enum(['UNREADABLE', 'CORRUPT', 'ABSENT_CONFLICT', 'CONFLICTING_UPLOAD', 'NOT_ALLOCATED']).optional(),
        state: z.enum(['OPEN', 'CLAIMED', 'RESOLVED', 'UNRESOLVED']).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50),
        cursor: z.coerce.number().int().min(0).optional(),
      }),
      handler: guard(async (c) => {
        const q = c.query as { kind?: 'UNREADABLE'; state?: 'OPEN'; limit: number; cursor?: number };
        return listItems(d, (c.params as { examId: string }).examId, q);
      }),
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/review/items/:id/claim',
      summary: 'Claim a review item for 10 minutes (exam clock); 409 if somebody else holds a live claim',
      tags: REVIEW_TAG,
      auth: ['reviewer', 'scanning_ops'],
      params: z.object({ examId: ExamId, id: Uuid }),
      handler: guard(async (c) => {
        const p = c.params as { examId: string; id: string };
        return claimItem(d, p.examId, p.id, c.principal!.sub);
      }),
    }),
    route({
      method: 'post',
      path: '/api/v1/exams/:examId/review/items/:id/resolve',
      summary: 'Resolve a review item (body depends on its kind); resolving twice is idempotent',
      description:
        'UNREADABLE {answers: string of questionsPerShift chars A-D, - or *, shift?, imageSha256?} makes the sheet READ (read by HUMAN) and announces it. ' +
        'ABSENT_CONFLICT {decision: ACCEPT_SHEET | REJECT_SHEET}: ACCEPT corrects attendance to PRESENT (manual record) and clears the flag, REJECT voids the sheet. ' +
        'CORRUPT {decision: AWAIT_RESCAN | VOID}. CONFLICTING_UPLOAD {keep: FIRST | SECOND}: SECOND swaps the working image and reads it again. ' +
        'NOT_ALLOCATED {decision: VOID | ASSIGN, rollNo?}: ASSIGN without rollNo confirms the allocation now exists; with rollNo it re-homes the sheet onto that roll. ' +
        'The same decision again returns the stored resolution; a different one gets 409 ALREADY_RESOLVED.',
      tags: REVIEW_TAG,
      auth: ['reviewer', 'scanning_ops'],
      params: z.object({ examId: ExamId, id: Uuid }),
      body: ResolveBody,
      handler: guard(async (c) => {
        const p = c.params as { examId: string; id: string };
        const out = await resolveItem(d, p.examId, p.id, c.principal!.sub, c.req.body ?? {});
        return new Reply(200, out.item, out.replayed ? { 'idempotent-replay': 'true' } : {});
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/review/items/:id',
      summary: 'One review item',
      tags: REVIEW_TAG,
      auth: ['reviewer', 'scanning_ops'],
      params: z.object({ examId: ExamId, id: Uuid }),
      handler: guard(async (c) => {
        const p = c.params as { examId: string; id: string };
        const item = await getItem(d, p.examId, p.id);
        if (!item) throw notFound('review item not found', 'REVIEW_ITEM_NOT_FOUND');
        return item;
      }),
    }),

    /* ------------------------------------------------------------ sheets */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/sheets/:rollNo/image',
      summary: 'The scanned answer sheet image (reviewers, scanning staff, or the owning candidate)',
      description: 'Streams the working image. Staff may pass `sha256` to fetch any stored image of the roll (e.g. the second image of a conflicting upload). Anybody else, including other candidates, gets 404.',
      tags: ['Scanning: sheets'],
      auth: ['candidate', 'reviewer', 'scanning_ops'],
      params: z.object({ examId: ExamId, rollNo: RollNo }),
      query: z.object({ sha256: Sha256.optional() }),
      response: 'image/png (or application/octet-stream for a quarantined corrupt upload, staff only)',
      handler: guard(async (c) => {
        const { examId, rollNo } = c.params as { examId: string; rollNo: string };
        const { sha256 } = c.query as { sha256?: string };
        const staff = c.principal!.role !== 'candidate';
        const sheet = (await d.pool.query<{ candidate_id: string | null; image_key: string; image_sha256: string }>(`select candidate_id, image_key, image_sha256 from sheets where exam_id = $1 and roll_no = $2`, [examId, rollNo])).rows[0];
        if (!sheet || (!staff && (sheet.candidate_id !== c.principal!.sub || sha256))) throw notFound('sheet not found');
        let key = sheet.image_key;
        if (sha256 && sha256 !== sheet.image_sha256) {
          const other = (await d.pool.query<{ image_key: string }>(`select image_key from sheet_images where exam_id = $1 and roll_no = $2 and image_sha256 = $3`, [examId, rollNo, sha256])).rows[0];
          if (!other) throw notFound('image not found');
          key = other.image_key;
        }
        const isPng = key.endsWith('.png');
        if (!isPng && !staff) throw notFound('sheet not found'); // a quarantined (corrupt) upload is not an image the candidate can view
        let stream;
        try {
          stream = await d.store.stream(BUCKET, key);
        } catch {
          throw notFound('image not found');
        }
        c.res.status(200);
        c.res.setHeader('content-type', isPng ? 'image/png' : 'application/octet-stream');
        c.res.setHeader('cache-control', 'private, max-age=300');
        stream.on('error', () => c.res.destroy());
        stream.pipe(c.res);
        return STREAMED;
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/sheets/:rollNo',
      summary: 'Status of one sheet (reviewers, scanning staff, or the owning candidate)',
      tags: ['Scanning: sheets'],
      auth: ['candidate', 'reviewer', 'scanning_ops'],
      params: z.object({ examId: ExamId, rollNo: RollNo }),
      handler: guard(async (c) => {
        const { examId, rollNo } = c.params as { examId: string; rollNo: string };
        const s = (
          await d.pool.query(
            `select sheet_id, roll_no, candidate_id, shift, status, hub_id, batch_id, read_by, reason, voided, void_reason, image_sha256, received_at, read_at,
                    (select count(*)::int from review_items r where r.exam_id = s.exam_id and r.sheet_id = s.sheet_id and r.state <> 'RESOLVED') as open_items
               from sheets s where exam_id = $1 and roll_no = $2`,
            [examId, rollNo],
          )
        ).rows[0];
        if (!s || (c.principal!.role === 'candidate' && s.candidate_id !== c.principal!.sub)) throw notFound('sheet not found');
        const own = c.principal!.role === 'candidate';
        return {
          sheetId: s.sheet_id,
          rollNo: s.roll_no,
          shift: s.shift,
          status: s.voided ? 'VOID' : s.status,
          readBy: s.read_by,
          imageSha256: s.image_sha256,
          receivedAt: s.received_at,
          readAt: s.read_at,
          ...(own ? {} : { hubId: s.hub_id, batchId: s.batch_id, reason: s.reason, voided: s.voided, voidReason: s.void_reason, openReviewItems: s.open_items }),
        };
      }),
    }),

    /* ------------------------------------------------------------ summaries and internal queries */
    route({
      method: 'get',
      path: '/api/v1/exams/:examId/scanning/summary',
      summary: 'Scanning at a glance: attendance, sheets by status, open review items, batches, per-hub counts',
      tags: ['Scanning: ops'],
      auth: ['scanning_ops', 'results_officer'],
      params: z.object({ examId: ExamId }),
      handler: guard(async (c) => summary(d, (c.params as { examId: string }).examId)),
    }),
    route({
      method: 'get',
      path: '/internal/exams/:examId/coverage',
      summary: 'Is every sheet accounted for? Open review counts that gate final normalisation and publication',
      description:
        'Raw scoring of machine-read sheets never waits. Final normalisation and publication must wait until `complete` is true: no pending reads, no open unreadable/corrupt/flagged/conflicting/unallocated items, and every PRESENT candidate has a READ (or deliberately voided) sheet.',
      tags: ['Internal'],
      auth: 'service',
      params: z.object({ examId: ExamId }),
      handler: guard(async (c) => coverage(d, (c.params as { examId: string }).examId)),
    }),
    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Scanning self-check (SCAN-1 .. SCAN-12)',
      tags: ['Internal'],
      auth: 'service',
      params: z.object({ examId: ExamId }),
      handler: guard(async (c) => invariants(d, (c.params as { examId: string }).examId)),
    }),
  ];

  /** Hubs may only touch their own uploads; to everyone else an upload they do not own does not exist. */
  async function ownUpload(c: Ctx, uploadId: string): Promise<void> {
    const up = await loadUpload(d.pool, uploadId);
    if (!up || (c.principal!.role === 'hub' && up.hub_id !== c.principal!.hubId)) throw notFound('upload not found', 'UPLOAD_NOT_FOUND');
  }
}
