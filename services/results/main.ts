import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { httpRemotes } from './env';
import type { ResultsEnv } from './env';
import { consumers } from './handlers';
import { startPublisher } from './publisher';
import { routes } from './routes';
import { runStageJob } from './stage';

const envs = new WeakMap<ServiceContext, ResultsEnv>();
const envOf = (ctx: ServiceContext): ResultsEnv => {
  let e = envs.get(ctx);
  if (!e) envs.set(ctx, (e = { pool: ctx.pool, clock: ctx.clock, log: ctx.log, remotes: httpRemotes(ctx.cfg.serviceToken) }));
  return e;
};

void runService({
  name: 'results',
  port: SERVICE_PORTS.results,
  routes: (ctx) => routes(envOf(ctx)),
  consumers: (ctx) => consumers(envOf(ctx), (examId, revision) => runStageJob(envOf(ctx), examId, revision)),
  // the publisher records publications (exclusive across replicas); it belongs with the workers
  start: (ctx) => {
    if (ctx.isWorker) startPublisher(ctx, envOf(ctx));
  },
});
