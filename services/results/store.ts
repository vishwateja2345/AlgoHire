import { MeritDigest, meritTuple } from '@ph/domain';
import type { MeritCandidate, Ranked } from '@ph/domain';
import type { Queryable } from '@ph/kernel';
import { TUNING } from './env';

/** Set-based reads and writes of merit / selection rows (9 lakh rows must be feasible: keyset pages in, unnest chunks out). */

export interface MeritInput extends MeritCandidate {
  rawX100: number;
  shift: number;
  postPrefs: string[];
}

export interface PostSnapshot {
  postId: string;
  deptId: string;
  deptName: string;
  title: string;
  vacancies: number;
}

export interface PreviousResult {
  rank: number;
  normalisedX100: number;
  postId: string | null;
}

/** The marks of one normalisation run joined with what the application told us about each candidate. */
export async function loadInputs(db: Queryable, examId: string, normRunId: string): Promise<MeritInput[]> {
  const out: MeritInput[] = [];
  let last = '';
  for (;;) {
    const { rows } = await db.query(
      `select m.candidate_id, c.roll_no, m.normalised_x100, m.raw_x100, m.wrong, m.shift, c.dob, c.submitted_at, c.post_prefs
         from marks_in m join candidates c on c.exam_id = m.exam_id and c.candidate_id = m.candidate_id
        where m.exam_id = $1 and m.norm_run_id = $2 and m.candidate_id > $3
        order by m.candidate_id limit $4`,
      [examId, normRunId, last, TUNING.loadChunk],
    );
    for (const r of rows) {
      out.push({
        candidateId: r.candidate_id,
        rollNo: r.roll_no,
        normalisedX100: r.normalised_x100,
        rawX100: r.raw_x100,
        wrong: r.wrong,
        shift: r.shift,
        dob: r.dob,
        submittedAt: r.submitted_at,
        postPrefs: r.post_prefs,
      });
    }
    if (rows.length < TUNING.loadChunk) return out;
    last = rows[rows.length - 1].candidate_id;
  }
}

export async function loadPosts(db: Queryable, examId: string): Promise<PostSnapshot[]> {
  const { rows } = await db.query(`select post_id, dept_id, dept_name, title, vacancies from posts where exam_id = $1 order by post_id`, [examId]);
  return rows.map((r) => ({ postId: r.post_id, deptId: r.dept_id, deptName: r.dept_name, title: r.title, vacancies: r.vacancies }));
}

/** The sealed posts of an existing revision. */
export async function loadRevisionPosts(db: Queryable, examId: string, revision: number): Promise<PostSnapshot[]> {
  const { rows } = await db.query(`select post_id, dept_id, dept_name, title, vacancies from revision_posts where exam_id = $1 and revision = $2 order by post_id`, [examId, revision]);
  return rows.map((r) => ({ postId: r.post_id, deptId: r.dept_id, deptName: r.dept_name, title: r.title, vacancies: r.vacancies }));
}

/** rank / marks / post of every candidate of an existing revision (for the diff against it). */
export async function loadPrevious(db: Queryable, examId: string, revision: number): Promise<Map<string, PreviousResult>> {
  const out = new Map<string, PreviousResult>();
  let last = '';
  for (;;) {
    const { rows } = await db.query(
      `select m.candidate_id, m.rank, m.normalised_x100, s.post_id
         from merit m left join selections s on s.exam_id = m.exam_id and s.revision = m.revision and s.candidate_id = m.candidate_id
        where m.exam_id = $1 and m.revision = $2 and m.candidate_id > $3 order by m.candidate_id limit $4`,
      [examId, revision, last, TUNING.loadChunk],
    );
    for (const r of rows) out.set(r.candidate_id, { rank: r.rank, normalisedX100: r.normalised_x100, postId: r.post_id });
    if (rows.length < TUNING.loadChunk) return out;
    last = rows[rows.length - 1].candidate_id;
  }
}

export async function insertPostSnapshot(db: Queryable, examId: string, revision: number, posts: readonly PostSnapshot[]): Promise<void> {
  if (posts.length === 0) return;
  await db.query(
    `insert into revision_posts (exam_id, revision, post_id, dept_id, dept_name, title, vacancies)
     select $1::text, $2::int, t.* from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::int[]) as t(post_id, dept_id, dept_name, title, vacancies)`,
    [examId, revision, posts.map((p) => p.postId), posts.map((p) => p.deptId), posts.map((p) => p.deptName), posts.map((p) => p.title), posts.map((p) => p.vacancies)],
  );
}

