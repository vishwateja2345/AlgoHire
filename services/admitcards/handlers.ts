import { QUEUES } from '@ph/contracts';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { BUCKETS, loadTuning } from './config';
import type { Deps } from './config';
import { handleInput } from './inputs';
import { handlePlan } from './planner';
import { handleRender } from './render';

/** Everything the business functions need, built from the booted service context. */
export function depsOf(ctx: ServiceContext): Deps {
  return {
    pool: ctx.pool,
    store: ctx.store,
    clock: ctx.clock,
    log: ctx.log,
    qrSecret: ctx.cfg.qrSecret,
    publicBaseUrl: ctx.cfg.publicBaseUrl,
    buckets: { cards: BUCKETS.cards, photos: BUCKETS.photos },
    tuning: loadTuning(),
    signals: {
      renderQueue: async () => {
        try {
          return await ctx.broker.queueDepth(QUEUES.jobsCardsRender.name);
        } catch {
          return null;
        }
      },
    },
  };
}

/**
 * - inputs  (events, light, API replicas): one inbox transaction per message = exactly-once effects on at-least-once delivery
 * - plan / render (jobs, heavy, worker replicas, `--scale cards-worker=N`): no inbox transaction around them: they are idempotent
 *   by their own conditional updates, and must not hold a database transaction open while PDFs render. Planning is consumed
 *   `planPrefetch` messages at a time (the contract says 1) so one big or slow exam never holds up every other exam's plan:
 *   two planners can only ever collide on the SAME run, and the run's cursor (optimistic check) makes that harmless.
 */
export function consumers(ctx: ServiceContext): ConsumerSpec[] {
  const deps = depsOf(ctx);
  return [
    { queue: QUEUES.admitcardsInputs, runOn: 'api', handler: (env, h) => handleInput(h.db, deps, env) },
    { queue: QUEUES.jobsCardsPlan, runOn: 'worker', inbox: false, prefetch: deps.tuning.planPrefetch, handler: (env) => handlePlan(deps, env) },
    { queue: QUEUES.jobsCardsRender, runOn: 'worker', inbox: false, handler: (env) => handleRender(deps, env) },
  ];
}
