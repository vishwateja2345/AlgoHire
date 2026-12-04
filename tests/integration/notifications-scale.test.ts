import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { withTx } from '@ph/kernel';
import { assignChannels, planCapacity } from '../../services/notifications/capacity';
import { ensureCampaign, ingestResultRows, onResultPublished, planChunk } from '../../services/notifications/campaigns';
import { computeInvariants } from '../../services/notifications/invariants';
import { completeCampaigns, reconcileExam } from '../../services/notifications/reconciler';
import { campaignDetail, summary } from '../../services/notifications/views';
import { candId, createHarness, publishedPayload, resultRow } from './notifications-harness';
import type { Harness } from './notifications-harness';

/**
 * Scale check of the set-based paths with the REAL database (no broker): result-row ingest, capacity planning in chunks,
 * the reconciler draining a pile of silent losses, and the staff read endpoints. N defaults to 100,000 (a ninth of the
 * real audience); the numbers are printed and extrapolated linearly (everything here is set-based, no per-candidate round trip).
 */
const N = Number(process.env.NOTIF_SCALE_N ?? 100_000);
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
}, 60_000);
afterAll(async () => {
  await h.close();
});

const ms = async <T>(fn: () => Promise<T>): Promise<[T, number]> => {
  const t0 = performance.now();
  const out = await fn();
  return [out, performance.now() - t0];
};
const rate = (n: number, millis: number) => Math.round((n * 1000) / millis);

