import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { messagesTotal, sleep } from '@ph/kernel';
import type { Envelope } from '@ph/contracts';
import { sendOutcomes } from '../../services/notifications/metrics';
import { campaignDetail } from '../../services/notifications/views';
import { configureCampaign, loadCampaign } from '../../services/notifications/campaigns';
import { computeInvariants } from '../../services/notifications/invariants';
import { candId, candidateRecord, publishedPayload, resultRow, phoneOf } from './notifications-harness';
import { startStack } from './notifications-stack';
import type { Stack } from './notifications-stack';
import { closeSimEnv, startSim, until } from './sms-sim-harness';
import type { Started } from './sms-sim-harness';

/**
 * End to end through the real moving parts: RabbitMQ queues, the outbox relay, the plan / sms / whatsapp consumers on
 * several replicas sharing one Redis token bucket, the real vendor client against the vendor simulators, signed receipts
 * posted into the real webhook route, the reconciler loop, campaign completion.
 */
let sms: Started;
let wa: Started;
let stack: Stack;

const ev = (type: string, examId: string, payload: unknown, version = 1): Envelope<unknown> => ({
  id: randomUUID(),
  type,
  version,
  examId,
  occurredAt: new Date().toISOString(),
  producer: 'test',
  traceId: `tr-${randomUUID().slice(0, 6)}`,
  payload,
});

const examName = (p: string) => `${p}-${randomUUID().slice(0, 6)}`;
const q = async (sql: string, args: unknown[] = []) => (await stack.db.pool.query(sql, args)).rows;
const n1 = async (sql: string, args: unknown[] = []) => Number((await q(sql, args))[0].n);

async function publishContacts(examId: string, n: number): Promise<void> {
  for (let i = 0; i < n; i += 200) {
    const items = Array.from({ length: Math.min(200, n - i) }, (_, j) => candidateRecord(examId, i + j));
    await stack.publishEvent(ev('application.completed', examId, { items }));
  }
  await until(async () => (await n1(`select count(*)::int as n from contacts where exam_id = $1`, [examId])) === n, 30_000);
}

async function publishResults(examId: string, revision: number, n: number): Promise<void> {
  const pages = Math.ceil(n / 200);
  for (let p = 0; p < pages; p++) {
    const items = Array.from({ length: Math.min(200, n - p * 200) }, (_, j) => resultRow(examId, p * 200 + j));
    await stack.publishEvent(ev('result.rows', examId, { revision, page: p + 1, items }));
  }
  await until(async () => (await n1(`select coalesce(sum(rows), 0)::int as n from result_pages where exam_id = $1 and revision = $2`, [examId, revision])) === n, 30_000);
  await stack.publishEvent(ev('result.published', examId, publishedPayload({ clock: stack.deps.clock } as never, examId, revision, n)));
}

const campaignId = async (examId: string, revision: number): Promise<string> => (await q(`select id from campaigns where exam_id = $1 and revision = $2`, [examId, revision]))[0]!.id;

async function waitComplete(examId: string, revision: number, ms = 90_000): Promise<string> {
  await until(async () => (await q(`select state from campaigns where exam_id = $1 and revision = $2`, [examId, revision]))[0]?.state === 'COMPLETE', ms, 100);
  return campaignId(examId, revision);
}

async function groundTruth(sim: Started): Promise<{ recipients: Map<string, number>; stats: any }> {
  const recipients = new Map<string, number>();
  let cursor: string | null = '0';
  while (cursor !== null) {
    const page: any = (await sim.call('GET', `/_report?limit=1000&cursor=${cursor}`)).body;
    for (const it of page.items) recipients.set(it.to, (recipients.get(it.to) ?? 0) + it.messages.length);
    cursor = page.nextCursor;
  }
  return { recipients, stats: (await sim.call('GET', '/_stats')).body };
}

/** Sum of a prom-client counter over the label sets matching `where` (the registry is process-wide: measure deltas). */
async function counterSum(c: { get(): Promise<{ values: Array<{ value: number; labels: Record<string, unknown> }> }> }, where: Record<string, string> = {}): Promise<number> {
  return (await c.get()).values.filter((v) => Object.entries(where).every(([k, x]) => v.labels[k] === x)).reduce((a, v) => a + v.value, 0);
}
const sendCounts = async () => ({
  delivered: await counterSum(sendOutcomes),
  sent: await counterSum(sendOutcomes, { outcome: 'sent' }),
  suppressed: await counterSum(sendOutcomes, { outcome: 'skipped_already_attempted' }),
  requeued: (await counterSum(sendOutcomes, { outcome: 'requeued_vendor_rejected' })) + (await counterSum(sendOutcomes, { outcome: 'requeued_no_token' })),
});

