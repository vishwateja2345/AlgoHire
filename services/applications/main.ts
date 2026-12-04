import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import { ensureAvatars } from './avatars';
import { consumers } from './handlers';
import { PHOTO_BUCKET } from './photo';
import { routes } from './routes';

void runService({
  name: 'applications',
  port: SERVICE_PORTS.applications,
  routes,
  consumers,
  buckets: [PHOTO_BUCKET],
  start: async (ctx) => {
    // The stand-in photos seeded applicants point at. Failure is not fatal: the seed endpoint ensures them again before use.
    if (ctx.isApi && ctx.cfg.demoMode) await ensureAvatars(ctx.store, ctx.log).catch((e: Error) => ctx.log.warn({ err: e.message }, 'could not create seed avatars at boot'));
  },
});
