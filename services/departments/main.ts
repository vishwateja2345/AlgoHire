import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { consumers } from './handlers';
import { startDelivery } from './delivery';
import { routes } from './routes';

void runService({
  name: 'departments',
  port: SERVICE_PORTS.departments,
  routes: (ctx: ServiceContext) => routes({ pool: ctx.pool, clock: ctx.clock, log: ctx.log, demoMode: ctx.cfg.demoMode }),
  consumers: (ctx: ServiceContext) => consumers(ctx.clock),
  // webhook delivery is exclusive across replicas and belongs with the workers
  start: (ctx: ServiceContext) => {
    if (ctx.isWorker) startDelivery(ctx, { pool: ctx.pool, clock: ctx.clock, log: ctx.log });
  },
});
