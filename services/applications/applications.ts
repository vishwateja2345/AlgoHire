import { AppError, conflict, emit, notFound, sha256, unprocessable, withTx } from '@ph/kernel';
import type { Tx } from '@ph/kernel';
import { Bulkhead, BulkheadFullError } from './bulkhead';
import { dateOfIso } from './dates';
import type { Deps } from './deps';
import { incomplete, validationError, windowClosed } from './errors';
import { firstShiftStartMs } from './exam';
import { requireExam } from './exams';
import type { ExamRow } from './exams';
import { MAX_PHOTO_BYTES, PHOTO_BUCKET, detectImage, photoKey } from './photo';
import type { DetectedImage } from './photo';
import { normalizeDraft, validateForSubmit } from './profile';
import type { DraftProfileInput } from './profile';
import { rollNoOf } from './rolls';
import { APP_COLUMNS, applicationView, emptyApplicationView, feeDueOf, photoOf } from './rows';
import type { AppRow, PhotoRef } from './rows';

const assertWindowOpen = (exam: ExamRow, nowMs: number): void => {
  if (nowMs >= Date.parse(exam.config.applicationClosesAt)) throw windowClosed(exam.config.applicationClosesAt);
};

/** Why a non-draft application refuses a profile edit. */
const lockedBecause = (status: string): AppError =>
  status === 'WITHDRAWN'
    ? conflict('this application was withdrawn', 'APPLICATION_WITHDRAWN')
    : conflict('the application is already submitted; only the photo can still change', 'ALREADY_SUBMITTED');

/* ---------------------------------------------------------------- read / draft */

export async function getMine(d: Deps, examId: string, candidateId: string) {
  const exam = await requireExam(d.pool, examId);
  const nowMs = d.clock.nowMs(examId);
  const { rows } = await d.pool.query<AppRow>(`select ${APP_COLUMNS} from applications where exam_id = $1 and candidate_id = $2`, [examId, candidateId]);
  return rows[0] ? applicationView(rows[0], exam.config, nowMs) : emptyApplicationView(examId, candidateId, exam.config, nowMs);
}

/**
 * Saves (merges) the draft profile. One statement: an upsert whose DO UPDATE only applies to DRAFT rows, so a save can
 * never touch an application that a concurrent submit has just frozen - the row lock orders them.
 */
export async function saveDraft(d: Deps, examId: string, candidateId: string, input: DraftProfileInput) {
  const exam = await requireExam(d.pool, examId);
  const nowMs = d.clock.nowMs(examId);
  assertWindowOpen(exam, nowMs);
  const { patch, clear, issues } = normalizeDraft(input, dateOfIso(d.clock.iso(examId)));
  if (issues.length > 0) throw validationError(issues);
  const { rows } = await d.pool.query<AppRow>(
    `insert into applications (exam_id, candidate_id, profile) values ($1, $2, $3::jsonb)
     on conflict (exam_id, candidate_id) do update
        set profile = (applications.profile || excluded.profile) - $4::text[], updated_at = now()
      where applications.status = 'DRAFT'
     returning ${APP_COLUMNS}`,
    [examId, candidateId, JSON.stringify(patch), clear],
  );
  if (rows[0]) return applicationView(rows[0], exam.config, nowMs);
  const cur = await d.pool.query<{ status: string }>(`select status from applications where exam_id = $1 and candidate_id = $2`, [examId, candidateId]);
  throw lockedBecause(cur.rows[0]?.status ?? 'SUBMITTED');
}

/* ---------------------------------------------------------------- photo */

/**
 * Stores a new photo version. Under the candidate's row lock: pick version = current + 1, write the object, point the
 * row at it, and - for a SUBMITTED/COMPLETE application - emit `application.photo_updated` in the same transaction.
 *  - Order matters for crashes: the object is written BEFORE the row points at it, so the row never references a missing
 *    object; a crash in between leaves an unreferenced `v<n>` that the next upload simply overwrites.
 *  - Uploading the bytes the application already has is a no-op (a retried request must not mint a version and a card reissue).
 */
