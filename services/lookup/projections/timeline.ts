import type { Envelope } from '@ph/contracts';
import type { Tx } from '@ph/kernel';
import { mapTimeline } from '../timelinemap';
import type { TimelineEntry } from '../timelinemap';
import type { Apply } from './common';
import { chunked, lockRebuildShared, ms } from './common';

/** Centre names for human-readable titles; unknown centres fall back to their id (timeline titles are best effort, ids are in `detail`). */
async function centreNames(db: Tx, env: Envelope): Promise<Map<string, string>> {
  const p = env.payload as any;
  const ids = new Set<string>();
  if (env.type === 'seat.assigned') for (const i of p.items) [i.centreId, i.previous?.centreId].forEach((c) => c && ids.add(c));
  if (env.type === 'attendance.recorded') ids.add(p.centreId);
  if (ids.size === 0) return new Map();
  const { rows } = await db.query(`select centre_id, name from centres where exam_id = $1 and centre_id = any($2::text[])`, [env.examId, [...ids]]);
  return new Map(rows.map((r) => [r.centre_id as string, r.name as string]));
}

/**
 * Appends the timeline entries of one event. Idempotent on (exam, source event id, candidate, kind): a redelivered message, or
 * the same event replayed from the ledger, adds nothing.
 */
export const applyTimeline: Apply = async (db, _deps, env, opts) => {
  await lockRebuildShared(db, env.examId, opts);
  ms(env.occurredAt, `${env.type} occurredAt`);
  const names = await centreNames(db, env);
  const entries: TimelineEntry[] = mapTimeline(env, (id) => names.get(id) ?? id);
  for (const part of chunked(entries, 1000)) {
    await db.query(
      `insert into timeline (exam_id, candidate_id, at, kind, title, detail, trace_id, source_id)
       select $1, u.candidate_id, u.at, u.kind, u.title, u.detail::jsonb, $2, $3
         from unnest($4::text[], $5::timestamptz[], $6::text[], $7::text[], $8::text[]) as u(candidate_id, at, kind, title, detail)
       on conflict on constraint timeline_source_uq do nothing`,
      [env.examId, env.traceId, env.id, part.map((e) => e.candidateId), part.map((e) => e.at.toISOString()), part.map((e) => e.kind), part.map((e) => e.title), part.map((e) => JSON.stringify(e.detail))],
    );
  }
};
