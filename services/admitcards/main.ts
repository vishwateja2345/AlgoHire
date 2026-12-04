import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import { BUCKETS } from './config';
import { consumers, depsOf } from './handlers';
import { routes } from './routes';
import { sweepOnce } from './sweeper';

/**
 * Admit cards. Scale the rendering with `ROLE=worker` replicas (compose: `--scale cards-worker=3`); API replicas serve
 * downloads, ops routes and consume the light input events. Every replica runs the exclusive sweeper loop (one at a time).
 */
void runService({
  name: 'admitcards',
  port: SERVICE_PORTS.admitcards,
  routes,
  consumers,
  buckets: [BUCKETS.cards],
  start: (ctx) => {
    const deps = depsOf(ctx);
    startLoop(
      ctx,
      'cards-sweeper',
      5_000,
      async () => {
        const r = await sweepOnce(deps);
        if (r.cardsRequeued || r.plannersResumed) ctx.log.info(r, 'sweeper re-queued work that had no live job');
      },
      { exclusive: true },
    );
  },
});
