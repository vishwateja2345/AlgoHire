import { SERVICE_PORTS } from '@ph/contracts';
import { runService, sleep } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { seedDemoAccounts } from './accounts';
import { routes } from './routes';

/** First attempt is awaited (accounts exist before the first request in the normal case); retries never block boot. */
async function seedDemo(ctx: ServiceContext): Promise<void> {
  if (!ctx.isApi || !ctx.cfg.demoMode) return;
  try {
    await seedDemoAccounts(ctx.pool, ctx.log);
    return;
  } catch (e) {
    ctx.log.error({ err: (e as Error).message }, 'seeding demo accounts failed; retrying in the background');
  }
  void (async () => {
    for (let attempt = 2; attempt <= 8; attempt++) {
      await sleep(2_000 * attempt);
      try {
        await seedDemoAccounts(ctx.pool, ctx.log);
        return;
      } catch (e) {
        ctx.log.error({ err: (e as Error).message, attempt }, 'seeding demo accounts failed');
      }
    }
  })();
}

void runService({ name: 'identity', port: SERVICE_PORTS.identity, routes, start: seedDemo });