beforeAll(async () => {
  // hangMs 3 s > the platform's 1.5 s vendor timeout: "accept then hang" is a genuine ambiguous outcome
  sms = await startSim({ dropRate: 0.02, rateLimitPerSec: 100, dlrDelayMs: 50, dlrDelayJitterMs: 150 }, { hangMs: 3000 });
  wa = await startSim({ dropRate: 0, rateLimitPerSec: 500, dlrDelayMs: 100, dlrDelayJitterMs: 300, costPerMessagePaise: 55 }, { name: 'whatsapp' });
  stack = await startStack({ smsUrl: sms.url, waUrl: wa.url, replicas: 3 });
}, 90_000);

afterAll(async () => {
  await stack?.stop();
  await closeSimEnv();
}, 60_000);

describe('scenario 13 shape: SMS capped at 100/s dropping 2%, three worker replicas, real simulators', () => {
  it('every candidate is reached, nobody gets a duplicate on any channel, fallbacks match the silent drops', async () => {
    const examId = examName('s13');
    const N = 600;
    await publishContacts(examId, N);
    // scenarios shrink the window and the receipt time-outs through POST /campaigns: 5 s window => 450 on SMS, 150 on WhatsApp
    await configureCampaign(stack.db.pool, stack.deps.cfg, stack.deps.queues, examId, 1, { windowSeconds: 5, smsReceiptTimeoutSec: 4, waReceiptTimeoutSec: 5 });
    const t0 = Date.now();
    await publishResults(examId, 1, N);

    // nothing may have been sent before result.published; after it the whole thing runs by itself
    const id = await waitComplete(examId, 1);
    const elapsedMs = Date.now() - t0;
    const camp = (await loadCampaign(stack.db.pool, id))!;
    const d = await campaignDetail(stack.db.pool, stack.deps.cfg, camp, Date.now());
    const smsTruth = await groundTruth(sms);
    const waTruth = await groundTruth(wa);

    // plan: the capacity maths and the stable split
    expect(d.plan).toMatchObject({ targets: N, smsPlanned: 450, waPlanned: 150, feasible: true });
    expect(d.plannedByChannel).toEqual({ SMS: 450, WHATSAPP: 150 });

    // everybody reached; the reconciler found the silent drops and reached them another way
    expect(d.targets).toMatchObject({ total: N, planned: N, unplanned: 0 });
    expect(d.reached).toBe(N);
    expect(d.pending).toBe(0);
    expect(d.reachedByChannel.INAPP ?? 0).toBe(0); // WhatsApp (0% drop in this run) caught every drop: nobody needed the inbox
    expect(smsTruth.stats.dropped).toBeGreaterThan(0);
    // A receipt that merely arrives after the (deliberately short) SMS time-out is judged lost and falls back too: harmless but costly. That is ~0 on an
    // idle machine and a few percent on a CPU-starved one (the sim, 3 replicas and the webhook share this process), so the upper bound only has to rule
    // out a time-out that fires early across the board (that would be hundreds of fallbacks); the lower bound (every real drop got one) is exact.
    const LATE_RECEIPTS = Math.ceil(0.1 * 450);
    expect(d.fallbacks).toBeGreaterThanOrEqual(smsTruth.stats.dropped);
    expect(d.fallbacks).toBeLessThanOrEqual(smsTruth.stats.dropped + LATE_RECEIPTS);

    // ground truth from the vendors: every phone got the message, nobody got two on a channel, nobody got a duplicate text
    const all = new Set([...smsTruth.recipients.keys(), ...waTruth.recipients.keys()]);
    for (let i = 0; i < N; i++) expect(all.has(phoneOf(i)), `candidate ${i} was never delivered anything`).toBe(true);
    for (const [to, n] of smsTruth.recipients) expect(n, `${to} got ${n} SMS`).toBe(1);
    for (const [to, n] of waTruth.recipients) expect(n, `${to} got ${n} WhatsApp`).toBe(1);
    expect(smsTruth.stats).toMatchObject({ duplicatesByRecipientAndKey: 0, duplicateRequests: 0 }); // not even an attempt to re-send a ref
    expect(waTruth.stats).toMatchObject({ duplicatesByRecipientAndKey: 0, duplicateRequests: 0 });
    // an SMS recipient who was dropped on SMS got it on WhatsApp, and only there
    const both = [...smsTruth.recipients.keys()].filter((p) => waTruth.recipients.has(p));
    expect(both.length).toBeLessThanOrEqual(LATE_RECEIPTS); // only candidates whose SMS receipt was merely late

    // the shared token bucket held across 3 replicas: the vendor never saw more than its cap and (almost) never had to say no
    expect(smsTruth.stats.perSecondMax).toBeLessThanOrEqual(100);
    // without the shared bucket 150 prefetched jobs would hit the vendor at once (hundreds of 429s); with it a few bunch up only when the box is busy
    expect(smsTruth.stats.rejected429).toBeLessThanOrEqual(Math.ceil(0.2 * smsTruth.stats.accepted));
    const rate = (await q(`select count(*)::int as n, extract(epoch from (max(sent_at) - min(sent_at))) as secs from deliveries where channel = 'SMS' and exam_id = $1`, [examId]))[0];
    const smsPerSec = rate.n / Math.max(rate.secs, 0.001);
    console.log(
      `[scenario13] ${N} targets: planned SMS ${d.plannedByChannel.SMS} / WhatsApp ${d.plannedByChannel.WHATSAPP}; SMS sent ${rate.n} in ${Number(rate.secs).toFixed(2)}s = ${smsPerSec.toFixed(1)} sms/s ` +
        `(vendor peak ${smsTruth.stats.perSecondMax}/s, 429s ${smsTruth.stats.rejected429}); drops ${smsTruth.stats.dropped}, fallbacks ${d.fallbacks}; ` +
        `cost ${d.cost.actualPaise} paise (plan ${d.cost.estimatedPaise}); whole campaign ${(elapsedMs / 1000).toFixed(1)}s`,
    );
    // a pathology detector, not the measurement (printed above: ~95/s on an idle machine, which the in-process harness shares with the whole stack):
    // a stuck limiter or a per-message back-off ladder would be an order of magnitude lower. The cap itself is the hard, load-independent check below.
    expect(smsPerSec).toBeGreaterThan(35);
    expect(smsPerSec).toBeLessThanOrEqual(100);

    // the platform's own invariants and exactly one completion event
    const inv = await computeInvariants(stack.db.pool, stack.deps.cfg, examId);
    expect(inv.filter((c) => !c.ok), JSON.stringify(inv)).toEqual([]);
    expect(await n1(`select count(*)::int as n from outbox where body->>'type' = 'campaign.completed' and body->>'examId' = $1`, [examId])).toBe(1);
  }, 120_000);

  it('rate-limit back-pressure: a vendor stricter than our bucket answers 429, jobs are requeued with a delay, none is lost, none is duplicated', async () => {
    await sms.call('POST', '/_reset', {});
    await sms.call('PUT', '/_control', { rateLimitPerSec: 30, dropRate: 0 });
    const examId = examName('bp');
    const N = 120;
    await publishContacts(examId, N);
    await configureCampaign(stack.db.pool, stack.deps.cfg, stack.deps.queues, examId, 1, { windowSeconds: 3600, smsReceiptTimeoutSec: 60, waReceiptTimeoutSec: 60 });
    await publishResults(examId, 1, N);
    const id = await waitComplete(examId, 1, 100_000);
    const d = await campaignDetail(stack.db.pool, stack.deps.cfg, (await loadCampaign(stack.db.pool, id))!, Date.now());
    const truth = await groundTruth(sms);
    expect(truth.stats.rejected429).toBeGreaterThan(0); // the path really ran
    expect(d.vendorRejections.SMS).toBeGreaterThan(0);
    expect(d.reached).toBe(N);
    expect(d.actual.SMS.byState).toEqual({ DELIVERED: N }); // everybody on SMS: a refusal is a retry, never an escalation
    expect(d.actual.WHATSAPP).toBeUndefined();
    expect(truth.stats).toMatchObject({ accepted: N, delivered: N, duplicatesByRecipientAndKey: 0, duplicateRequests: 0 });
    expect(truth.stats.perSecondMax).toBeLessThanOrEqual(30);
    for (const [, n] of truth.recipients) expect(n).toBe(1);
    // the broker has nothing left: no lost, no stuck jobs
    expect(await n1(`select count(*)::int as n from deliveries where exam_id = $1 and state = 'REJECTED'`, [examId])).toBe(0);
    console.log(`[backpressure] ${N} targets through a 30/s vendor: ${truth.stats.rejected429} x 429, all ${d.reached} reached, 0 duplicates`);
    await sms.call('PUT', '/_control', { rateLimitPerSec: 100, dropRate: 0.02 });
  }, 140_000);

  it('ambiguous outcome: the vendor accepts but the response is lost (client timeout) -> never re-sent on SMS; the receipt settles it', async () => {
    await sms.call('POST', '/_reset', {});
    await sms.call('PUT', '/_control', { dropRate: 0, timeoutAfterAcceptCount: 5 });
    const examId = examName('amb');
    const N = 30;
    await publishContacts(examId, N);
    await configureCampaign(stack.db.pool, stack.deps.cfg, stack.deps.queues, examId, 1, { windowSeconds: 3600, smsReceiptTimeoutSec: 60, waReceiptTimeoutSec: 60 });
    await publishResults(examId, 1, N);
    const id = await waitComplete(examId, 1, 100_000);
    const d = await campaignDetail(stack.db.pool, stack.deps.cfg, (await loadCampaign(stack.db.pool, id))!, Date.now());
    const truth = await groundTruth(sms);
    // the receipts overtook the hung responses (the campaign completed while 5 calls were still hanging); wait for the client time-outs to be booked
    await until(async () => (await n1(`select count(*)::int as n from deliveries where exam_id = $1 and channel = 'SMS' and detail = 'timeout'`, [examId])) === 5, 15_000, 100);
    expect(truth.stats).toMatchObject({ accepted: N, delivered: N, duplicateRequests: 0, duplicatesByRecipientAndKey: 0 }); // each SMS exactly once
    expect(d.actual.SMS.byState).toEqual({ DELIVERED: N });
    expect(d.actual.WHATSAPP).toBeUndefined(); // the receipts (matched by clientRef) settled them: no costly fallback
    expect(d.reached).toBe(N);
    await sms.call('PUT', '/_control', { dropRate: 0.02 });
  }, 140_000);

  it('a worker replica dying mid-campaign: its unacked jobs are redelivered to the others and nothing is sent twice', async () => {
    await sms.call('POST', '/_reset', {});
    await sms.call('PUT', '/_control', { dropRate: 0, rateLimitPerSec: 100 });
    const examId = examName('kill');
    const N = 300;
    await publishContacts(examId, N);
    await configureCampaign(stack.db.pool, stack.deps.cfg, stack.deps.queues, examId, 1, { windowSeconds: 3600, smsReceiptTimeoutSec: 60, waReceiptTimeoutSec: 60 });
    const before = await sendCounts();
    await publishResults(examId, 1, N);
    await until(async () => (await n1(`select count(*)::int as n from deliveries where exam_id = $1 and channel = 'SMS'`, [examId])) >= 40, 30_000, 50);
    await stack.stopReplica(0);
    const id = await waitComplete(examId, 1, 100_000);
    const d = await campaignDetail(stack.db.pool, stack.deps.cfg, (await loadCampaign(stack.db.pool, id))!, Date.now());
    const truth = await groundTruth(sms);
    expect(d.reached).toBe(N);
    expect(truth.stats).toMatchObject({ delivered: N, duplicateRequests: 0, duplicatesByRecipientAndKey: 0 });
    for (const [, n] of truth.recipients) expect(n).toBe(1);
    const inv = await computeInvariants(stack.db.pool, stack.deps.cfg, examId);
    expect(inv.filter((c) => !c.ok)).toEqual([]);
    const after = await sendCounts();
    const jobsRun = after.delivered - before.delivered;
    const suppressed = after.suppressed - before.suppressed;
    console.log(`[dedupe/send] replica killed mid-campaign: ${jobsRun} send-job executions for ${N} notifications -> ${truth.stats.accepted} vendor accepts; ${suppressed} redelivered jobs suppressed by reserve-first (dedupe ratio ${((100 * suppressed) / Math.max(jobsRun, 1)).toFixed(1)}% of executions), duplicates at the vendor: ${truth.stats.duplicateRequests + truth.stats.duplicatesByRecipientAndKey}`);
    await sms.call('PUT', '/_control', { dropRate: 0.02 });
  }, 140_000);

  it('a vendor outage: sends stop (circuit open), jobs wait, and when the vendor recovers every candidate is still reached once', async () => {
    await sms.call('POST', '/_reset', {});
    await sms.call('PUT', '/_control', { dropRate: 0, rateLimitPerSec: 100, outage: true });
    const examId = examName('outage');
    const N = 60;
    await publishContacts(examId, N);
    await configureCampaign(stack.db.pool, stack.deps.cfg, stack.deps.queues, examId, 1, { windowSeconds: 3600, smsReceiptTimeoutSec: 60, waReceiptTimeoutSec: 60 });
    await publishResults(examId, 1, N);
    await sleep(3500);
    const during = (await sms.call('GET', '/_stats')).body;
    expect(during.accepted).toBe(0);
    expect(during.rejected503).toBeGreaterThan(0);
    // far fewer vendor calls than jobs x time: the shared pause keeps replicas from hammering a dead vendor
    expect(during.rejected503).toBeLessThan(N * 4);
    await sms.call('PUT', '/_control', { outage: false });
    const tOut = Date.now();
    const id = await waitComplete(examId, 1, 120_000);
    console.log(`[outage] vendor back -> all ${N} reached after ${Math.round((Date.now() - tOut) / 100) / 10}s`);
    const d = await campaignDetail(stack.db.pool, stack.deps.cfg, (await loadCampaign(stack.db.pool, id))!, Date.now());
    const truth = await groundTruth(sms);
    expect(d.reached).toBe(N);
    expect(truth.stats).toMatchObject({ accepted: N, delivered: N, duplicateRequests: 0, duplicatesByRecipientAndKey: 0 });
    expect(d.actual.WHATSAPP).toBeUndefined();
    await sms.call('PUT', '/_control', { dropRate: 0.02 });
  }, 180_000);
});

