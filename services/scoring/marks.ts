import type { Queryable } from '@ph/kernel';
import { explainChange } from '@ph/domain';
import { keyCache, loadExam } from './db';
import { buildExplain } from './explain';
import type { MarkSide, RunStats } from './explain';

export interface SheetRow {
  sheet_id: string;
  candidate_id: string;
  roll_no: string;
  shift: number | null;
  responses: string | null;
  response_error: string | null;
  image_key: string | null;
  image_sha256: string | null;
  content_rev: number;
  eligible: boolean;
  flag_reason: string | null;
  voided: boolean;
  scorable: boolean;
}

export async function findSheetByRoll(db: Queryable, examId: string, rollNo: string): Promise<SheetRow | null> {
  return ((await db.query(`select * from sheets where exam_id = $1 and roll_no = $2 order by content_rev desc limit 1`, [examId, rollNo])).rows[0] as SheetRow | undefined) ?? null;
}
export async function findSheetByCandidate(db: Queryable, examId: string, candidateId: string): Promise<SheetRow | null> {
  return ((await db.query(`select * from sheets where exam_id = $1 and candidate_id = $2 order by content_rev desc limit 1`, [examId, candidateId])).rows[0] as SheetRow | undefined) ?? null;
}

/**
 * Everything the platform can say about one candidate's marks, for the results desk (`staff`) or for the
 * candidate themselves (`candidate`):
 *  - rawHistory: the raw marks per key version, and for each version after the first WHY they moved (key changes
 *    that touched this candidate, with their effect; deltas sum to the raw delta).
 *  - marks: for each (key version, spec version) the normalised marks of the latest run, with the full trace
 *    {sheetId, imageKey, imageSha256, keyVersion, specVersion, normRunId} and the explanation against the
 *    previous different state (key reasons + how the normalisation parameters moved).
 * A candidate is never shown the normalised marks of a FINAL run before results has published it (results are
 * published at the announced minute, for everyone at once); provisional marks and raw marks are theirs to see.
 */
