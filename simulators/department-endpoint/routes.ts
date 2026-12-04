import { z } from 'zod';
import { Reply, route } from '@ph/kernel';
import type { RouteDef } from '@ph/kernel';
import { DepartmentSim } from './sim';
import type { Clocklike } from './sim';

const Switches = z.object({
  down: z.boolean().optional().describe('answer 503 to everything, as a server that is down'),
  failNext: z.number().int().min(0).max(100_000).optional().describe('answer 500 to the next n requests'),
  slowMs: z.number().int().min(0).max(120_000).optional().describe('record the notification, then wait this long before replying (the platform may time out and re-send)'),
  badSignatureCheck: z.boolean().optional().describe("the department's verification is broken: it rejects every request with 401"),
});
const deptParam = z.object({ deptId: z.string().min(1).max(64) });
const TAG = 'Department endpoint simulator';

/** HTTP surface of the simulator. Everything is public: it is a test double that lives on the internal network. */
export function simRoutes(sim: DepartmentSim): RouteDef[] {
  return [
    route({
      method: 'post',
      path: '/hook/:deptId',
      summary: "A department's webhook: verify the signed notification, record it, reply per switches",
      description:
        'Verifies `x-ph-signature` = v1=hex(HMAC-SHA256(secret, x-ph-timestamp + "." + rawBody)) in constant time with the secret configured for this department, rejects timestamps more than 5 minutes from the exam clock (exam id taken from the body), records the notification (counting duplicates by event id and checking seq order) and answers per the switches.',
      tags: [TAG],
      auth: 'public',
      params: deptParam,
      rawBody: true,
      maxBodyBytes: 5 * 1024 * 1024,
      handler: async (c) => {
        const { deptId } = c.params as { deptId: string };
        const h = (name: string) => c.req.header(name);
        const out = await sim.hook(deptId, Buffer.isBuffer(c.raw) ? c.raw : Buffer.alloc(0), {
          'x-ph-event-id': h('x-ph-event-id'),
          'x-ph-seq': h('x-ph-seq'),
          'x-ph-timestamp': h('x-ph-timestamp'),
          'x-ph-signature': h('x-ph-signature'),
        });
        return new Reply(out.status, out.body);
      },
    }),
    route({
      method: 'get',
      path: '/_control',
      summary: 'Current switches (global and per department); secrets are listed by department only',
      tags: [TAG],
      auth: 'public',
      handler: () => sim.snapshot(),
    }),
    route({
      method: 'put',
      path: '/_control',
      summary: 'Set global switches and/or department secrets',
      tags: [TAG],
      auth: 'public',
      body: Switches.extend({ secrets: z.record(z.string(), z.string().min(8)).optional().describe('deptId -> HMAC secret the department was given') }),
      handler: (c) => {
        sim.control(c.body as never);
        return sim.snapshot();
      },
    }),
    route({
      method: 'put',
      path: '/_control/dept/:deptId',
      summary: 'Set the switches (or the secret) of ONE department: the "one department down for a day" case',
      tags: [TAG],
      auth: 'public',
      params: deptParam,
      body: Switches.extend({ secret: z.string().min(8).optional() }),
      handler: (c) => {
        sim.controlDept((c.params as { deptId: string }).deptId, c.body as never);
        return sim.snapshot();
      },
    }),
    route({
      method: 'get',
      path: '/_received',
      summary: 'Ground truth: what a department really received (events, duplicates, signature failures, gaps, ordering)',
      tags: [TAG],
      auth: 'public',
      query: z.object({ deptId: z.string().optional(), examId: z.string().optional() }),
      handler: (c) => sim.received(c.query as { deptId?: string; examId?: string }),
    }),
    route({
      method: 'get',
      path: '/_stats',
      summary: 'Totals over every department',
      tags: [TAG],
      auth: 'public',
      handler: () => sim.stats(),
    }),
    route({
      method: 'post',
      path: '/_reset',
      summary: 'Forget everything received and reset every switch (secrets are kept unless ?secrets=true)',
      tags: [TAG],
      auth: 'public',
      query: z.object({ secrets: z.enum(['true', 'false']).default('false') }),
      handler: (c) => {
        sim.reset({ secrets: (c.query as { secrets: string }).secrets === 'true' });
        return { ok: true };
      },
    }),
  ];
}

export const newSim = (clock: Clocklike): DepartmentSim => new DepartmentSim(clock);
