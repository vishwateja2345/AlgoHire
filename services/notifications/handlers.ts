import { QUEUES, RETRY } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import { PermanentError } from '@ph/kernel';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { z } from 'zod';
import { ingestResultRows, onResultPublished, onRevisionWithdrawn, planChunk } from './campaigns';
import { loadNotifyConfig } from './config';
import { SendJob, runSendJob } from './delivery';
import type { NotifyDeps, NotifyQueues } from './delivery';
import { onAlert, onApplicationCompleted, onCardIssued, onExamCreated, onRefund } from './inputs';
import { RedisLaneLimiter } from './limiter';
import { sendOutcomes } from './metrics';
import { HttpVendorClient } from './vendor';

export function createDeps(ctx: ServiceContext, queues: NotifyQueues = QUEUES): NotifyDeps {
  const cfg = loadNotifyConfig(ctx.cfg);
  const cb = (path: string) => (cfg.callbackBaseUrl ? `${cfg.callbackBaseUrl}${path}` : null);
  return {
    pool: ctx.pool,
    clock: ctx.clock,
    cfg,
    vendors: {
      SMS: new HttpVendorClient('SMS', cfg.vendorUrl.SMS, cfg.vendorTimeoutMs, cb('/api/v1/webhooks/sms')),
      WHATSAPP: new HttpVendorClient('WHATSAPP', cfg.vendorUrl.WHATSAPP, cfg.vendorTimeoutMs, cb('/api/v1/webhooks/whatsapp')),
    },
    limiter: new RedisLaneLimiter(ctx.redis),
    log: ctx.log,
    queues,
  };
}

/** Smallest kernel retry tier (1s, 5s, 20s, 60s, 300s) that is at least `delayMs`. */
export function retryTier(delayMs: number): number {
  const i = RETRY.tiersMs.findIndex((t) => t >= delayMs);
  return (i === -1 ? RETRY.tiersMs.length - 1 : i) + 1;
}

const PlanJob = z.object({ campaignId: z.string().uuid(), seq: z.number().int().min(0).default(0) });

function parse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const r = schema.safeParse(payload);
  if (!r.success) throw new PermanentError(`invalid job payload: ${r.error.message.slice(0, 200)}`);
  return r.data;
}

/**
 * Consumers. Event consumers run inside the kernel's inbox transaction (exactly-once effects on at-least-once delivery);
 * job consumers use inbox:false because they call vendors and make their own effect idempotent (reserve-first).
 *
 *   q.notifications.inputs   contacts, card notices, refunds, alerts            any process (cheap)
 *   q.notifications.results  result pages / publication / withdrawal            workers (bulk)
 *   jobs.notify.plan         campaign expansion in chunks                       workers
 *   jobs.notify.sms|whatsapp the vendor sends                                   workers
 */
export function buildConsumers(ctx: ServiceContext, deps: NotifyDeps, queues: Pick<typeof QUEUES, 'notificationsInputs' | 'notificationsResults'> & NotifyQueues = QUEUES): ConsumerSpec[] {
  const sendSpec = (queue: QueueDef, lane: 'SMS' | 'WHATSAPP'): ConsumerSpec => ({
    queue,
    inbox: false,
    runOn: 'worker',
    handler: async (env: Envelope<unknown>) => {
      const job = parse(SendJob, env.payload);
      if (job.channel !== lane) throw new PermanentError(`job for ${job.channel} delivered to the ${lane} queue`);
      const res = await runSendJob(deps, job, {
        // back-pressure / vendor refusal: the same job again after a delay, through the queue's own retry tier. It is
        // published (confirmed) BEFORE this handler returns, so the original is only acked once the copy is safe.
        requeue: async (next, delayMs, priority) => {
          await ctx.broker.publish({
            exchange: '',
            routingKey: `${queue.name}.retry.${retryTier(delayMs)}`,
            body: { ...env, payload: next },
            options: { priority, messageId: env.id, headers: { 'x-trace-id': env.traceId } },
          });
        },
      });
      sendOutcomes.inc({ lane, outcome: res.status === 'SKIPPED' || res.status === 'REQUEUED' ? `${res.status.toLowerCase()}_${res.reason}` : res.status.toLowerCase() });
      if (res.status === 'UNKNOWN' || res.status === 'ESCALATED') deps.log.info({ notificationId: job.notificationId, lane, res }, 'send outcome');
    },
  });

  return [
    {
      queue: queues.notificationsInputs,
      handler: async (env, hc) => {
        const at = deps.clock.iso(env.examId);
        switch (env.type) {
          case 'exam.created':
            return onExamCreated(hc.db, env.examId, env.payload);
          case 'application.completed':
            await onApplicationCompleted(hc.db, env.examId, env.payload);
            return;
          case 'card.issued':
            await onCardIssued(deps, hc.db, env.examId, at, env.payload);
            return;
          case 'payment.refunded':
            await onRefund(deps, hc.db, env.examId, at, env.payload);
            return;
          case 'ops.alert':
            await onAlert(deps, hc.db, env);
            return;
          default:
            // seat.assigned: the card.issued v2 event already carries centre, shift and seat for the message text, so the
            // seat summary is not needed. The queue binding is fixed by the contracts; the message is acknowledged.
            return;
        }
      },
    },
    {
      queue: queues.notificationsResults,
      runOn: 'worker',
      handler: async (env, hc) => {
        switch (env.type) {
          case 'result.rows':
            await ingestResultRows(hc.db, deps.cfg, deps.queues, env.examId, env.payload);
            return;
          case 'result.published':
            await onResultPublished(hc.db, deps.cfg, deps.queues, env.examId, env.payload);
            return;
          case 'result.revision_withdrawn':
            await onRevisionWithdrawn(hc.db, deps.cfg, env.examId, env.payload, deps.clock.iso(env.examId));
            return;
          default:
            return;
        }
      },
    },
    {
      queue: queues.jobsNotifyPlan,
      inbox: false,
      runOn: 'worker',
      handler: async (env: Envelope<unknown>) => {
        const job = parse(PlanJob, env.payload);
        await planChunk(deps, job.campaignId);
      },
    },
    sendSpec(queues.jobsNotifySms, 'SMS'),
    sendSpec(queues.jobsNotifyWhatsapp, 'WHATSAPP'),
  ];
}
