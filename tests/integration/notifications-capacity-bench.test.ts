import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRedis } from '@ph/kernel';
import type { Redis } from '@ph/kernel';
import { runSendJob } from '../../services/notifications/delivery';
import { RedisLaneLimiter } from '../../services/notifications/limiter';
import { HttpVendorClient } from '../../services/notifications/vendor';
import { createHarness, seedContacts } from './notifications-harness';
import type { Harness } from './notifications-harness';
import { closeSimEnv, startSim } from './sms-sim-harness';
import type { Started } from './sms-sim-harness';

/**
 * Capacity of ONE worker process on the send path, measured with the real moving parts but private resources: real Postgres
 * (3 statements per send), the real Redis token bucket (cap lifted, so the limiter's own overhead is included but the cap is
 * not the bottleneck), and HTTP to an in-process vendor simulator (so the vendor's CPU is charged to the same process: the
 * figure UNDER-states a worker talking to a separate vendor). This is what decides how many notify-worker replicas the 500/s
 * WhatsApp lane needs.
 */
const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const N = Number(process.env.NOTIF_BENCH_N ?? 3000);
const PREFIX = `notifytest:${randomUUID().slice(0, 8)}`;
let h: Harness;
let redis: Redis;
let vendor: Started;

beforeAll(async () => {
  h = await createHarness();
  redis = createRedis(REDIS);
  vendor = await startSim({ dropRate: 0, rateLimitPerSec: 0, dlrEnabled: false }, { name: 'whatsapp' });
}, 60_000);
afterAll(async () => {
  await h.close();
  for (const k of [`bucket:${PREFIX}:sms`, `bucket:${PREFIX}:whatsapp`, `${PREFIX}:pause:sms`, `${PREFIX}:pause:whatsapp`, `${PREFIX}:fail:sms`, `${PREFIX}:fail:whatsapp`]) await redis.del(k);
  redis.disconnect();
  await closeSimEnv();
});

describe('send-path capacity of one worker process', () => {
  it(`runs ${N} WhatsApp sends with 50 in flight (the consumer prefetch) and reports sends/second`, async () => {
    const examId = `bench-${randomUUID().slice(0, 6)}`;
    const ids = Array.from({ length: N }, (_, i) => `${examId}-c${i}`);
    await seedContacts(h.pool, examId, ids);
    const at = h.clock.iso(examId);
    const nids = (
      await h.pool.query<{ id: string }>(
        `insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, planned_channel, priority, payload, created_at)
         select gen_random_uuid(), $1, u.cid, 'REFUND_ISSUED', 'bench:' || u.cid, 'WHATSAPP', 1, jsonb_build_object('text', 'bench message'), $3::timestamptz
           from unnest($2::text[]) as u(cid) returning id`,
        [examId, ids, at],
      )
    ).rows.map((r) => r.id);

    const cfg = { ...h.deps.cfg, capPerSec: { SMS: 1_000_000, WHATSAPP: 1_000_000 }, maxTokenWaitMs: 10_000 };
    const deps = {
      ...h.deps,
      cfg,
      vendors: { SMS: new HttpVendorClient('SMS', vendor.url, 5000), WHATSAPP: new HttpVendorClient('WHATSAPP', vendor.url, 5000) },
      limiter: new RedisLaneLimiter(redis, PREFIX),
    };
    let next = 0;
    let sent = 0;
    const t0 = performance.now();
    await Promise.all(
      Array.from({ length: 50 }, async () => {
        for (;;) {
          const i = next++;
          if (i >= N) return;
          const r = await runSendJob(deps, { notificationId: nids[i]!, channel: 'WHATSAPP', attempt: 0 }, { requeue: async () => undefined });
          if (r.status === 'SENT') sent++;
        }
      }),
    );
    const secs = (performance.now() - t0) / 1000;
    const perSec = sent / secs;
    console.log(
      `[send-path] one worker process, 50 in flight, vendor in the same process: ${sent} sends in ${secs.toFixed(2)}s = ${Math.round(perSec)} sends/s ` +
        `(3 DB statements + 1 Redis token op + 1 HTTP call each) -> ${Math.ceil(475 / perSec)} worker replica(s) saturate the 475/s WhatsApp bucket, ${Math.ceil(95 / perSec)} the 95/s SMS bucket`,
    );
    expect(sent).toBe(N);
    expect(vendor.sim).toBeTruthy();
    expect((await vendor.call('GET', '/_stats')).body).toMatchObject({ accepted: N, duplicateRequests: 0 });
    expect(perSec).toBeGreaterThan(100); // pathology detector; the figure above is the result
  }, 120_000);
});
