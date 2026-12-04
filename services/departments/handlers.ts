import { QUEUES } from '@ph/contracts';
import type { Envelope, PayloadOf } from '@ph/contracts';
import { departmentDigest } from '@ph/domain';
import { emit } from '@ph/kernel';
import type { Clock, ConsumerSpec, Queryable } from '@ph/kernel';

/**
 * Consumers of q.departments.inputs.
 *
 * selection.revised -> one feed entry + one delivery row, in ONE transaction (the kernel's inbox row commits with them):
 *   - per-department seq is handed out under a row lock on feed_seq, so concurrent consumers produce 1,2,3 ... without gaps
 *     (and a trigger refuses any other seq);
 *   - a revision already in the feed is a duplicate (no-op); a revision OLDER than one already in the feed arrived late
 *     and is obsolete (the newer notification carries the full current list), so it is skipped: seq order always follows
 *     revision order;
 *   - the notification body is exactly the document the department receives and can pull.
 */

export type AppendOutcome = 'appended' | 'duplicate' | 'stale';

export async function applyExamCreated(db: Queryable, e: Envelope<PayloadOf<'exam.created'>>): Promise<void> {
  await db.query(`insert into exams_seen (exam_id, name, short_name) values ($1, $2, $3) on conflict (exam_id) do update set name = excluded.name, short_name = excluded.short_name`, [
    e.examId,
    e.payload.name,
    e.payload.shortName,
  ]);
}

export async function applySelectionRevised(db: Queryable, clock: Clock, e: Envelope<PayloadOf<'selection.revised'>>): Promise<AppendOutcome> {
  const p = e.payload;
  const now = clock.now(e.examId);
  await db.query(`insert into feed_seq (exam_id, dept_id, next) values ($1, $2, 1) on conflict do nothing`, [e.examId, p.deptId]);
  const counter = (await db.query(`select next from feed_seq where exam_id = $1 and dept_id = $2 for update`, [e.examId, p.deptId])).rows[0].next as number;

  const seen = (
    await db.query(`select max(revision)::int as latest, coalesce(bool_or(revision = $3 or event_id = $4), false) as duplicate from feed where exam_id = $1 and dept_id = $2`, [e.examId, p.deptId, p.revision, e.id])
  ).rows[0] as { latest: number | null; duplicate: boolean };
  if (seen.duplicate) return 'duplicate';
  if (seen.latest !== null && seen.latest > p.revision) return 'stale';

  const name = ((await db.query(`select name from departments where exam_id = $1 and dept_id = $2`, [e.examId, p.deptId])).rows[0]?.name as string | undefined) ?? p.deptId;
  const posts = p.posts.map((post) => ({
    postId: post.postId,
    title: post.title,
    vacancies: post.vacancies,
    selected: post.selected.map((s) => ({ rollNo: s.rollNo, name: s.name, rank: s.rank, normalisedX100: s.normalisedX100 })),
    added: post.added,
    removed: post.removed,
  }));
  const body = {
    eventId: e.id,
    seq: counter,
    kind: p.kind === 'INITIAL' ? 'SELECTION_LIST' : 'SELECTION_REVISION',
    exam: e.examId,
    revision: p.revision,
    reason: p.reason,
    publishedAt: p.publishedAt ?? e.occurredAt,
    department: { id: p.deptId, name },
    posts,
    digest: p.digest,
  };
  await db.query(
    `insert into feed (exam_id, dept_id, seq, event_id, kind, revision, reason, body, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [e.examId, p.deptId, counter, e.id, body.kind, p.revision, p.reason, JSON.stringify(body), now],
  );
  await db.query(`insert into deliveries (exam_id, dept_id, seq, state, attempts, first_due_at, next_attempt_at) values ($1, $2, $3, 'PENDING', 0, $4, $4)`, [e.examId, p.deptId, counter, now]);
  await db.query(`update feed_seq set next = next + 1 where exam_id = $1 and dept_id = $2`, [e.examId, p.deptId]);

  if (departmentDigest(posts) !== p.digest) {
    // deliver what we were told (a department must never miss a revision), but make a human look at the mismatch
    await emit(db, {
      type: 'ops.alert',
      examId: e.examId,
      payload: {
        kind: 'DEPT_DIGEST_MISMATCH',
        severity: 'critical',
        service: 'departments',
        subject: `${p.deptId} revision ${p.revision}`,
        message: `the digest of selection.revised ${e.id} does not match its own lists; the notification was queued as received`,
        ref: { deptId: p.deptId, revision: p.revision, eventId: e.id },
      },
    });
  }
  return 'appended';
}

export function consumers(clock: Clock): ConsumerSpec[] {
  return [
    {
      queue: QUEUES.departmentsInputs,
      handler: async (e, ctx) => {
        if (e.type === 'exam.created') return applyExamCreated(ctx.db, e);
        if (e.type === 'selection.revised') return void (await applySelectionRevised(ctx.db, clock, e));
      },
    },
  ];
}
