import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import { consumers } from './handlers';
import { routes } from './routes';
import { sweepStuckObjections } from './sweeper';

void runService({
  name: 'keys',
  port: SERVICE_PORTS.keys,
  routes,
  consumers,
  start: (ctx) => {
    startLoop(ctx, 'objection-sweeper', 15_000, async () => void (await sweepStuckObjections(ctx)), { exclusive: true });
  },
});