describe(`result campaign at scale (${N.toLocaleString('en-IN')} targets)`, () => {
  it('ingests, plans (exact capacity split), reconciles a pile of silent losses and answers the staff views', async () => {
    const examId = `scale-${randomUUID().slice(0, 6)}`;
    const ids = Array.from({ length: N }, (_, i) => candId(examId, i));
    const PAGE = 500;
    // a 30-minute window: 162,000 of every 9,00,000 on SMS; scale the window so the SAME 18% / 82% split is exercised at this N
    const windowSeconds = Math.max(1, Math.round((N * 0.18) / (100 * 0.9)));
    await ensureCampaign(h.pool, h.deps.cfg, examId, 1);
    await h.pool.query(`update campaigns set window_seconds = $2 where exam_id = $1 and revision = 1`, [examId, windowSeconds]);

    // --- ingest result.rows pages (what the consumer does: one transaction per page) ------------------------------
    const [, ingestMs] = await ms(async () => {
      for (let p = 0; p < N / PAGE; p++) {
        const items = Array.from({ length: Math.min(PAGE, N - p * PAGE) }, (_, j) => resultRow(examId, p * PAGE + j));
        await withTx(h.pool, (tx) => ingestResultRows(tx, h.deps.cfg, h.deps.queues, examId, { revision: 1, page: p + 1, items }));
      }
    });
    await withTx(h.pool, (tx) => onResultPublished(tx, h.deps.cfg, h.deps.queues, examId, publishedPayload(h, examId, 1, N)));
    const camp = (await h.pool.query<{ id: string }>(`select id from campaigns where exam_id = $1`, [examId])).rows[0]!;

    // --- plan: chunks of 2,000 (the plan job chain without the broker) --------------------------------------------
    let chunks = 0;
    const [, planMs] = await ms(async () => {
      for (;;) {
        chunks++;
        if ((await planChunk(h.deps, camp.id)).done) break;
      }
    });
    const planned = Number((await h.pool.query(`select count(*)::int as n from notifications where campaign_id = $1`, [camp.id])).rows[0].n);
    const jobs = Number((await h.pool.query(`select count(*)::int as n from outbox where routing_key in ('jobs.notify.sms','jobs.notify.whatsapp') and body->>'examId' = $1`, [examId])).rows[0].n);
    expect(planned).toBe(N);
    expect(jobs).toBe(N); // one send job per notification, none extra, none missing
    const plan = planCapacity({ targets: N, windowSeconds, smsRatePerSec: 100, waRatePerSec: 500, smsPricePaise: 18, waPricePaise: 55 });
    const split = (await h.pool.query<{ planned_channel: string; n: number }>(`select planned_channel, count(*)::int as n from notifications where campaign_id = $1 group by 1`, [camp.id])).rows;
    expect(Object.fromEntries(split.map((r) => [r.planned_channel, r.n]))).toEqual({ SMS: plan.smsPlanned, WHATSAPP: plan.waPlanned });
    // spot-check the split against the pure planner on a sample (full equality is asserted in the flows test)
    const sample = ids.slice(0, 2000);
    const expected = assignChannels(ids, plan);
    const got = new Map((await h.pool.query<{ candidate_id: string; planned_channel: string }>(`select candidate_id, planned_channel from notifications where campaign_id = $1 and candidate_id = any($2::text[])`, [camp.id, sample])).rows.map((r) => [r.candidate_id, r.planned_channel]));
    for (const id of sample) expect(got.get(id)).toBe(expected.get(id));

    // --- reconciler: 20,000 sent SMS never got a receipt; a clock jump makes them all due ------------------------
    const OPEN = Math.min(20_000, plan.smsPlanned);
    const at = h.clock.iso(examId);
    await h.pool.query(
      // sent at 90 per second (what the bucket allows), so the rate invariant has realistic data to judge
      `insert into deliveries (notification_id, channel, exam_id, campaign_id, state, vendor_msg_id, attempts, reserved_at, sent_at)
       select id, 'SMS', exam_id, campaign_id, 'SENT', 'v-' || id::text, 1, $3::timestamptz - make_interval(secs => rn / 90.0), $3::timestamptz - make_interval(secs => rn / 90.0)
         from (select id, exam_id, campaign_id, (row_number() over (order by id))::float8 as rn from notifications where campaign_id = $1 and planned_channel = 'SMS' limit $2) t`,
      [camp.id, OPEN, at],
    );
    h.clock.advance(130_000, examId);
    let timedOut = 0;
    const [, reconMs] = await ms(async () => {
      for (let tick = 0; tick < 100 && timedOut < OPEN; tick++) timedOut += (await reconcileExam(h.deps, examId)).timedOut; // a tick drains up to 10 x 1,000
    });
    expect(timedOut).toBe(OPEN);
    const escalated = Number((await h.pool.query(`select count(*)::int as n from outbox where routing_key = 'jobs.notify.whatsapp' and body->>'examId' = $1`, [examId])).rows[0].n);
    expect(escalated).toBeGreaterThanOrEqual(OPEN); // every silent loss got its WhatsApp step (plus the WhatsApp-primary jobs)

    // --- staff views and the invariant check over the whole campaign ----------------------------------------------
    const row = (await h.pool.query(`select * from campaigns where id = $1`, [camp.id])).rows[0];
    const campRow = { ...row, plan: row.plan } as Parameters<typeof campaignDetail>[2];
    const [detail, detailMs] = await ms(() => campaignDetail(h.pool, h.deps.cfg, campRow, h.clock.nowMs(examId)));
    const [, sumMs] = await ms(() => summary(h.pool, examId));
    const [inv, invMs] = await ms(() => computeInvariants(h.pool, h.deps.cfg, examId));
    expect(detail.targets).toMatchObject({ total: N, planned: N, unplanned: 0 });
    expect(detail.actual.SMS?.byState).toMatchObject({ NO_RECEIPT: OPEN });
    expect(inv.filter((c) => !c.ok)).toEqual([]);
    await completeCampaigns(h.deps, examId, h.clock.iso(examId), camp.id); // not complete (nobody is reached): must stay ACTIVE
    expect((await h.pool.query(`select state from campaigns where id = $1`, [camp.id])).rows[0].state).toBe('ACTIVE');

    const k = 900_000 / N;
    console.log(
      `[scale] N=${N}: ingest ${rate(N, ingestMs)} rows/s (${(ingestMs / 1000).toFixed(1)}s); plan ${rate(N, planMs)} notifications+jobs/s in ${chunks} chunks (${(planMs / 1000).toFixed(1)}s); ` +
        `reconciler ${rate(OPEN, reconMs)} escalations/s (${OPEN} in ${(reconMs / 1000).toFixed(1)}s); campaign view ${Math.round(detailMs)}ms, summary ${Math.round(sumMs)}ms, invariants ${Math.round(invMs)}ms. ` +
        `Linear extrapolation to 9,00,000: ingest ${((ingestMs * k) / 1000).toFixed(0)}s, plan ${((planMs * k) / 1000).toFixed(0)}s (sending starts after the first chunk, ~${(planMs / chunks / 1000).toFixed(2)}s)`,
    );
    expect(planMs).toBeLessThan(600_000);
  }, 900_000);
});
