import { QUEUES } from '@ph/contracts';
import type { Envelope, PayloadOf } from '@ph/contracts';
import { PermanentError, chunk } from '@ph/kernel';
import type { ConsumerSpec, Queryable, Tx } from '@ph/kernel';
import type { ResultsEnv } from './env';
import { emitAlert, isPublishedStatus, withdrawRevisionTx } from './revisions';
import type { RevisionRow } from './revisions';

/**
 * Consumers of q.results.inputs. Every handler is idempotent and tolerates late / duplicated / reordered delivery:
 *  - candidates and posts are upserted last-writer-wins by the event's own time (an older event never overwrites a newer one)
 *  - marks are upserted by (norm run, candidate); norm runs by id; key state only ever moves forward
 *  - lookup.revision_ready only acknowledges a STAGED revision whose digest and count it names
 */

const ITEM_CHUNK = 500;

export async function applyExamCreated(db: Queryable, env: Envelope<PayloadOf<'exam.created'>>): Promise<void> {
  await db.query(
    `insert into exams_seen (exam_id, name, short_name) values ($1, $2, $3)
     on conflict (exam_id) do update set name = excluded.name, short_name = excluded.short_name`,
    [env.examId, env.payload.name, env.payload.shortName],
  );
}

export async function applyApplicationCompleted(db: Queryable, env: Envelope<PayloadOf<'application.completed'>>): Promise<void> {
  // the same candidate twice in one batch would make ON CONFLICT hit one row twice: keep the last
  const byId = new Map(env.payload.items.map((i) => [i.candidateId, i]));
  for (const part of chunk([...byId.values()], ITEM_CHUNK)) {
    await db.query(
      `insert into candidates (exam_id, candidate_id, roll_no, name, dob, post_prefs, submitted_at, source_at)
       select $1::text, t.candidate_id, t.roll_no, t.name, t.dob,
              array(select e from jsonb_array_elements_text(t.prefs::jsonb) with ordinality as x(e, i) order by i), t.submitted_at, $2::timestamptz
         from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) as t(candidate_id, roll_no, name, dob, prefs, submitted_at)
       on conflict (exam_id, candidate_id) do update
          set roll_no = excluded.roll_no, name = excluded.name, dob = excluded.dob, post_prefs = excluded.post_prefs,
              submitted_at = excluded.submitted_at, source_at = excluded.source_at
        where candidates.source_at <= excluded.source_at`,
      [
        env.examId,
        env.occurredAt,
        part.map((i) => i.candidateId),
        part.map((i) => i.rollNo),
        part.map((i) => i.name),
        part.map((i) => i.dob),
        part.map((i) => JSON.stringify(i.postPrefs)),
        part.map((i) => i.submittedAt),
      ],
    );
  }
}

export async function applyPostDefined(db: Queryable, env: Envelope<PayloadOf<'post.defined'>>): Promise<void> {
  const byId = new Map(env.payload.items.map((i) => [i.postId, i]));
  for (const part of chunk([...byId.values()], ITEM_CHUNK)) {
    await db.query(
      `insert into posts (exam_id, post_id, dept_id, dept_name, title, vacancies, source_at)
       select $1::text, t.post_id, t.dept_id, t.dept_name, t.title, t.vacancies, $2::timestamptz from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::int[]) as t(post_id, dept_id, dept_name, title, vacancies)
       on conflict (exam_id, post_id) do update
          set dept_id = excluded.dept_id, dept_name = excluded.dept_name, title = excluded.title, vacancies = excluded.vacancies, source_at = excluded.source_at
        where posts.source_at <= excluded.source_at`,
      [env.examId, env.occurredAt, part.map((i) => i.postId), part.map((i) => i.deptId), part.map((i) => i.deptName), part.map((i) => i.title), part.map((i) => Math.max(0, i.vacancies))],
    );
  }
}