export async function buildMarksView(db: Queryable, examId: string, sheet: SheetRow, audience: 'staff' | 'candidate') {
  const exam = await loadExam(db, examId);
  const [scoreRows, normRows, revRows, publishedRows] = await Promise.all([
    db.query(`select * from scores where exam_id = $1 and sheet_id = $2 order by key_version`, [examId, sheet.sheet_id]),
    db.query(
      `select m.*, r.final, r.state, r.run_seq, r.input_digest, r.stats, r.created_at as run_created_at
         from norm_marks m join norm_runs r on r.norm_run_id = m.norm_run_id
        where m.exam_id = $1 and m.sheet_id = $2 and r.computed_at is not null order by r.run_seq`,
      [examId, sheet.sheet_id],
    ),
    db.query(`select rev, responses, image_key, image_sha256, read_by, read_at from sheet_revisions where exam_id = $1 and sheet_id = $2 order by rev`, [examId, sheet.sheet_id]),
    db.query(`select norm_run_id from published_runs where exam_id = $1 and published_at is not null and norm_run_id is not null`, [examId]),
  ]);
  const published = new Set<string>(publishedRows.rows.map((r) => r.norm_run_id));
  const revisions = new Map<number, { responses: string; imageKey: string; imageSha256: string }>(
    revRows.rows.map((r) => [r.rev, { responses: r.responses, imageKey: r.image_key, imageSha256: r.image_sha256 }]),
  );

  const versions = new Set<number>([...scoreRows.rows.map((r) => r.key_version as number), ...normRows.rows.map((r) => r.key_version as number)]);
  const keys = new Map<number, Map<number, string[]>>();
  for (const v of versions) {
    const k = await keyCache.get(db, examId, v);
    if (k) keys.set(v, k);
  }
  const keyAt = (v: number) => (sheet.shift === null ? undefined : keys.get(v)?.get(sheet.shift));

  // A sheet that is flagged (absent candidate, conflicting upload, no seat) or voided is NOT scored, as far as anybody can tell. Scores computed before the
  // flag reached us (sheet.read and sheet.flagged are consumed concurrently, and a flag can also arrive after the scoring) stay in the append-only table
  // but are not shown; the history comes back with the sheet when the flag is cleared.
  const scored = sheet.eligible && !sheet.voided;

  // raw marks per key version and why they changed
  const rawHistory = (scored ? scoreRows.rows : []).map((r, i, all) => {
    const before = i > 0 ? all[i - 1] : null;
    let change: { fromKeyVersion: number; rawDeltaX100: number; reasons: ReturnType<typeof explainChange> } | null = null;
    const rev = revisions.get(r.sheet_rev);
    const pk = before ? keyAt(before.key_version) : undefined;
    const ck = keyAt(r.key_version);
    if (before && before.sheet_rev === r.sheet_rev && rev && pk && ck) {
      change = { fromKeyVersion: before.key_version, rawDeltaX100: r.raw_x100 - before.raw_x100, reasons: explainChange(rev.responses, pk, ck, exam.marking) };
    }
    return {
      keyVersion: r.key_version as number,
      rawX100: r.raw_x100 as number,
      correct: r.correct as number,
      wrong: r.wrong as number,
      blank: r.blank as number,
      bonus: r.bonus as number,
      scoredAt: (r.scored_at as Date).toISOString(),
      trace: { sheetId: sheet.sheet_id, sheetRev: r.sheet_rev as number, imageKey: rev?.imageKey ?? null, imageSha256: rev?.imageSha256 ?? null, keyVersion: r.key_version as number },
      changeFromPrevious: change,
    };
  });

  // normalised marks: what this audience may see, one entry per (key version, spec version), latest run wins
  const visible = normRows.rows.filter((r) => {
    if (audience === 'staff') return true;
    if (r.state !== 'DONE') return false;
    return !r.final || published.has(r.norm_run_id);
  });
  const latestPer = new Map<string, (typeof visible)[number]>();
  for (const r of visible) latestPer.set(`${r.key_version}:${r.spec_version}`, r); // ordered by run_seq: later overwrites
  const entries = [...latestPer.values()].sort((a, b) => Number(a.run_seq) - Number(b.run_seq));
  const marks = entries.map((e) => {
    const prevRow = [...visible].reverse().find((m) => Number(m.run_seq) < Number(e.run_seq) && !(m.key_version === e.key_version && m.spec_version === e.spec_version && m.input_digest === e.input_digest));
    const side = (m: typeof e): MarkSide => ({ keyVersion: m.key_version, specVersion: m.spec_version, rawX100: m.raw_x100, normalisedX100: m.normalised_x100, sheetRev: m.sheet_rev, stats: m.stats as RunStats });
    const rev = revisions.get(e.sheet_rev);
    const explain =
      prevRow && rev && sheet.shift !== null
        ? buildExplain({ shift: sheet.shift, responses: rev.responses, marking: exam.marking, cur: side(e), prev: side(prevRow), keyAt })
        : null;
    return {
      keyVersion: e.key_version as number,
      specVersion: e.spec_version as number,
      normRunId: e.norm_run_id as string,
      final: e.final as boolean,
      state: e.state as string,
      published: published.has(e.norm_run_id),
      shift: e.shift as number,
      rawX100: e.raw_x100 as number,
      correct: e.correct as number,
      wrong: e.wrong as number,
      blank: e.blank as number,
      bonus: e.bonus as number,
      normalisedX100: e.normalised_x100 as number,
      computedFor: (e.run_created_at as Date).toISOString(),
      trace: {
        sheetId: sheet.sheet_id,
        imageKey: rev?.imageKey ?? null,
        imageSha256: rev?.imageSha256 ?? null,
        keyVersion: e.key_version as number,
        specVersion: e.spec_version as number,
        normRunId: e.norm_run_id as string,
      },
      explain,
    };
  });

  return {
    examId,
    rollNo: sheet.roll_no,
    candidateId: sheet.candidate_id,
    shift: sheet.shift,
    sheet: {
      sheetId: sheet.sheet_id,
      imageKey: sheet.image_key,
      imageSha256: sheet.image_sha256,
      revision: sheet.content_rev,
      eligible: sheet.eligible && !sheet.voided,
      flagReason: sheet.flag_reason,
      voided: sheet.voided,
      responseError: sheet.response_error,
    },
    rawHistory,
    marks,
  };
}
