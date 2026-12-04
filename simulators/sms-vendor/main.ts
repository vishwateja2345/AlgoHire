import { SIM_PORTS } from '@ph/contracts';
import { runService, setRuntime } from '@ph/kernel';
import { createVendorSim } from '../../libs/sim/vendor-sim';
import type { VendorSim } from '../../libs/sim/vendor-sim';

/**
 * SMS vendor simulator (port 8202). Accepts 100 messages/second and silently drops ~2% - the two facts of the IT cell's
 * requirements. State lives in Redis; no database. Control plane: GET|PUT /_control, POST /_reset, GET /_stats, GET /_report.
 */
let sim: VendorSim;

void runService({
  name: 'sms-vendor',
  port: SIM_PORTS['sms-vendor'],
  database: false,
  messaging: false,
  routes: (ctx) => {
    sim = createVendorSim(
      ctx.redis,
      ctx.clock,
      { webhookSecret: ctx.cfg.webhookSecret },
      {
        name: 'sms',
        label: 'SMS vendor',
        webhookEnv: 'NOTIFICATIONS_WEBHOOK_URL',
        defaults: {
          dropRate: 0.02,
          failReceiptRate: 0,
          rateLimitPerSec: 100,
          outage: false,
          timeoutAfterAcceptCount: 0,
          failNextCount: 0,
          failStatus: 503,
          latencyMs: 0,
          dlrDelayMs: 300,
          dlrDelayJitterMs: 1700, // receipts 0.3 - 2 s after acceptance
          dlrEnabled: true,
          seed: 'sms-sim',
          costPerMessagePaise: 18,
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
