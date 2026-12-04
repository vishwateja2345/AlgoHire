import { SIM_PORTS } from '@ph/contracts';
import { runService, signToken } from '@ph/kernel';
import { JobManager } from './jobs';
import { simRoutes } from './routes';

/**
 * Scan-hub simulator (port 8204): "a scanning hub that uploads generated answer sheets". No database; jobs live in memory.
 * Control plane: POST /_control/jobs, GET /_control/jobs/:jobId, GET /_stats, POST /_control/plan (see routes.ts).
 */
let manager: JobManager | undefined;

void runService({
  name: 'scan-hub',
  port: SIM_PORTS['scan-hub'],
  database: false,
  messaging: false,
  routes: (ctx) =>
    simRoutes(
      ctx,
      (manager ??= new JobManager(
        () => ctx.clock.iso(),
        (hubId) => signToken({ sub: `hub-${hubId}`, role: 'hub', hubId, name: `scan hub ${hubId}` }, ctx.cfg.jwtSecret, 6 * 3600),
      )),
    ),
});
