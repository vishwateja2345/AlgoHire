import { z } from 'zod';
import { QUEUES } from '@ph/contracts';
import { PermanentError } from '@ph/kernel';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { runNormalisationJob } from './normalise';
import { onExamCreated, onKeyFinalised, onKeyVersionPublished, processChunk } from './rescore';
import { applyEligibility, ingestSheetRead } from './sheets';

const ChunkJob = z.object({ runId: z.string().min(1), chunkNo: z.number().int().min(0) });
const NormJob = z.object({ normRunId: z.string().min(1) });

function job<T>(schema: z.ZodType<T>, payload: unknown): T {
  const r = schema.safeParse(payload);
  if (!r.success) throw new PermanentError(`malformed job payload: ${r.error.message.slice(0, 200)}`);
  return r.data;
}

/**
 * Consumers. Key events (cheap, ordering-insensitive) run anywhere; sheets, chunks and normalisation are the
 * heavy ones and run on the worker role (scale with `docker compose up --scale scoring-worker=N`).
 */
export function consumers(ctx: ServiceContext): ConsumerSpec[] {
  const deps = { clock: ctx.clock };
  return [
    {
      queue: QUEUES.scoringKeys,
      handler: async (env, hc) => {
        switch (env.type) {
          case 'exam.created':
            return onExamCreated(hc.db, deps, env);
          case 'key.version_published':
            await onKeyVersionPublished(hc.db, deps, env);
            return;
          case 'key.finalised':
            return onKeyFinalised(hc.db, env);
          default:
            return;
        }
      },
    },
    {
      queue: QUEUES.scoringSheets,
      runOn: 'worker',
      handler: async (env, hc) => {
        if (env.type === 'sheet.read') await ingestSheetRead(hc.db, deps, env);
        else await applyEligibility(hc.db, deps, env);
      },
    },
    {
      // which norm runs results published: gates what a candidate may see of a FINAL run
      queue: QUEUES.scoringResults,
      handler: async (env, hc) => {
        if (env.type === 'result.revision_staged') {
          const p = env.payload;
          await hc.db.query(
            `insert into published_runs (exam_id, revision, norm_run_id, publish_at) values ($1, $2, $3, $4)
             on conflict (exam_id, revision) do update set norm_run_id = excluded.norm_run_id, publish_at = excluded.publish_at`,
            [env.examId, p.revision, p.normRunId, p.publishAt],
          );
        } else if (env.type === 'result.published') {
          const p = env.payload;
          await hc.db.query(
            `insert into published_runs (exam_id, revision, published_at) values ($1, $2, $3)
             on conflict (exam_id, revision) do update set published_at = coalesce(published_runs.published_at, excluded.published_at)`,
            [env.examId, p.revision, p.publishedAt],
          );
        }
      },
    },
    {
      queue: QUEUES.jobsRescore,
      runOn: 'worker',
      handler: async (env, hc) => {
        await processChunk(hc.db, deps, job(ChunkJob, env.payload));
      },
    },
    {
      queue: QUEUES.jobsNormalise,
      runOn: 'worker',
      inbox: false, // the job runs its own transactions and is idempotent per run (row lock + state), see normalise.ts
      handler: async (env, hc) => {
        await runNormalisationJob(hc.pool, deps, job(NormJob, env.payload).normRunId);
      },
    },
  ];
}