/** Idempotent upsert by (norm run, candidate); a marks batch may arrive before or after norm.completed, once or twice. */
export async function applyMarksPublished(db: Queryable, env: Envelope<PayloadOf<'marks.published'>>): Promise<void> {
  const p = env.payload;
  const byId = new Map(p.items.map((i) => [i.candidateId, i]));
  for (const part of chunk([...byId.values()], ITEM_CHUNK)) {
    await db.query(
      `insert into marks_in (exam_id, norm_run_id, candidate_id, roll_no, shift, raw_x100, normalised_x100, wrong, correct, blank, key_version, spec_version, sheet_id, image_key, explain)
       select $1::text, $2::text, t.candidate_id, t.roll_no, t.shift, t.raw, t.norm, t.wrong, t.correct, t.blank, $3::int, $4::int, t.sheet_id, t.image_key, t.explain::jsonb
         from unnest($5::text[], $6::text[], $7::int[], $8::int[], $9::int[], $10::int[], $11::int[], $12::int[], $13::text[], $14::text[], $15::text[])
              as t(candidate_id, roll_no, shift, raw, norm, wrong, correct, blank, sheet_id, image_key, explain)
       on conflict (exam_id, norm_run_id, candidate_id) do update
          set roll_no = excluded.roll_no, shift = excluded.shift, raw_x100 = excluded.raw_x100, normalised_x100 = excluded.normalised_x100,
              wrong = excluded.wrong, correct = excluded.correct, blank = excluded.blank, sheet_id = excluded.sheet_id,
              image_key = excluded.image_key, explain = excluded.explain
        where (marks_in.roll_no, marks_in.shift, marks_in.raw_x100, marks_in.normalised_x100, marks_in.wrong, marks_in.sheet_id, marks_in.image_key)
              is distinct from (excluded.roll_no, excluded.shift, excluded.raw_x100, excluded.normalised_x100, excluded.wrong, excluded.sheet_id, excluded.image_key)`,
      [
        env.examId,
        p.normRunId,
        p.keyVersion,
        p.specVersion,
        part.map((i) => i.candidateId),
        part.map((i) => i.rollNo),
        part.map((i) => i.shift),
        part.map((i) => i.rawX100),
        part.map((i) => i.normalisedX100),
        part.map((i) => i.wrong),
        part.map((i) => i.correct),
        part.map((i) => i.blank),
        part.map((i) => i.sheetId),
        part.map((i) => i.imageKey),
        part.map((i) => (i.explain ? JSON.stringify(i.explain) : null)),
      ],
    );
  }
}

/**
 * A normalisation run exists. If it is a FINAL run that finished after a revision was requested and is not the run that
 * revision uses, the revision was computed from stale numbers: an unpublished one is withdrawn (it must never go live),
 * a published one raises an alert (a numbered correction is needed).
 */
export async function applyNormCompleted(tx: Tx, env: ResultsEnv, e: Envelope<PayloadOf<'norm.completed'>>): Promise<void> {
  const p = e.payload;
  const ins = await tx.query(
    `insert into norm_runs_seen (norm_run_id, exam_id, key_version, spec_version, final, input_digest, eligible, stats, completed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (exam_id, norm_run_id) do update
        set key_version = excluded.key_version, spec_version = excluded.spec_version, final = excluded.final, input_digest = excluded.input_digest,
            eligible = excluded.eligible, stats = excluded.stats
     returning (xmax = 0) as inserted`,
    [p.normRunId, e.examId, p.keyVersion, p.specVersion, p.final, p.inputDigest, p.eligible, JSON.stringify(p.stats), e.occurredAt],
  );
  if (!ins.rows[0]?.inserted || !p.final) return;
  const { rows } = await tx.query<RevisionRow>(
    `select * from revisions where exam_id = $1 and norm_run_id <> $2 and key_version <= $3 and created_at < $4 and status in ('STAGING','STAGED','PUBLISHED') for update`,
    [e.examId, p.normRunId, p.keyVersion, e.occurredAt],
  );
  for (const r of rows) {
    if (isPublishedStatus(r.status)) {
      await emitAlert(tx, e.examId, {
        kind: 'RESULTS_CORRECTION_NEEDED',
        severity: 'warning',
        subject: `revision ${r.revision}`,
        message: `a newer final normalisation run (${p.normRunId}, spec v${p.specVersion}) exists; published revision ${r.revision} uses ${r.norm_run_id}. Stage a numbered correction if the numbers differ.`,
        ref: { revision: r.revision, publishedNormRunId: r.norm_run_id, newNormRunId: p.normRunId },
      });
      continue;
    }
    const w = await withdrawRevisionTx(tx, env, e.examId, r.revision, `superseded before publication: normalisation run ${p.normRunId} (spec v${p.specVersion}) finished after this revision was requested`);
    if (!w.ok) {
      await emitAlert(tx, e.examId, {
        kind: 'RESULTS_STALE_NORMALISATION',
        severity: 'critical',
        subject: `revision ${r.revision}`,
        message: `revision ${r.revision} is live but a newer final normalisation run (${p.normRunId}) exists: ${w.message}`,
        ref: { revision: r.revision, newNormRunId: p.normRunId },
      });
    }
  }
}

