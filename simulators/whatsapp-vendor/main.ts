import { SIM_PORTS } from '@ph/contracts';
import { runService, setRuntime } from '@ph/kernel';
import { createVendorSim } from '../../libs/sim/vendor-sim';
import type { VendorSim } from '../../libs/sim/vendor-sim';

/**
 * WhatsApp vendor simulator (port 8203): same shape as the SMS vendor (POST /v1/messages), but 99.9% reliable, a 500/s cap,
 * and receipts that arrive LATE (3 - 20 s, configurable through receiptDelayMs / receiptDelayJitterMs). More expensive:
 * `stats.costPaise` accumulates costPerMessage for every accepted message.
 */
let sim: VendorSim;

void runService({
  name: 'whatsapp-vendor',
  port: SIM_PORTS['whatsapp-vendor'],
  database: false,
  messaging: false,
  routes: (ctx) => {
    sim = createVendorSim(
      ctx.redis,
      ctx.clock,
      { webhookSecret: ctx.cfg.webhookSecret },
      {
        name: 'whatsapp',
        label: 'WhatsApp vendor',
        webhookEnv: 'NOTIFICATIONS_WEBHOOK_URL',
        defaults: {
          dropRate: 0.001,
          failReceiptRate: 0,
          rateLimitPerSec: 500,
          outage: false,
          timeoutAfterAcceptCount: 0,
          failNextCount: 0,
          failStatus: 503,
          latencyMs: 0,
          dlrDelayMs: 3_000,
          dlrDelayJitterMs: 17_000, // receipts 3 - 20 s after acceptance
          dlrEnabled: true,
          seed: 'wa-sim',
          costPerMessagePaise: 55,
        },
      },
    );
    return sim.routes;
  },
  start: () => {
    // a vendor simulator is not part of any business trace: per-request spans would add a Redis round trip to every message
    setRuntime({ redis: undefined });
    sim.startPump();
  },
  stop: () => sim.stop(),
});
