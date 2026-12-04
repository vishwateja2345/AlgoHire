import { withTx } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { latestVersion, lockExamExclusive } from './db';
import { decideFiled } from './objections';

/**
 * Safety net, not the main path: an objection that is FILED although a newer version (or finalisation) already
 * exists can only happen through a bug or an operator action outside the normal flow. Deciding it is idempotent
 * (rows are moved once), so sweeping is always safe.
 */
export async function sweepStuckObjections(ctx: ServiceContext): Promise<number> {
  const exams = await ctx.pool.query(`select distinct exam_id from objections where status = 'FILED'`);
  let decided = 0;
  for (const { exam_id: examId } of exams.rows as Array<{ exam_id: string }>) {
    decided += await withTx(ctx.pool, async (tx) => {
      await lockExamExclusive(tx, examId);
      const latest = await latestVersion(tx, examId);
      if (!latest) return 0;
      const stuck = await tx.query(`select 1 from objections where exam_id = $1 and status = 'FILED' and (filed_against_version < $2 or $3::boolean) limit 1`, [examId, latest.version, latest.finalisedAt !== null]);
      if (stuck.rowCount === 0) return 0;
      const r = await decideFiled(tx, { clock: ctx.clock }, examId, latest.version);
      if (r.decided > 0) ctx.log.warn({ examId, ...r }, 'sweeper decided objections that were still FILED');
      return r.decided;
    });
  }
  return decided;
}
