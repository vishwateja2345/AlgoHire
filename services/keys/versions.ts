import { badRequest, conflict, emit, notFound, unprocessable } from '@ph/kernel';
import type { Queryable, Tx } from '@ph/kernel';
import { diffKeys } from '@ph/domain';
import { finalVersionNumber, getVersion, latestVersion, loadExam, loadSnapshot, lockExamExclusive } from './db';
import type { VersionRow } from './db';
import { KeyInputError, applyChanges, diffSnapshots, parseFullSet, snapshotToRecord } from './keysets';
import type { KeyChangeInput, KeyDelta, KeySnapshot } from './keysets';
import { decideFiled } from './objections';
import type { DecideResult, Deps } from './objections';

export interface PublishInput {
  examId: string;
  createdBy: string;
  basedOn?: number;
  /** a FULL key of every shift (required for the first version) */
  shifts?: Record<string, string[]>;
  /** point changes applied on top of `shifts` or, when absent, on top of the latest version */
  changes?: KeyChangeInput[];
  status?: 'PROVISIONAL' | 'REVISED';
  reason: string;
  objectionDeadline?: string;
  force?: boolean;
}

export interface PublishResult {
  version: number;
  status: 'PROVISIONAL' | 'REVISED';
  basedOn: number | null;
  publishedAt: string;
  changes: KeyDelta[];
  forced: boolean;
  /** objections decided by this publication (REVISED versions decide every FILED objection) */
  decisions: DecideResult | null;
}

/**
 * Publishes version n+1 of the key: ALL shifts at once, in ONE transaction, together with its outbox event.
 * Last year a revised key reached two of three shifts; here a version is a single global snapshot - the
 * database refuses a version that does not hold shifts x questions entries (deferred constraint trigger) and
 * refuses to change one after the fact (triggers) - and scoring re-scores every shift against it or none.
 */