export async function uploadPhoto(d: Deps, examId: string, candidateId: string, bytes: Buffer | undefined): Promise<{ photo: PhotoRef; unchanged: boolean }> {
  const exam = await requireExam(d.pool, examId);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new AppError(400, 'EMPTY_BODY', 'send the image bytes as the raw request body');
  if (bytes.length > MAX_PHOTO_BYTES) throw new AppError(413, 'PAYLOAD_TOO_LARGE', `photos can be at most ${MAX_PHOTO_BYTES} bytes`);
  const img = detectImage(bytes);
  if (!img) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'the photo must be a PNG or JPEG image');
  const digest = sha256(bytes);

  // The object store is called inside the transaction, so a hanging store would tie up connections: bound them.
  return photoBulkhead
    .run(() => storePhoto(d, exam, examId, candidateId, bytes, img, digest))
    .catch((e) => {
      if (e instanceof BulkheadFullError) throw new AppError(503, 'BUSY', 'photo uploads are busy, retry in a moment');
      throw e;
    });
}

const envInt = (name: string, def: number): number => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : def;
};
const photoBulkhead = new Bulkhead(envInt('PHOTO_UPLOAD_CONCURRENCY', 6), envInt('PHOTO_UPLOAD_QUEUE', 200));

async function storePhoto(d: Deps, exam: ExamRow, examId: string, candidateId: string, bytes: Buffer, img: DetectedImage, digest: string): Promise<{ photo: PhotoRef; unchanged: boolean }> {
  return withTx(d.pool, async (tx) => {
    const nowMs = d.clock.nowMs(examId);
    const lock = () => tx.query<AppRow>(`select ${APP_COLUMNS} from applications where exam_id = $1 and candidate_id = $2 for update`, [examId, candidateId]);
    let row = (await lock()).rows[0];
    if (!row) {
      assertWindowOpen(exam, nowMs); // a photo may start the draft, but not after the window closed
      await tx.query(`insert into applications (exam_id, candidate_id) values ($1, $2) on conflict do nothing`, [examId, candidateId]);
      row = (await lock()).rows[0]!; // ours, or the one a concurrent first upload just created
    }
    if (row.status === 'WITHDRAWN') throw conflict('this application was withdrawn', 'APPLICATION_WITHDRAWN');
    if (row.status === 'DRAFT') assertWindowOpen(exam, nowMs);
    else if (nowMs >= firstShiftStartMs(exam.config)) throw conflict('the exam has started; photos can no longer change', 'EXAM_STARTED');

    const current = photoOf(row);
    if (current && current.sha256 === digest) return { photo: current, unchanged: true };

    const version = row.photo_version + 1;
    const key = photoKey(examId, candidateId, version, img.ext);
    await d.store.put(PHOTO_BUCKET, key, bytes, img.contentType);
    await tx.query(`update applications set photo_key = $3, photo_version = $4, photo_sha256 = $5, updated_at = now() where exam_id = $1 and candidate_id = $2`, [
      examId,
      candidateId,
      key,
      version,
      digest,
    ]);
    const photo: PhotoRef = { key, version, sha256: digest };
    if (row.status === 'SUBMITTED' || row.status === 'COMPLETE') {
      await emit(tx, { type: 'application.photo_updated', examId, payload: { candidateId, rollNo: row.roll_no!, photo, updatedAt: d.clock.iso(examId) } });
    }
    return { photo, unchanged: false };
  });
}

export async function getPhotoRef(d: Deps, examId: string, candidateId: string): Promise<PhotoRef | null> {
  await requireExam(d.pool, examId);
  const { rows } = await d.pool.query<Pick<AppRow, 'photo_key' | 'photo_version' | 'photo_sha256'>>(
    `select photo_key, photo_version, photo_sha256 from applications where exam_id = $1 and candidate_id = $2`,
    [examId, candidateId],
  );
  return rows[0] ? photoOf(rows[0]) : null;
}

/* ---------------------------------------------------------------- submit */

export interface SubmitResult {
  rollNo: string;
  status: 'SUBMITTED' | 'COMPLETE';
  feeDue: { amountPaise: number };
}

/**
 * Submits the application (idempotent). Everything happens in one transaction under the application's row lock:
 * validate -> take the next roll number from the counter -> status SUBMITTED -> `application.submitted`. So
 *  - two concurrent submits of one application serialise on the row lock and the loser just reads the winner's result,
 *  - a failed/rolled-back submit gives its roll number back (the counter increment is in the same transaction),
 *  - the roll number, the status and the event exist together or not at all.
 */