async function onNewerKeyVersion(tx: Tx, env: ResultsEnv, examId: string, version: number): Promise<void> {
  const { rows } = await tx.query<RevisionRow>(
    `select * from revisions where exam_id = $1 and key_version < $2 and status in ('STAGING','STAGED','PUBLISHED') for update`,
    [examId, version],
  );
  for (const r of rows) {
    if (r.status === 'PUBLISHED') {
      await emitAlert(tx, examId, {
        kind: 'RESULTS_KEY_CHANGED_AFTER_PUBLICATION',
        severity: 'critical',
        subject: `revision ${r.revision}`,
        message: `answer-key version ${version} was published after revision ${r.revision} (key v${r.key_version}) went live: a numbered correction revision is needed`,
        ref: { revision: r.revision, publishedKeyVersion: r.key_version, newKeyVersion: version },
      });
      continue;
    }
    const w = await withdrawRevisionTx(tx, env, examId, r.revision, `a newer answer-key version (v${version}) was published; revision ${r.revision} used key v${r.key_version}`);
    if (!w.ok) {
      await emitAlert(tx, examId, {
        kind: 'RESULTS_KEY_CHANGED_AFTER_PUBLICATION',
        severity: 'critical',
        subject: `revision ${r.revision}`,
        message: `answer-key version ${version} was published but revision ${r.revision} (key v${r.key_version}) could not be withdrawn: ${w.message}`,
        ref: { revision: r.revision, publishedKeyVersion: r.key_version, newKeyVersion: version },
      });
    }
  }
}

export async function applyKeyVersionPublished(tx: Tx, env: ResultsEnv, e: Envelope<PayloadOf<'key.version_published'>>): Promise<void> {
  const v = e.payload.version;
  await tx.query(
    `insert into key_state (exam_id, latest_version) values ($1, $2)
     on conflict (exam_id) do update set latest_version = greatest(coalesce(key_state.latest_version, 0), excluded.latest_version), updated_at = now()`,
    [e.examId, v],
  );
  await onNewerKeyVersion(tx, env, e.examId, v);
}

export async function applyKeyFinalised(db: Queryable, e: Envelope<PayloadOf<'key.finalised'>>): Promise<void> {
  const v = e.payload.version;
  await db.query(
    `insert into key_state (exam_id, latest_version, final_version) values ($1, $2, $2)
     on conflict (exam_id) do update
        set final_version = greatest(coalesce(key_state.final_version, 0), excluded.final_version),
            latest_version = greatest(coalesce(key_state.latest_version, 0), excluded.latest_version), updated_at = now()`,
    [e.examId, v],
  );
}

/** Lookup holds every row of a staged revision. Acknowledges only when it names OUR digest and count (never a look-alike). */
export async function applyLookupReady(tx: Tx, e: Envelope<PayloadOf<'lookup.revision_ready'>>): Promise<void> {
  const p = e.payload;
  const upd = await tx.query(
    `update revisions set lookup_ready = true, touched_at = now()
      where exam_id = $1 and revision = $2 and status = 'STAGED' and not lookup_ready and digest = $3 and count = $4`,
    [e.examId, p.revision, p.digest, p.count],
  );
  if (upd.rowCount === 1) return;
  const cur = (await tx.query(`select status, digest, count, lookup_ready from revisions where exam_id = $1 and revision = $2`, [e.examId, p.revision])).rows[0] as
    | { status: string; digest: string | null; count: number | null; lookup_ready: boolean }
    | undefined;
  if (cur && cur.status === 'STAGED' && !cur.lookup_ready) {
    // lookup claims readiness for something that is not what we sealed: never acknowledge it, tell a human
    await emitAlert(tx, e.examId, {
      kind: 'LOOKUP_DIGEST_MISMATCH',
      severity: 'critical',
      subject: `revision ${p.revision}`,
      message: `lookup reported revision ${p.revision} ready with count=${p.count} digest=${p.digest}, but this service sealed count=${cur.count} digest=${cur.digest}`,
      ref: { revision: p.revision, lookupDigest: p.digest, lookupCount: p.count, ourDigest: cur.digest, ourCount: cur.count },
    });
  }
}

/** Dispatches by event type; one consumer on q.results.inputs. */
export async function handleInput(env: ResultsEnv, e: Envelope<any>, tx: Tx): Promise<void> {
  switch (e.type) {
    case 'exam.created':
      return applyExamCreated(tx, e);
    case 'application.completed':
      return applyApplicationCompleted(tx, e);
    case 'post.defined':
      return applyPostDefined(tx, e);
    case 'marks.published':
      return applyMarksPublished(tx, e);
    case 'norm.completed':
      return applyNormCompleted(tx, env, e);
    case 'key.version_published':
      return applyKeyVersionPublished(tx, env, e);
    case 'key.finalised':
      return applyKeyFinalised(tx, e);
    case 'lookup.revision_ready':
      return applyLookupReady(tx, e);
    default:
      throw new PermanentError(`results does not consume ${e.type}`);
  }
}

export function consumers(env: ResultsEnv, stage: (examId: string, revision: number) => Promise<unknown>): ConsumerSpec[] {
  return [
    {
      queue: QUEUES.resultsInputs,
      handler: async (e, ctx) => handleInput(env, e, ctx.db),
    },
    {
      queue: QUEUES.jobsResultsStage,
      // long, multi-transaction job made idempotent by database state: no inbox (a redelivery simply resumes)
      inbox: false,
      runOn: 'worker',
      handler: async (e) => void (await stage(e.examId, Number((e.payload as { revision: number }).revision))),
    },
  ];
}