describe('lane rates', () => {
  it('the WhatsApp lane (the share the planner moves off SMS) flows through the shared bucket at close to its cap, never above it', async () => {
    await sms.call('POST', '/_reset', {});
    await wa.call('POST', '/_reset', {});
    await sms.call('PUT', '/_control', { dropRate: 0, rateLimitPerSec: 100 });
    await wa.call('PUT', '/_control', { dropRate: 0, rateLimitPerSec: 500, dlrDelayMs: 50, dlrDelayJitterMs: 100 });
    const examId = examName('lane');
    const N = 1500;
    await publishContacts(examId, N);
    // window 2 s: SMS share = 100 x 2 x 0.9 = 180, WhatsApp takes the other 1,320
    await configureCampaign(stack.db.pool, stack.deps.cfg, stack.deps.queues, examId, 1, { windowSeconds: 2, smsReceiptTimeoutSec: 30, waReceiptTimeoutSec: 30 });
    await publishResults(examId, 1, N);
    const id = await waitComplete(examId, 1, 100_000);
    const d = await campaignDetail(stack.db.pool, stack.deps.cfg, (await loadCampaign(stack.db.pool, id))!, Date.now());
    expect(d.plannedByChannel).toEqual({ SMS: 180, WHATSAPP: 1320 });
    expect(d.reached).toBe(N);
    const lane = async (ch: string) => (await q(`select count(*)::int as n, extract(epoch from (max(sent_at) - min(sent_at))) as secs from deliveries where exam_id = $1 and channel = $2`, [examId, ch]))[0];
    const [w, s1] = [await lane('WHATSAPP'), await lane('SMS')];
    const waRate = w.n / Math.max(Number(w.secs), 0.001);
    const smsRate = s1.n / Math.max(Number(s1.secs), 0.001);
    const waTruth = await groundTruth(wa);
    const smsTruth = await groundTruth(sms);
    expect(waTruth.stats.perSecondMax).toBeLessThanOrEqual(500);
    expect(smsTruth.stats.perSecondMax).toBeLessThanOrEqual(100);
    expect(waTruth.stats).toMatchObject({ accepted: 1320, duplicateRequests: 0, duplicatesByRecipientAndKey: 0 });
    console.log(
      `[lanes] ${N} targets in a 2 s window: SMS lane ${s1.n} sends in ${Number(s1.secs).toFixed(2)}s = ${smsRate.toFixed(0)}/s (vendor peak ${smsTruth.stats.perSecondMax}/s, cap 100); ` +
        `WhatsApp lane ${w.n} sends in ${Number(w.secs).toFixed(2)}s = ${waRate.toFixed(0)}/s (vendor peak ${waTruth.stats.perSecondMax}/s, cap 500, 429s ${waTruth.stats.rejected429}); both lanes ran in parallel`,
    );
    // independence of the lanes, as the VENDOR saw it: in at least one second WhatsApp carried more than the whole SMS cap, which a lane
    // tied to the SMS bucket or to a serial loop cannot do. (Average rates are printed above but not asserted: they are CPU-bound in this single
    // process and swing 5x with machine load.)
    expect(waTruth.stats.perSecondMax).toBeGreaterThan(100);
    await sms.call('PUT', '/_control', { dropRate: 0.02 });
  }, 150_000);
});

