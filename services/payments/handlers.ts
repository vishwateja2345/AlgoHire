import { z } from 'zod';
import { QUEUES } from '@ph/contracts';
import { PermanentError } from '@ph/kernel';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { depsOf } from './deps';
import { onApplicationSubmitted, onExamCreated, onObjectionBatchSubmitted, onObjectionDecided } from './inputs';
import { executeRefund } from './refunds';
import { verifyIntent } from './verify';
import type { Deps } from './types';

const VerifyJob = z.object({ intentId: z.string().uuid(), orderHint: z.string().nullish(), eventId: z.string().nullish(), trigger: z.string().optional() });
const RefundJob = z.object({ refundRef: z.string().min(1), trigger: z.string().optional() });

/** Handlers take their dependencies explicitly so tests can run them against a throw-away database and a fake gateway. */
export function makeConsumers(d: Deps): ConsumerSpec[] {
  return [
    {
      // events: database only, so they run inside the inbox transaction (a redelivery is a no-op) and are order-tolerant
      queue: QUEUES.paymentsInputs,
      handler: async (env, hc) => {
        switch (env.type) {
          case 'exam.created':
            return onExamCreated(hc.db, d, env);
          case 'application.submitted':
            return onApplicationSubmitted(hc.db, d, env);
          case 'objection.batch_submitted':
            return onObjectionBatchSubmitted(hc.db, d, env);
          case 'objection.decided':
            return onObjectionDecided(hc.db, d, env);
          default:
            return;
        }
      },
    },
    {
      // jobs call the gateway: no inbox transaction around an HTTP call. The effect is idempotent by construction
      // (conditional transitions behind the slot lock), and "retry later" is driven by the reconcile loop, not by the broker.
      queue: QUEUES.jobsPaymentsVerify,
      inbox: false,
      handler: async (env) => {
        const job = VerifyJob.safeParse(env.payload);
        if (!job.success) throw new PermanentError(`bad verify job: ${job.error.message}`);
        await verifyIntent(d, job.data);
      },
    },
    {
      queue: QUEUES.jobsPaymentsRefund,
      inbox: false,
      handler: async (env) => {
        const job = RefundJob.safeParse(env.payload);
        if (!job.success) throw new PermanentError(`bad refund job: ${job.error.message}`);
        await executeRefund(d, job.data.refundRef);
      },
    },
  ];
}

export const consumers = (ctx: ServiceContext): ConsumerSpec[] => makeConsumers(depsOf(ctx));
