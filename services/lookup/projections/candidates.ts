import type { Envelope, PayloadOf } from '@ph/contracts';
import { dobHash } from '../security';
import type { Apply } from './common';
import { chunked, lockRebuildShared, ms } from './common';

/**
 * application.completed -> candidates. The date of birth is reduced to HMAC(qrSecret, rollNo:dob) before it touches the
 * database. Roll numbers are immutable here (they are the public identity); name / dob_hash follow the newest submission.
 */
export const applyCandidates: Apply = async (db, deps, env: Envelope, opts) => {
  await lockRebuildShared(db, env.examId, opts);
  const p = env.payload as PayloadOf<'application.completed'>;
  for (const part of chunked(p.items, 500)) {
    const rows = part.map((i) => ({ id: i.candidateId, roll: i.rollNo, name: i.name, hash: dobHash(deps.qrSecret, i.rollNo, i.dob), at: new Date(ms(i.submittedAt, 'application.completed submittedAt')).toISOString() }));
    const cols = [rows.map((r) => r.id), rows.map((r) => r.roll), rows.map((r) => r.name), rows.map((r) => r.hash), rows.map((r) => r.at)];
    // DO NOTHING (no conflict target): a re-delivery, or a roll number already held by someone else, never fails the whole batch
    await db.query(
      `insert into candidates (exam_id, candidate_id, roll_no, name, dob_hash, source_at)
       select $1, u.id, u.roll, u.name, u.hash, u.at from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[]) as u(id, roll, name, hash, at)
       order by u.id
       on conflict do nothing`,
      [env.examId, ...cols],
    );
    // monotone update: only a strictly newer submission replaces name / dob_hash
    await db.query(
      `update candidates c set name = u.name, dob_hash = u.hash, source_at = u.at, updated_at = now()
         from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[]) as u(id, roll, name, hash, at)
        where c.exam_id = $1 and c.candidate_id = u.id and c.roll_no = u.roll and c.source_at < u.at`,
      [env.examId, ...cols],
    );
  }
};

/** exam.created -> exams (name for QR verification pages). Newest announcement wins. */
export const applyExam: Apply = async (db, _deps, env, opts) => {
  await lockRebuildShared(db, env.examId, opts);
  const p = env.payload as PayloadOf<'exam.created'>;
  await db.query(
    `insert into exams (exam_id, name, short_name, year, shifts, source_at) values ($1, $2, $3, $4, $5::jsonb, $6)
     on conflict (exam_id) do update set name = excluded.name, short_name = excluded.short_name, year = excluded.year, shifts = excluded.shifts, source_at = excluded.source_at, updated_at = now()
      where exams.source_at < excluded.source_at`,
    [env.examId, p.name, p.shortName, p.year, JSON.stringify(p.shifts), new Date(ms(env.occurredAt, 'exam.created occurredAt')).toISOString()],
  );
};

/** centre.upserted -> centres. Last write wins by (occurredAt, event id), never by arrival order. */
export const applyCentres: Apply = async (db, _deps, env, opts) => {
  await lockRebuildShared(db, env.examId, opts);
  const p = env.payload as PayloadOf<'centre.upserted'>;
  const at = new Date(ms(env.occurredAt, 'centre.upserted occurredAt')).toISOString();
  const latest = new Map(p.items.map((c) => [c.centreId, c]));
  const items = [...latest.values()].sort((a, b) => (a.centreId < b.centreId ? -1 : 1));
  await db.query(
    `insert into centres (exam_id, centre_id, name, district, address, status, source_at, source_id)
     select $1, u.id, u.name, u.district, u.address, u.status, $2, $3 from unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) as u(id, name, district, address, status)
     on conflict (exam_id, centre_id) do update set name = excluded.name, district = excluded.district, address = excluded.address, status = excluded.status, source_at = excluded.source_at, source_id = excluded.source_id
      where (centres.source_at, centres.source_id) < (excluded.source_at, excluded.source_id)`,
    [env.examId, at, env.id, items.map((c) => c.centreId), items.map((c) => c.name), items.map((c) => c.district), items.map((c) => c.address), items.map((c) => c.status)],
  );
};
