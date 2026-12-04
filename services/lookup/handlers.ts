import { QUEUES } from '@ph/contracts';
import type { QueueDef } from '@ph/contracts';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { applyForQueue } from './projections';

/**
 * Three consumers, one per queue, each applying the events of its queue to the projections it feeds. The handler runs inside the
 * kernel's transaction together with the inbox row, so a redelivered message is a no-op, and every projection is idempotent and
 * order-independent on top of that (late, duplicated or reordered events cannot corrupt state).
 *
 * Prefetch is deliberately modest: every in-flight handler holds a database connection, and the HTTP side needs connections too.
 */
export function consumers(ctx: Pick<ServiceContext, 'cfg' | 'log' | 'redis'>): ConsumerSpec[] {
  const deps = { qrSecret: ctx.cfg.qrSecret, redis: ctx.redis, log: ctx.log };
  const spec = (queue: QueueDef, prefetch: number): ConsumerSpec => ({
    queue,
    prefetch,
    handler: async (env, hc) => applyForQueue(queue.name, hc.db, deps, env, { live: true }),
  });
  return [spec(QUEUES.lookupCards, 4), spec(QUEUES.lookupResults, 4), spec(QUEUES.lookupTimeline, 8)];
}
