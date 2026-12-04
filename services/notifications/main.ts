import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { buildConsumers, createDeps } from './handlers';
import type { NotifyDeps } from './delivery';
import { reconcileAll } from './reconciler';
import { buildRoutes } from './routes';

let cached: NotifyDeps | undefined;
const depsOf = (ctx: ServiceContext): NotifyDeps => (cached ??= createDeps(ctx));

/**
 * ROLE=api   HTTP (campaign views, webhooks, invariants) and the light event consumers
 * ROLE=worker bulk result consumers, planner and vendor-send jobs (scale this one), plus the reconciler loop
 * ROLE=all   both (dev and tests)
 */
void runService({
  name: 'notifications',
  port: SERVICE_PORTS.notifications,
  routes: (ctx) => buildRoutes(ctx, depsOf(ctx)),
  consumers: (ctx) => buildConsumers(ctx, depsOf(ctx)),
  start: (ctx) => {
    if (!ctx.isWorker) return;
    const deps = depsOf(ctx);
    let tick = 0;
    // exclusive (Redis lock): one reconciler at a time; every step is also idempotent, so an overlap after a slow tick is harmless.
    // Business time inside is the EXAM clock, so moving the clock makes receipt time-outs due.
    startLoop(
      ctx,
      'reconcile',
      1_000,
      async () => {
        const sweep = ++tick % 30 === 0;
        await reconcileAll(deps, { sweep, stallSec: 900 });
      },
      { exclusive: true },
    );
  },
});