export async function publishVersion(db: Tx, deps: Deps, input: PublishInput): Promise<PublishResult> {
  const { examId } = input;
  await lockExamExclusive(db, examId);
  const exam = await loadExam(db, examId);
  const latest = await latestVersion(db, examId);
  const now = deps.clock.now(examId);

  if (latest) {
    if (input.basedOn !== undefined && input.basedOn !== latest.version) {
      throw conflict(`version ${input.basedOn} is not the latest (${latest.version}); rebase your change on the latest version`, 'STALE_BASE', { latestVersion: latest.version });
    }
    if (latest.finalisedAt && !input.force) {
      throw conflict(`key version ${latest.version} is final; pass {"force": true} with a reason to publish a newer version (the finalisation stays on record)`, 'KEY_FINAL', {
        finalVersion: latest.version,
      });
    }
  } else {
    if (input.basedOn !== undefined) throw badRequest(`there is no version ${input.basedOn} to base this on`, undefined, 'NO_SUCH_BASE');
    if (!input.shifts) throw badRequest('the first version needs "shifts": the full key of every shift', undefined, 'FULL_SET_REQUIRED');
    if (input.status === 'REVISED') throw badRequest('the first version cannot be a revision', undefined, 'INVALID_STATUS');
  }
  if (!input.shifts && !(input.changes && input.changes.length > 0)) throw badRequest('give "changes" or a full "shifts" set', undefined, 'NOTHING_TO_PUBLISH');

  const prev: KeySnapshot | null = latest ? await loadSnapshot(db, examId, latest.version) : null;
  let next: KeySnapshot;
  try {
    const start = input.shifts ? parseFullSet(input.shifts, exam) : prev!;
    next = input.changes && input.changes.length > 0 ? applyChanges(start, input.changes, exam) : start;
  } catch (e) {
    if (e instanceof KeyInputError) throw badRequest(e.message, e.problems, 'INVALID_KEY');
    throw e;
  }
  const deltas = prev ? diffSnapshots(prev, next) : [];
  if (latest && deltas.length === 0) throw unprocessable('no entry differs from the latest version; there is nothing to publish', 'NO_EFFECTIVE_CHANGES');

  const status = input.status ?? (latest ? 'REVISED' : 'PROVISIONAL');
  let deadline: Date | null = null;
  if (input.objectionDeadline) {
    deadline = new Date(input.objectionDeadline);
    if (Number.isNaN(deadline.getTime())) throw badRequest('objectionDeadline is not a valid timestamp', undefined, 'INVALID_DEADLINE');
    if (deadline <= now) throw badRequest('objectionDeadline must be in the future (exam clock)', undefined, 'DEADLINE_IN_PAST');
  }

  const version = (latest?.version ?? 0) + 1;
  const publishedAt = now.toISOString();
  const forced = Boolean(latest?.finalisedAt);
  await db.query(
    `insert into key_versions (exam_id, version, status, based_on, reason, created_by, published_at, objection_deadline, shift_count, question_count, forced)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [examId, version, status, latest?.version ?? null, input.reason, input.createdBy, publishedAt, deadline?.toISOString() ?? null, next.size, exam.questionsPerShift, forced],
  );
  const shiftCol: number[] = [];
  const qCol: number[] = [];
  const ansCol: string[] = [];
  for (const [shift, row] of next) {
    row.forEach((answers, i) => {
      shiftCol.push(shift);
      qCol.push(i + 1);
      ansCol.push(answers);
    });
  }
  await db.query(`insert into key_entries (exam_id, version, shift, q, answers) select $1, $2, u.shift, u.q, u.answers from unnest($3::int[], $4::int[], $5::text[]) as u(shift, q, answers)`, [examId, version, shiftCol, qCol, ansCol]);
  if (deltas.length > 0) {
    await db.query(`insert into key_changes (exam_id, version, shift, q, before, after) select $1, $2, u.shift, u.q, u.before, u.after from unnest($3::int[], $4::int[], $5::text[], $6::text[]) as u(shift, q, before, after)`, [
      examId,
      version,
      deltas.map((d) => d.shift),
      deltas.map((d) => d.q),
      deltas.map((d) => d.before),
      deltas.map((d) => d.after),
    ]);
  }
  await emit(db, {
    type: 'key.version_published',
    examId,
    payload: { version, status, basedOn: latest?.version ?? null, shifts: snapshotToRecord(next), changes: deltas, reason: input.reason, publishedAt },
  });
  // a revised key answers every open objection, in this same transaction
  const decisions = status === 'REVISED' ? await decideFiled(db, deps, examId, version) : null;
  return { version, status, basedOn: latest?.version ?? null, publishedAt, changes: deltas, forced, decisions };
}

export interface FinaliseResult {
  version: number;
  finalisedAt: string;
  alreadyFinal: boolean;
  decisions: DecideResult | null;
}

/**
 * Declares the LATEST version final (idempotent). Objections still FILED against it are decided now: nothing
 * changed in the key for them, so they are rejected - nobody is left waiting for a revision that will not come.
 */
export async function finaliseVersion(db: Tx, deps: Deps, examId: string, version: number): Promise<FinaliseResult> {
  await lockExamExclusive(db, examId);
  const row = await getVersion(db, examId, version);
  if (!row) throw notFound(`key version ${version} does not exist`, 'NO_SUCH_VERSION');
  const latest = (await latestVersion(db, examId))!;
  if (latest.version !== version) throw conflict(`only the latest version (${latest.version}) can be finalised`, 'NOT_LATEST_VERSION', { latestVersion: latest.version });
  if (row.finalisedAt) return { version, finalisedAt: row.finalisedAt.toISOString(), alreadyFinal: true, decisions: null };
  const finalisedAt = deps.clock.iso(examId);
  const upd = await db.query(`update key_versions set finalised_at = $3 where exam_id = $1 and version = $2 and finalised_at is null returning version`, [examId, version, finalisedAt]);
  if (upd.rowCount === 0) return { version, finalisedAt: (await getVersion(db, examId, version))!.finalisedAt!.toISOString(), alreadyFinal: true, decisions: null };
  await emit(db, { type: 'key.finalised', examId, payload: { version, finalisedAt } });
  const decisions = await decideFiled(db, deps, examId, version);
  return { version, finalisedAt, alreadyFinal: false, decisions };
}

export interface VersionView extends Omit<VersionRow, 'publishedAt' | 'finalisedAt' | 'objectionDeadline'> {
  publishedAt: string;
  finalisedAt: string | null;
  objectionDeadline: string | null;
  final: boolean;
}

export const toView = (r: VersionRow): VersionView => ({
  ...r,
  publishedAt: r.publishedAt.toISOString(),
  finalisedAt: r.finalisedAt?.toISOString() ?? null,
  objectionDeadline: r.objectionDeadline?.toISOString() ?? null,
  final: r.finalisedAt !== null,
});

/** Changes between two stored versions of the key, classified (answer changed / alternate accepted / dropped). */
export async function diffVersions(db: Queryable, examId: string, from: number, to: number) {
  const [a, b] = await Promise.all([loadSnapshot(db, examId, from), loadSnapshot(db, examId, to)]);
  const out: Array<{ shift: number; q: number; kind: string; before: string; after: string }> = [];
  for (const shift of [...b.keys()].sort((x, y) => x - y)) {
    const prev = a.get(shift);
    if (!prev) continue;
    for (const d of diffKeys(prev, b.get(shift)!)) out.push({ shift, ...d });
  }
  return out;
}

export { finalVersionNumber };
