import { emit } from '@ph/kernel';
import type { Queryable, Tx } from '@ph/kernel';
import type { Envelope, PayloadOf } from '@ph/contracts';
import { scoreSheet, validateResponses } from '@ph/domain';
import { keyCache, loadExam, lockKeysShared } from './db';
import type { Deps } from './db';

export interface SheetSnapshot {
  sheetId: string;
  shift: number;
  responses: string;
  contentRev: number;
}

/**
 * Scores a sheet against EVERY key version known right now (one row per version). Safe to repeat, to race with
 * a re-score chunk, and to run for an old revision after a newer one landed: the primary key allows one score per
 * (sheet, version) and a row is only replaced by a score of a newer sheet revision (WHERE + trigger).
 * Catching up on older versions as well keeps "every eligible sheet has a score at every version" true no
 * matter when the sheet arrived.
 */
export async function scoreAtKnownVersions(db: Queryable, deps: Deps, examId: string, s: SheetSnapshot): Promise<number> {
  const exam = await loadExam(db, examId);
  const versions = (await db.query(`select version from key_sets where exam_id = $1 order by version`, [examId])).rows.map((r) => r.version as number);
  const ver: number[] = [];
  const raw: number[] = [];
  const correct: number[] = [];
  const wrong: number[] = [];
  const blank: number[] = [];
  const bonus: number[] = [];
  const outcome: string[] = [];
  for (const v of versions) {
    const key = await keyCache.get(db, examId, v);
    const answers = key?.get(s.shift);
    if (!answers) continue; // no key for this paper in that version: the sheet stays unscored (coverage reports it)
    const r = scoreSheet(s.responses, answers, exam.marking);
    ver.push(v);
    raw.push(r.rawX100);
    correct.push(r.correct);
    wrong.push(r.wrong);
    blank.push(r.blank);
    bonus.push(r.bonus);
    outcome.push(r.outcome);
  }
  if (ver.length === 0) return 0;
  const res = await db.query(
    `insert into scores (exam_id, sheet_id, key_version, raw_x100, correct, wrong, blank, bonus, outcome, sheet_rev, scored_at)
     select $1, $2, u.v, u.raw, u.c, u.w, u.b, u.bo, u.o, $3, $4
       from unnest($5::int[], $6::int[], $7::int[], $8::int[], $9::int[], $10::int[], $11::text[]) as u(v, raw, c, w, b, bo, o)
     on conflict (exam_id, sheet_id, key_version) do update set raw_x100 = excluded.raw_x100, correct = excluded.correct, wrong = excluded.wrong,
       blank = excluded.blank, bonus = excluded.bonus, outcome = excluded.outcome, sheet_rev = excluded.sheet_rev, scored_at = excluded.scored_at
       where scores.sheet_rev < excluded.sheet_rev`,
    [examId, s.sheetId, s.contentRev, deps.clock.iso(examId), ver, raw, correct, wrong, blank, bonus, outcome],
  );
  return res.rowCount ?? 0;
}

export type IngestOutcome = 'NEW' | 'REREAD' | 'DUPLICATE' | 'STALE';

/**
 * sheet.read: upsert the sheet and score it against every known key version, in ONE transaction (cheap: one
 * paper, ~150 characters). Scoring never waits for the review queue; a sheet that is not read yet simply does not exist here.
 *  - the same read twice: nothing changes (no new revision, no new score);
 *  - a re-read with different content (human correction, second image kept): a new revision, scores replaced;
 *  - an OLDER read arriving after a newer one (retry tiers reorder messages): ignored (last write wins by occurredAt).
 */
