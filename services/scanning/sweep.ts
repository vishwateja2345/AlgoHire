import { QUEUES } from '@ph/contracts';
import { enqueue, uuidv5, withTx } from '@ph/kernel';
import { readJobId } from './domain';
import type { ScanDeps } from './deps';

/**
 * Safety net for "no sheet is lost": a sheet that has been RECEIVED for more than `olderThanMs` of real time
 * is read again. The read job normally exists (it is enqueued with the sheet), so this only matters when a
 * job was dropped on the floor by operations (purged queue, DLQ drained without redrive...). Job ids are
 * bucketed by sweep window, so repeated sweeps in one window enqueue one job per sheet, and the worker is
 * idempotent anyway.
 */
export async function sweepStuckReads(d: ScanDeps, olderThanMs = 10 * 60_000, limit = 500): Promise<number> {
  const bucket = Math.floor(Date.now() / olderThanMs);
  return withTx(d.pool, async (tx) => {
    const stuck = await tx.query<{ exam_id: string; sheet_id: string; roll_no: string; image_sha256: string; image_key: string }>(
      `select s.exam_id, s.sheet_id, s.roll_no, s.image_sha256, s.image_key
         from sheets s join sheet_images i on i.exam_id = s.exam_id and i.roll_no = s.roll_no and i.image_sha256 = s.image_sha256
        where s.status = 'RECEIVED' and not s.voided and i.created_at < now() - ($1::int * interval '1 millisecond')
        order by i.created_at limit $2`,
      [olderThanMs, limit],
    );
    for (const s of stuck.rows) {
      await enqueue(tx, {
        queue: QUEUES.jobsScan,
        examId: s.exam_id,
        key: s.sheet_id,
        id: uuidv5(`${readJobId(s.exam_id, s.roll_no, s.image_sha256)}:sweep:${bucket}`),
        payload: { examId: s.exam_id, rollNo: s.roll_no, sheetId: s.sheet_id, imageSha256: s.image_sha256, imageKey: s.image_key },
      });
    }
    return stuck.rows.length;
  });
}
