import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import { consumers } from './handlers';
import { watchdogTick } from './loops';
import { routes } from './routes';

void runService({
  name: 'scoring',
  port: SERVICE_PORTS.scoring,
  routes,
  consumers,
  start: (ctx) => {
    // the re-score saga's safety net: lost chunk messages are re-sent, stuck runs raise ops.alert
    if (ctx.isWorker) startLoop(ctx, 'rescore-watchdog', 10_000, async () => void (await watchdogTick(ctx.pool, { clock: ctx.clock })), { exclusive: true });
  },
});
