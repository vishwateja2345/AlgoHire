import { QUEUES } from '@ph/contracts';
import type { PayloadOf } from '@ph/contracts';
import type { ConsumerSpec, Queryable, ServiceContext } from '@ph/kernel';
import { fileBatchOnPayment } from './objections';
import type { Deps } from './objections';

async function onExamCreated(db: Queryable, examId: string, p: PayloadOf<'exam.created'>): Promise<void> {
  await db.query(
    `insert into exams (exam_id, name, objection_fee_paise, questions_per_shift, options, shifts) values ($1, $2, $3, $4, $5, $6)
     on conflict (exam_id) do update set name = excluded.name, objection_fee_paise = excluded.objection_fee_paise,
       questions_per_shift = excluded.questions_per_shift, options = excluded.options, shifts = excluded.shifts`,
    [examId, p.name, p.objectionFeePaise, p.questionsPerShift, p.options, p.shifts.map((s) => s.id)],
  );
}

/** roll number -> (candidate, shift). Applied by assignmentVersion, so a late or repeated event never goes back. */
async function onSeatAssigned(db: Queryable, examId: string, p: PayloadOf<'seat.assigned'>): Promise<void> {
  const latest = new Map<string, (typeof p.items)[number]>();
  for (const i of p.items) {
    const cur = latest.get(i.rollNo);
    if (!cur || i.assignmentVersion > cur.assignmentVersion) latest.set(i.rollNo, i);
  }
  const items = [...latest.values()];
  if (items.length === 0) return;
  await db.query(
    `insert into roll_shift (exam_id, roll_no, candidate_id, shift, assignment_version)
     select $1, u.roll_no, u.candidate_id, u.shift, u.v from unnest($2::text[], $3::text[], $4::int[], $5::int[]) as u(roll_no, candidate_id, shift, v)
     on conflict (exam_id, roll_no) do update set candidate_id = excluded.candidate_id, shift = excluded.shift, assignment_version = excluded.assignment_version
       where roll_shift.assignment_version < excluded.assignment_version`,
    [examId, items.map((i) => i.rollNo), items.map((i) => i.candidateId), items.map((i) => i.shift), items.map((i) => i.assignmentVersion)],
  );
}

export function consumers(ctx: ServiceContext): ConsumerSpec[] {
  const deps: Deps = { clock: ctx.clock };
  return [
    {
      queue: QUEUES.keysInputs,
      handler: async (env, hc) => {
        switch (env.type) {
          case 'exam.created':
            return onExamCreated(hc.db, env.examId, env.payload);
          case 'seat.assigned':
            return onSeatAssigned(hc.db, env.examId, env.payload);
          case 'payment.captured': {
            const p = env.payload as PayloadOf<'payment.captured'>;
            if (p.purpose !== 'OBJECTION_FEE') return; // exam fees are not our business
            const outcome = await fileBatchOnPayment(hc.db, deps, { examId: env.examId, intentId: p.intentId, candidateId: p.candidateId, refId: p.refId, amountPaise: p.amountPaise });
            if (outcome !== 'FILED') hc.log.info({ outcome, intentId: p.intentId, refId: p.refId }, 'objection payment not filed');
            return;
          }
          default:
            return;
        }
      },
    },
  ];
}
