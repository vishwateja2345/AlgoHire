import { QUEUES } from '@ph/contracts';
import { PermanentError } from '@ph/kernel';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import type { OpDeps } from './common';
import { runJob } from './exec';
import { onApplicationCompleted, onExamCreated, withdrawApplicant } from './ingest';

/**
 * Consumers. Input events (api process) are tiny, idempotent upserts guarded by the inbox and by monotone
 * versions in the data; they tolerate duplicates, replays and reordering:
 *  - exam.created: upsert (may arrive after the other events of the exam; shifts only grow);
 *  - application.completed: set-based upsert, only strictly newer submittedAt wins, withdrawn applicants stay withdrawn;
 *  - application.withdrawn: free the seat + tombstone (a later "completed" cannot revive the candidate).
 * The job consumer (worker process) executes allocation runs. It runs WITHOUT the inbox: its idempotency is the
 * run state (a finished run is skipped under the exam lock), which also survives a lost ack after the commit.
 */
export function consumers(ctx: ServiceContext): ConsumerSpec[] {
  const deps: OpDeps = { clock: ctx.clock };
  return [
    {
      queue: QUEUES.allocationInputs,
      runOn: 'api',
      handler: async (env, hc) => {
        switch (env.type) {
          case 'exam.created':
            await onExamCreated(hc.db, env.examId, env.payload, 'try');
            return;
          case 'application.completed':
            await onApplicationCompleted(hc.db, env.examId, env.payload.items, env.occurredAt);
            return;
          case 'application.withdrawn':
            await withdrawApplicant(hc.db, deps, { examId: env.examId, candidateId: env.payload.candidateId, rollNo: env.payload.rollNo, reason: env.payload.reason, at: env.occurredAt }, 'try');
            return;
          default:
            throw new PermanentError(`allocation does not consume ${env.type}`);
        }
      },
    },
    {
      queue: QUEUES.jobsAllocation,
      runOn: 'worker',
      inbox: false,
      handler: async (env, hc) => {
        const runId = (env.payload as { runId?: string } | null)?.runId;
        if (!runId) throw new PermanentError('allocation job without a runId');
        await runJob(hc.pool, deps, env.examId, runId, { attempt: hc.attempt, log: hc.log });
      },
    },
  ];
}