export async function ingestSheetRead(db: Tx, deps: Deps, env: Envelope<PayloadOf<'sheet.read'>>): Promise<{ outcome: IngestOutcome; scores: number; rev: number }> {
  const p = env.payload;
  const examId = env.examId;
  await lockKeysShared(db, examId);
  const exam = await loadExam(db, examId);
  const error = validateResponses(p.responses, exam.questionsPerShift, exam.options);

  const up = await db.query(
    `insert into sheets (exam_id, sheet_id, candidate_id, roll_no, shift, responses, response_error, image_key, image_sha256, read_by, read_at, content_rev)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1)
     on conflict (exam_id, sheet_id) do update set candidate_id = excluded.candidate_id, roll_no = excluded.roll_no, shift = excluded.shift,
       responses = excluded.responses, response_error = excluded.response_error, image_key = excluded.image_key, image_sha256 = excluded.image_sha256,
       read_by = excluded.read_by, read_at = excluded.read_at, content_rev = sheets.content_rev + 1, updated_at = now()
     where (sheets.read_at is null or sheets.read_at <= excluded.read_at)
       and (sheets.responses is distinct from excluded.responses or sheets.shift is distinct from excluded.shift
            or sheets.image_key is distinct from excluded.image_key or sheets.image_sha256 is distinct from excluded.image_sha256)
     returning content_rev, scorable, (xmax = 0) as inserted`,
    [examId, p.sheetId, p.candidateId, p.rollNo, p.shift, p.responses, error, p.imageKey, p.imageSha256, p.readBy, env.occurredAt],
  );
  if (up.rowCount === 0) {
    const cur = (await db.query(`select responses, image_sha256, content_rev from sheets where exam_id = $1 and sheet_id = $2`, [examId, p.sheetId])).rows[0];
    const same = cur.responses === p.responses && cur.image_sha256 === p.imageSha256;
    return { outcome: same ? 'DUPLICATE' : 'STALE', scores: 0, rev: cur.content_rev };
  }
  const row = up.rows[0];
  await db.query(
    `insert into sheet_revisions (exam_id, sheet_id, rev, shift, responses, response_error, image_key, image_sha256, read_by, read_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict do nothing`,
    [examId, p.sheetId, row.content_rev, p.shift, p.responses, error, p.imageKey, p.imageSha256, p.readBy, env.occurredAt],
  );
  if (error) {
    await emit(db, {
      type: 'ops.alert',
      examId,
      payload: { kind: 'MALFORMED_SHEET', severity: 'warning', service: 'scoring', subject: p.rollNo, message: `sheet ${p.sheetId} (${p.rollNo}) cannot be scored: ${error}; final normalisation is blocked until it is re-read`, ref: { sheetId: p.sheetId, imageKey: p.imageKey } },
    });
    return { outcome: row.inserted ? 'NEW' : 'REREAD', scores: 0, rev: row.content_rev };
  }
  const scores = row.scorable ? await scoreAtKnownVersions(db, deps, examId, { sheetId: p.sheetId, shift: p.shift, responses: p.responses, contentRev: row.content_rev }) : 0;
  return { outcome: row.inserted ? 'NEW' : 'REREAD', scores, rev: row.content_rev };
}

/**
 * sheet.flagged / cleared / voided: flip eligibility. The next normalisation run reflects it (its input digest
 * differs). flagged/cleared are last-write-wins by occurredAt so a reordered pair converges to the same state;
 * void is permanent. A flag may arrive before the sheet itself: a stub row remembers it.
 * A sheet that becomes eligible is scored at once (cleared) against every known version.
 */
export async function applyEligibility(db: Tx, deps: Deps, env: Envelope<PayloadOf<'sheet.flagged'> | PayloadOf<'sheet.cleared'> | PayloadOf<'sheet.voided'>>): Promise<void> {
  const examId = env.examId;
  await lockKeysShared(db, examId);
  if (env.type === 'sheet.voided') {
    const p = env.payload as PayloadOf<'sheet.voided'>;
    await db.query(
      `insert into sheets (exam_id, sheet_id, candidate_id, roll_no, voided, void_reason) values ($1, $2, $3, $4, true, $5)
       on conflict (exam_id, sheet_id) do update set voided = true, void_reason = coalesce(sheets.void_reason, excluded.void_reason), updated_at = now() where not sheets.voided`,
      [examId, p.sheetId, p.candidateId, p.rollNo, p.reason],
    );
    return;
  }
  const flagged = env.type === 'sheet.flagged';
  const p = env.payload as PayloadOf<'sheet.flagged'> | PayloadOf<'sheet.cleared'>;
  const r = await db.query(
    `insert into sheets (exam_id, sheet_id, candidate_id, roll_no, eligible, flag_reason, elig_at) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (exam_id, sheet_id) do update set eligible = excluded.eligible, flag_reason = excluded.flag_reason, elig_at = excluded.elig_at, updated_at = now()
       where sheets.elig_at is null or sheets.elig_at <= excluded.elig_at
     returning eligible, scorable, shift, responses, response_error, content_rev`,
    [examId, p.sheetId, p.candidateId, p.rollNo, !flagged, flagged ? (p as PayloadOf<'sheet.flagged'>).reason : null, env.occurredAt],
  );
  const row = r.rows[0];
  if (row && !flagged && row.scorable && !row.response_error) {
    await scoreAtKnownVersions(db, deps, examId, { sheetId: p.sheetId, shift: row.shift, responses: row.responses, contentRev: row.content_rev });
  }
}
