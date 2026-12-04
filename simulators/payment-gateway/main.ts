import { SIM_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { simRoutes } from './routes';
import { GatewaySim } from './sim';

/**
 * Payment gateway simulator: no database, state in Redis (see sim.ts). One process type: the HTTP API and the
 * callback scheduler run together, and any number of replicas may run side by side (callbacks are claimed atomically).
 */
let sim: GatewaySim | undefined;
const simOf = (ctx: ServiceContext): GatewaySim =>
  (sim ??= new GatewaySim({
    redis: ctx.redis,
    clock: ctx.clock,
    webhookSecret: ctx.cfg.webhookSecret,
    publicUrl: (process.env.PAYMENT_GATEWAY_PUBLIC_URL ?? `http://localhost:${ctx.cfg.port}`).replace(/\/$/, ''),
  }));

void runService({
  name: 'payment-gateway',
  port: SIM_PORTS['payment-gateway'],
  database: false,
  messaging: false,
  routes: (ctx) => simRoutes(simOf(ctx)),
  start: (ctx) => {
    // callbacks are scheduled against the EXAM clock: advancing it by an hour delivers "the callback an hour late" at once
    startLoop(ctx, 'callbacks', 200, async () => void (await simOf(ctx).tick()), { immediate: true });
  },
});