/**
 * ANALYZE inside the loading transaction (it counts the transaction's own rows). A freshly bulk-loaded table has no statistics and the
 * planner then probes `selections`' foreign key to merit through the wrong one of merit's three (exam, revision, …) indexes and filters
 * every row of the revision per probe: measured 22 ms per probe at 100k rows, i.e. minutes for the ~3,200 selections of 9 lakh candidates.
 */
async function analyzeLoaded(db: Queryable, ...tables: Array<'merit' | 'selections'>): Promise<void> {
  for (const table of tables) await db.query(`analyze ${table}`);
}

/**
 * The input tables are filled by thousands of small transactions, so autovacuum may have analysed them minutes ago at a tenth of their size.
 * Without fresh statistics the result-page query (7 joins, 500 rows) hashed the whole of `marks_in` for every page: 460 ms per page at
 * 100k rows (measured), quadratic at 9 lakh. Refreshed once per staging attempt, before anything is read.
 */
export async function refreshInputStatistics(db: Queryable): Promise<void> {
  await db.query(`analyze candidates, marks_in`);
}

export async function insertMerit(db: Queryable, examId: string, revision: number, rows: ReadonlyArray<Ranked<MeritInput>>): Promise<void> {
  for (let i = 0; i < rows.length; i += TUNING.insertChunk) {
    const part = rows.slice(i, i + TUNING.insertChunk);
    await db.query(
      `insert into merit (exam_id, revision, candidate_id, roll_no, rank, position, normalised_x100, raw_x100, wrong, shift, dob)
       select $1::text, $2::int, t.* from unnest($3::text[], $4::text[], $5::int[], $6::int[], $7::int[], $8::int[], $9::int[], $10::int[], $11::text[])
         as t(candidate_id, roll_no, rank, position, normalised_x100, raw_x100, wrong, shift, dob)`,
      [
        examId,
        revision,
        part.map((r) => r.candidateId),
        part.map((r) => r.rollNo),
        part.map((r) => r.rank),
        part.map((r) => r.position),
        part.map((r) => r.normalisedX100),
        part.map((r) => r.rawX100),
        part.map((r) => r.wrong),
        part.map((r) => r.shift),
        part.map((r) => r.dob),
      ],
    );
  }
  await analyzeLoaded(db, 'merit');
}

export async function insertSelections(
  db: Queryable,
  examId: string,
  revision: number,
  rows: ReadonlyArray<Ranked<MeritInput>>,
  selection: ReadonlyMap<string, string>,
  deptOfPost: ReadonlyMap<string, string>,
): Promise<void> {
  const chosen = rows.filter((r) => selection.has(r.candidateId));
  for (let i = 0; i < chosen.length; i += TUNING.insertChunk) {
    const part = chosen.slice(i, i + TUNING.insertChunk);
    await db.query(
      `insert into selections (exam_id, revision, dept_id, post_id, candidate_id, position)
       select $1::text, $2::int, t.* from unnest($3::text[], $4::text[], $5::text[], $6::int[]) as t(dept_id, post_id, candidate_id, position)`,
      [examId, revision, part.map((r) => deptOfPost.get(selection.get(r.candidateId)!)!), part.map((r) => selection.get(r.candidateId)!), part.map((r) => r.candidateId), part.map((r) => r.position)],
    );
  }
  await analyzeLoaded(db, 'selections');
}

/**
 * Recomputes the digest of a revision FROM ITS STORED ROWS (merit joined with selections, in position order, keyset-paged):
 * the proof that sealed rows are still exactly what was sealed (RES-2) and the check made before anything is announced.
 */
export async function digestFromRows(db: Queryable, examId: string, revision: number): Promise<{ count: number; digest: string }> {
  const d = new MeritDigest();
  let count = 0;
  let after = 0;
  for (;;) {
    const { rows } = await db.query(
      `select m.roll_no, m.rank, m.position, m.normalised_x100, m.wrong, s.post_id
         from merit m left join selections s on s.exam_id = m.exam_id and s.revision = m.revision and s.candidate_id = m.candidate_id
        where m.exam_id = $1 and m.revision = $2 and m.position > $3 order by m.position limit $4`,
      [examId, revision, after, TUNING.loadChunk],
    );
    for (const r of rows) {
      d.add(meritTuple({ rollNo: r.roll_no, rank: r.rank, position: r.position, normalisedX100: r.normalised_x100, wrong: r.wrong }, r.post_id ?? null));
      count++;
    }
    if (rows.length < TUNING.loadChunk) return { count, digest: d.hex() };
    after = rows[rows.length - 1].position;
  }
}
