import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import { BUCKET } from './domain';
import { consumers } from './handlers';
import { routes } from './routes';
import { sweepStuckReads } from './sweep';

// API processes serve hubs, reviewers and centres; worker processes (ROLE=worker) run the OMR reading.
// Everything is safe with any number of replicas and with SIGKILL at any moment.
void runService({
  name: 'scanning',
  port: SERVICE_PORTS.scanning,
  buckets: [BUCKET],
  routes: (ctx) => routes(ctx),
  consumers: (ctx) => consumers(ctx),
  start: (ctx) => {
    startLoop(
      ctx,
      'sweep-stuck-reads',
      60_000,
      async () => {
        const n = await sweepStuckReads(ctx);
        if (n > 0) ctx.log.warn({ sheets: n }, 'stuck sheets re-queued for reading');
      },
      { exclusive: true },
    );
  },
});