export async function submit(d: Deps, examId: string, candidateId: string): Promise<SubmitResult> {
  const exam = await requireExam(d.pool, examId);
  return withTx(d.pool, async (tx) => {
    const { rows } = await tx.query<AppRow>(`select ${APP_COLUMNS} from applications where exam_id = $1 and candidate_id = $2 for update`, [examId, candidateId]);
    const row = rows[0];
    if (!row) throw incomplete([{ path: 'profile', message: 'nothing saved yet' }, { path: 'photo', message: 'required to submit' }]);
    if (row.status === 'WITHDRAWN') throw conflict('this application was withdrawn', 'APPLICATION_WITHDRAWN');
    if (row.status !== 'DRAFT') return { rollNo: row.roll_no!, status: row.status, feeDue: feeDueOf(row, exam.config.feePaise)! };

    assertWindowOpen(exam, d.clock.nowMs(examId));
    const check = validateForSubmit(row.profile, dateOfIso(d.clock.iso(examId)));
    const issues = check.ok ? [] : [...check.issues];
    if (!row.photo_key) issues.push({ path: 'photo', message: 'upload a photo before submitting' });
    if (!check.ok || issues.length > 0) throw incomplete(issues);

    let seq = await nextRollSeq(tx, examId);
    if (seq === null) {
      await tx.query(`insert into roll_counters (exam_id, next) values ($1, 1) on conflict do nothing`, [examId]);
      seq = await nextRollSeq(tx, examId);
    }
    if (seq === null) throw new AppError(500, 'NO_COUNTER', 'roll number counter is missing');
    const rollNo = rollNoOf(seq);
    const submittedAt = d.clock.iso(examId);
    const up = await tx.query(
      `update applications set status = 'SUBMITTED', roll_no = $3, roll_seq = $4, submitted_at = $5, updated_at = now()
        where exam_id = $1 and candidate_id = $2 and status = 'DRAFT'`,
      [examId, candidateId, rollNo, seq, submittedAt],
    );
    if (up.rowCount !== 1) throw new AppError(500, 'SUBMIT_LOST', 'application changed under its row lock');
    await emit(tx, {
      type: 'application.submitted',
      examId,
      payload: { candidateId, rollNo, name: check.profile.name, submittedAt, waiverClaim: check.profile.waiverClaim },
    });
    return { rollNo, status: 'SUBMITTED', feeDue: { amountPaise: exam.config.feePaise } };
  });
}

/** Takes the next number; the row lock held until commit is what serialises submitters and makes the sequence gap-free. */
async function nextRollSeq(tx: Tx, examId: string): Promise<number | null> {
  const r = await tx.query<{ seq: number }>(`update roll_counters set next = next + 1 where exam_id = $1 returning next - 1 as seq`, [examId]);
  return r.rows[0]?.seq ?? null;
}

/* ---------------------------------------------------------------- withdraw */

export interface WithdrawResult {
  candidateId: string;
  rollNo: string;
  status: 'WITHDRAWN';
  reason: string | null;
  alreadyWithdrawn: boolean;
}

/** Withdraws a SUBMITTED/COMPLETE application (idempotent): status WITHDRAWN and `application.withdrawn` in one transaction. */
export async function withdraw(d: Deps, examId: string, candidateId: string, reason: string): Promise<WithdrawResult> {
  await requireExam(d.pool, examId);
  return withTx(d.pool, async (tx) => {
    const { rows } = await tx.query<AppRow>(`select ${APP_COLUMNS} from applications where exam_id = $1 and candidate_id = $2 for update`, [examId, candidateId]);
    const row = rows[0];
    if (!row) throw notFound('there is no application for this candidate', 'APPLICATION_NOT_FOUND');
    if (row.status === 'WITHDRAWN') return { candidateId, rollNo: row.roll_no!, status: 'WITHDRAWN', reason: row.withdraw_reason, alreadyWithdrawn: true };
    if (row.status === 'DRAFT') throw unprocessable('only a submitted application can be withdrawn; an unsubmitted draft is simply abandoned', 'NOT_SUBMITTED');
    const up = await tx.query(
      `update applications set status = 'WITHDRAWN', withdrawn_at = $3, withdraw_reason = $4, updated_at = now()
        where exam_id = $1 and candidate_id = $2 and status in ('SUBMITTED', 'COMPLETE')`,
      [examId, candidateId, d.clock.iso(examId), reason],
    );
    if (up.rowCount !== 1) throw new AppError(500, 'WITHDRAW_LOST', 'application changed under its row lock');
    await emit(tx, { type: 'application.withdrawn', examId, payload: { candidateId, rollNo: row.roll_no!, reason } });
    return { candidateId, rollNo: row.roll_no!, status: 'WITHDRAWN', reason, alreadyWithdrawn: false };
  });
}