describe('events through the real consumers (inbox + business de-duplication)', () => {
  it('scenario 3 shape: card.issued v2 delivered twice (same event, and re-emitted) -> exactly one SMS per moved candidate; v1 is silent', async () => {
    await sms.call('POST', '/_reset', {});
    await sms.call('PUT', '/_control', { dropRate: 0, rateLimitPerSec: 100 });
    const examId = examName('s3');
    const N = 25;
    await publishContacts(examId, N);
    const mkItem = (i: number, version: number) => ({
      candidateId: candId(examId, i),
      rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
      version,
      token: `tok-${i}-${version}`,
      objectKey: `cards/${i}`,
      runId: 'run-9',
      centre: { id: 'C-009', name: 'Govt Junior College', district: 'Tirupati', address: 'Station Rd' },
      shift: { id: 3, label: 'Shift 3', date: '2026-12-13', startTime: '14:30', endTime: '17:30' },
      seatNo: 100 + i,
      accommodations: { groundFloor: false, scribe: false },
      photoVersion: 1,
      urgent: true,
      issuedAt: new Date().toISOString(),
    });
    const inputsQueue = stack.queues.notificationsInputs.name;
    const dupBefore = await counterSum(messagesTotal, { queue: inputsQueue, outcome: 'duplicate' });
    // first issue (v1) for everybody: announced by nobody
    await stack.publishEvent(ev('card.issued', examId, { items: Array.from({ length: N }, (_, i) => mkItem(i, 1)) }, 2));
    // the centre was cancelled: all 25 moved, card v2 issued
    const moved = ev('card.issued', examId, { items: Array.from({ length: N }, (_, i) => mkItem(i, 2)) }, 2);
    await stack.publishEvent(moved);
    await stack.publishEvent(moved); // broker redelivery: the same event id
    await stack.publishEvent(ev('card.issued', examId, { items: Array.from({ length: N }, (_, i) => mkItem(i, 2)) }, 2)); // producer re-emit: new event id, same business facts
    await until(async () => (await n1(`select count(*)::int as n from deliveries where exam_id = $1 and state = 'DELIVERED'`, [examId])) === N, 40_000, 100);
    await sleep(500);
    expect(await n1(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(N);
    expect(await n1(`select count(*)::int as n from notifications where exam_id = $1 and kind = 'CARD_REISSUED' and priority = 9`, [examId])).toBe(N);
    const truth = await groundTruth(sms);
    expect(truth.stats).toMatchObject({ accepted: N, delivered: N, duplicatesByRecipientAndKey: 0, duplicateRequests: 0 });
    for (const [, n] of truth.recipients) expect(n).toBe(1);
    const sample = (await sms.call('GET', `/_delivered/${phoneOf(0)}`)).body.messages;
    expect(sample).toHaveLength(1);
    const inboxDup = (await counterSum(messagesTotal, { queue: inputsQueue, outcome: 'duplicate' })) - dupBefore;
    const announced = 4 * N; // 1 v1 event + the v2 event (delivered twice) + the producer's re-emit, each carrying N items
    console.log(
      `[dedupe/cards] ${announced} candidate announcements in 4 events (1 v1 + v2 x3) -> ${N} notifications -> ${truth.stats.accepted} SMS accepted by the vendor: ` +
        `${(((announced - N) * 100) / announced).toFixed(0)}% suppressed (${inboxDup} whole event redelivery by the inbox = ${inboxDup * N} items; ${N} v1 items by policy; ${announced - N - inboxDup * N - N} items by the version high-water mark / dedupe key)`,
    );
  }, 120_000);
});
