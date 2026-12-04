import { z } from 'zod';
import { accepted, notFound, route } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { CORRUPT_KINDS, DEGRADES, RESPONSE_RE, ROLL_RE } from '@ph/domain';
import { buildSheetBatch } from './generate';
import type { HubJobSpec } from './hub';
import type { JobManager } from './jobs';

const Sheet = z.object({
  rollNo: z.string().regex(ROLL_RE),
  shift: z.number().int().min(1).max(9),
  responses: z.string().min(1).max(150).regex(RESPONSE_RE),
  degrade: z.enum(DEGRADES as [string, ...string[]]).optional(),
  corrupt: z.union([z.boolean(), z.enum(CORRUPT_KINDS as [string, ...string[]])]).optional(),
});

const JobBody = z.object({
  examId: z.string().min(1),
  hubId: z.string().min(1),
  platformUrl: z.string().url().optional(),
  token: z.string().min(1),
  batchId: z.string().min(1),
  expectedSheets: z.number().int().min(0).optional(),
  sheets: z.array(Sheet).min(1).max(50_000),
  chunkBytes: z.number().int().min(1).max(4 * 1024 * 1024).optional(),
  breakAfterBytes: z.number().int().min(0).optional(),
  breakEverySheets: z.number().int().min(1).optional(),
  autoResume: z.boolean().optional(),
  duplicateBatch: z.boolean().optional(),
  asHubId: z.string().optional(),
  asToken: z.string().optional(),
  asBatchId: z.string().optional(),
  shuffle: z.boolean().optional(),
  seed: z.string().optional(),
  complete: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(64).optional(),
  maxRetries: z.number().int().min(0).max(100).optional(),
});

const PlanBody = z.object({
  examId: z.string().min(1),
  rollNos: z.array(z.union([z.string(), z.object({ rollNo: z.string(), shift: z.number().int().min(1).max(9) })])).min(1).max(100_000),
  seed: z.string().optional(),
  unreadableRate: z.number().min(0).max(1).optional(),
  corruptRate: z.number().min(0).max(1).optional(),
  absentRate: z.number().min(0).max(1).optional(),
  absentRolls: z.array(z.string()).optional(),
  includeAbsentSheets: z.boolean().optional(),
  unreadableCount: z.number().int().min(0).optional(),
  corruptCount: z.number().int().min(0).optional(),
  absentCount: z.number().int().min(0).optional(),
});

/** Control plane of the scan-hub simulator. Like the other simulators it is dev-only and is not routed through the gateway. */
export function simRoutes(ctx: Pick<ServiceContext, 'clock'>, jobs: JobManager): RouteDef[] {
  return [
    route({
      method: 'post',
      path: '/_control/jobs',
      summary: 'Start a hub job: render the sheets and upload them to the platform like a real hub',
      description:
        'The simulated hub speaks the real protocol with a bearer token for role `hub`: batch -> session per sheet -> chunked PATCHes -> complete. ' +
        '`breakAfterBytes` / `breakEverySheets` cut the connection in the middle of a request (the socket is destroyed); with `autoResume` the hub then "restarts": it asks the platform what it holds and continues from the server offset. ' +
        '`duplicateBatch` uploads the whole batch a second time (optionally as `asHubId` with `asToken`). `corrupt` writes damaged bytes instead of the image; `degrade` makes the scan machine-unreadable. Deterministic from `seed`.',
      tags: ['Control'],
      auth: 'public',
      body: JobBody,
      handler: async (c) => accepted({ jobId: jobs.start(c.body as unknown as HubJobSpec) }),
    }),
    route({
      method: 'get',
      path: '/_control/jobs/:jobId',
      summary: 'Progress / final report of a job',
      tags: ['Control'],
      auth: 'public',
      params: z.object({ jobId: z.string() }),
      handler: async (c) => {
        const r = jobs.get((c.params as { jobId: string }).jobId);
        if (!r) throw notFound('no such job');
        return r;
      },
    }),
    route({ method: 'get', path: '/_control/jobs', summary: 'All jobs of this simulator', tags: ['Control'], auth: 'public', handler: async () => ({ jobs: jobs.list() }) }),
    route({
      method: 'post',
      path: '/_control/jobs/:jobId/cancel',
      summary: 'Stop a running job',
      tags: ['Control'],
      auth: 'public',
      params: z.object({ jobId: z.string() }),
      handler: async (c) => {
        if (!jobs.cancel((c.params as { jobId: string }).jobId)) throw notFound('no such job');
        return { cancelled: true };
      },
    }),
    route({
      method: 'post',
      path: '/_control/plan',
      summary: 'Generate the sheets of a batch and the expected answers (the same function the scenario runner imports)',
      tags: ['Control'],
      auth: 'public',
      body: PlanBody,
      handler: async (c) => buildSheetBatch(c.body as Parameters<typeof buildSheetBatch>[0]),
    }),
    route({ method: 'get', path: '/_stats', summary: 'What this simulator has done so far', tags: ['Control'], auth: 'public', handler: async () => ({ clockNow: ctx.clock.iso(), ...jobs.stats() }) }),
  ];
}
