import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { signToken, createHttpApp, loadConfig, withTx, hmacHex } from '@ph/kernel';
import type { Envelope } from '@ph/contracts';
import type { ServiceContext } from '@ph/kernel';
import type { Server } from 'node:http';
import { assignChannels, planCapacity } from '../../services/notifications/capacity';
import { configureCampaign, ensureCampaign, ingestResultRows, loadCampaign, onResultPublished, onRevisionWithdrawn, planChunk } from '../../services/notifications/campaigns';
import { applyReceipt, clientRefOf } from '../../services/notifications/delivery';
import { onAlert, onApplicationCompleted, onCardIssued, onExamCreated, onRefund, updateExamSettings } from '../../services/notifications/inputs';
import { computeInvariants } from '../../services/notifications/invariants';
import { completeCampaigns, reconcileExam } from '../../services/notifications/reconciler';
import { buildRoutes } from '../../services/notifications/routes';
import {
  candId,
  candidateRecord,
  changedBy,
  createHarness,
  outboxSendJobs,
  planAll,
  publishedPayload,
  resultRow,
  runAllJobs,
  runJob,
  seedContacts,
} from './notifications-harness';
import type { Harness } from './notifications-harness';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const uniqExam = (p: string) => `${p}-${randomUUID().slice(0, 6)}`;
const count = async (sql: string, args: unknown[] = []): Promise<number> => Number((await h.pool.query(sql, args)).rows[0].n);
const ingest = (examId: string, revision: number, page: number, items: ReturnType<typeof resultRow>[]) => withTx(h.pool, (tx) => ingestResultRows(tx, h.deps.cfg, h.deps.queues, examId, { revision, page, items }));
const publish = (examId: string, revision: number, n: number, kind: 'INITIAL' | 'CORRECTION' = 'INITIAL') => withTx(h.pool, (tx) => onResultPublished(tx, h.deps.cfg, h.deps.queues, examId, publishedPayload(h, examId, revision, n, kind)));
const campaignOf = async (examId: string, revision: number) => (await ensureCampaign(h.pool, h.deps.cfg, examId, revision));
const sendJobCount = async (examId: string) => count(`select count(*)::int as n from outbox where routing_key in ('jobs.notify.sms','jobs.notify.whatsapp') and body->>'examId' = $1`, [examId]);

describe('result rows are invisible until result.published', () => {
  it('rows alone create no notification and no job; publication does; a withdrawn revision never notifies anybody', async () => {
    const examId = uniqExam('inv');
    await seedContacts(h.pool, examId, Array.from({ length: 12 }, (_, i) => candId(examId, i)));
    await ingest(examId, 1, 1, Array.from({ length: 6 }, (_, i) => resultRow(examId, i)));
    await ingest(examId, 1, 2, Array.from({ length: 6 }, (_, i) => resultRow(examId, i + 6)));
    const c = await campaignOf(examId, 1);
    expect(c.state).toBe('COLLECTING');
    expect(await count(`select count(*)::int as n from campaign_targets where campaign_id = $1`, [c.id])).toBe(12);
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(0);
    expect(await sendJobCount(examId)).toBe(0);
    // a plan job that arrives early (retry, manual nudge) refuses to expand an unpublished campaign
    expect(await planChunk(h.deps, c.id)).toMatchObject({ planned: 0, skipped: 'not_published' });
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(0);

    expect(await publish(examId, 1, 12)).toBe('planning');
    await planAll(h, c.id);
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1 and kind = 'RESULT'`, [examId])).toBe(12);
    expect(await sendJobCount(examId)).toBe(12);
    expect((await campaignOf(examId, 1)).state).toBe('ACTIVE');

    // withdrawn before publication
    const e2 = uniqExam('wd');
    await ingest(e2, 1, 1, Array.from({ length: 5 }, (_, i) => resultRow(e2, i)));
    await withTx(h.pool, (tx) => onRevisionWithdrawn(tx, h.deps.cfg, e2, { revision: 1, reason: 'recomputed' }, h.clock.iso(e2)));
    const w = await campaignOf(e2, 1);
    expect(w.state).toBe('WITHDRAWN');
    expect(await count(`select count(*)::int as n from campaign_targets where campaign_id = $1`, [w.id])).toBe(0);
    await ingest(e2, 1, 2, [resultRow(e2, 9)]); // a late page of the withdrawn revision is ignored too
    expect(await count(`select count(*)::int as n from campaign_targets where campaign_id = $1`, [w.id])).toBe(0);
    expect(await publish(e2, 1, 5)).toBe('withdrawn');
    expect(await planChunk(h.deps, w.id)).toMatchObject({ planned: 0 });
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [e2])).toBe(0);
    expect(await sendJobCount(e2)).toBe(0);
  });

  it('duplicate / replayed pages and a duplicate publication change nothing (idempotent)', async () => {
    const examId = uniqExam('dup');
    const rows = Array.from({ length: 8 }, (_, i) => resultRow(examId, i));
    const a = await ingest(examId, 1, 1, rows);
    const b = await ingest(examId, 1, 1, rows);
    expect(a).toMatchObject({ applied: true, inserted: 8 });
    expect(b).toMatchObject({ applied: false, reason: 'duplicate_page' });
    // the same rows re-sent under another page number add no targets either
    expect(await ingest(examId, 1, 2, rows)).toMatchObject({ applied: true, inserted: 0 });
    const c = await campaignOf(examId, 1);
    expect(await count(`select count(*)::int as n from campaign_targets where campaign_id = $1`, [c.id])).toBe(8);
    expect(await publish(examId, 1, 8)).toBe('planning');
    expect(await publish(examId, 1, 8)).toBe('duplicate');
    await planAll(h, c.id);
    await planAll(h, c.id); // planning twice is a no-op
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(8);
    expect(await sendJobCount(examId)).toBe(8);
  });

  it('a page that arrives AFTER publication is planned too (no row is ever stranded)', async () => {
    const examId = uniqExam('late');
    await ingest(examId, 1, 1, Array.from({ length: 5 }, (_, i) => resultRow(examId, i)));
    await publish(examId, 1, 10);
    const c = await campaignOf(examId, 1);
    await planAll(h, c.id);
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(5);
    expect((await campaignOf(examId, 1)).planning_done_at).not.toBeNull();
    const late = await ingest(examId, 1, 2, Array.from({ length: 5 }, (_, i) => resultRow(examId, i + 5)));
    expect(late).toMatchObject({ applied: true, inserted: 5, topUp: true });
    expect((await campaignOf(examId, 1)).planning_done_at).toBeNull(); // planning re-opened by the page itself
    await planAll(h, c.id);
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(10);
    expect(await sendJobCount(examId)).toBe(10);
  });
});

describe('capacity planning of a real campaign', () => {
  it('splits SMS / WhatsApp exactly like the pure planner, whatever the chunking, and chains of plan jobs never double-plan', async () => {
    const examId = uniqExam('split');
    const N = 1000;
    const ids = Array.from({ length: N }, (_, i) => candId(examId, i));
    await seedContacts(h.pool, examId, ids);
    await configureCampaign(h.pool, h.deps.cfg, h.deps.queues, examId, 1, { windowSeconds: 5 }); // 100/s x 5 s x 0.9 = 450 SMS
    for (let p = 0; p < 10; p++) await ingest(examId, 1, p, Array.from({ length: 100 }, (_, i) => resultRow(examId, p * 100 + i)));
    await publish(examId, 1, N);
    const c = await campaignOf(examId, 1);
    const smallChunk = { ...h.deps, cfg: { ...h.deps.cfg, planChunk: 137 } };
    // two concurrent chains (a duplicated plan job) race for the same targets
    const chain = async () => {
      for (let i = 0; i < 200; i++) if ((await planChunk(smallChunk, c.id)).done) return;
    };
    await Promise.all([chain(), chain(), chain()]);
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1`, [c.id])).toBe(N);
    expect(await count(`select count(*)::int as n from campaign_targets where campaign_id = $1 and planned`, [c.id])).toBe(N);
    expect(await sendJobCount(examId)).toBe(N); // exactly one send job per notification

    const plan = planCapacity({ targets: N, windowSeconds: 5, smsRatePerSec: 100, waRatePerSec: 500, smsPricePaise: 18, waPricePaise: 55 });
    expect(plan.smsPlanned).toBe(450);
    const expected = assignChannels(ids, plan);
    const actual = new Map((await h.pool.query<{ candidate_id: string; planned_channel: string }>(`select candidate_id, planned_channel from notifications where campaign_id = $1`, [c.id])).rows.map((r) => [r.candidate_id, r.planned_channel]));
    for (const id of ids) expect(actual.get(id), id).toBe(expected.get(id));
    const stored = (await loadCampaign(h.pool, c.id))!;
    expect(stored.plan).toMatchObject({ targets: N, smsPlanned: 450, waPlanned: 550, feasible: true });
    expect((await campaignOf(examId, 1)).planning_done_at).not.toBeNull();
  });

  it('an infeasible window raises an ops.alert and still plans (best effort)', async () => {
    const examId = uniqExam('infeasible');
    await configureCampaign(h.pool, h.deps.cfg, h.deps.queues, examId, 1, { windowSeconds: 1, smsRatePerSec: 2, waRatePerSec: 2 });
    await ingest(examId, 1, 1, Array.from({ length: 40 }, (_, i) => resultRow(examId, i)));
    await publish(examId, 1, 40);
    const c = await campaignOf(examId, 1);
    await planAll(h, c.id);
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1`, [c.id])).toBe(40);
    const alert = await h.pool.query(`select body->'payload' as p from outbox where body->>'type' = 'ops.alert' and body->>'examId' = $1`, [examId]);
    expect(alert.rows).toHaveLength(1);
    expect(alert.rows[0].p).toMatchObject({ kind: 'NOTIFY_CAPACITY_SHORTFALL', severity: 'warning', service: 'notifications' });
    expect((await loadCampaign(h.pool, c.id))!.plan).toMatchObject({ feasible: false });
  });
});

describe('revisions', () => {
  it('a corrected revision notifies ONLY candidates whose outcome changed, with a revision text; the first revision notified everybody', async () => {
    const examId = uniqExam('rev');
    await seedContacts(h.pool, examId, Array.from({ length: 10 }, (_, i) => candId(examId, i)));
    await ingest(examId, 1, 1, Array.from({ length: 10 }, (_, i) => resultRow(examId, i)));
    await publish(examId, 1, 10);
    const c1 = await campaignOf(examId, 1);
    await planAll(h, c1.id);
    expect((await loadCampaign(h.pool, c1.id))!.kind).toBe('RESULT');
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1`, [c1.id])).toBe(10);

    // revision 2: all 10 rows arrive, 3 changed
    const rows2 = Array.from({ length: 10 }, (_, i) => resultRow(examId, i, i < 3 ? { rank: 50 + i, normalisedX100: 9100, change: changedBy(i + 1) } : {}));
    await ingest(examId, 2, 1, rows2);
    const c2 = await campaignOf(examId, 2);
    expect(await count(`select count(*)::int as n from campaign_targets where campaign_id = $1`, [c2.id])).toBe(3); // unchanged rows are not even stored
    await publish(examId, 2, 10, 'CORRECTION');
    await planAll(h, c2.id);
    expect((await loadCampaign(h.pool, c2.id))!.kind).toBe('RESULT_REVISED');
    const n2 = await h.pool.query(`select candidate_id, kind, dedupe_key, payload->>'text' as text from notifications where campaign_id = $1 order by candidate_id`, [c2.id]);
    expect(n2.rows).toHaveLength(3);
    for (const r of n2.rows) {
      expect(r.kind).toBe('RESULT_REVISED');
      expect(r.dedupe_key).toBe(`result:2:${r.candidate_id}`);
      expect(r.text).toContain('REVISED');
      expect(r.text).toContain('was 80.00');
    }
    // a correction is small and urgent: it overtakes the initial bulk backlog in the queue
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1 and priority = 3`, [c2.id])).toBe(3);
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1 and priority = 1`, [c1.id])).toBe(10);
    // the same candidates now have one notification per revision - and no duplicates within a revision
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1 and candidate_id = $2`, [examId, candId(examId, 0)])).toBe(2);
    const inv = await computeInvariants(h.pool, h.deps.cfg, examId);
    expect(inv.find((x) => x.id === 'NOTIF-1')!.ok).toBe(true);
  });

  it('if the first revision was withdrawn, the re-staged one still notifies EVERYBODY (decided by what was published, not by the number)', async () => {
    const examId = uniqExam('rev-wd');
    await ingest(examId, 1, 1, Array.from({ length: 4 }, (_, i) => resultRow(examId, i)));
    await withTx(h.pool, (tx) => onRevisionWithdrawn(tx, h.deps.cfg, examId, { revision: 1, reason: 'bad key' }, h.clock.iso(examId)));
    await ingest(examId, 2, 1, Array.from({ length: 4 }, (_, i) => resultRow(examId, i))); // rows with change = null
    await publish(examId, 2, 4);
    const c = await campaignOf(examId, 2);
    await planAll(h, c.id);
    expect((await loadCampaign(h.pool, c.id))!.kind).toBe('RESULT');
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1`, [c.id])).toBe(4);
  });
});

describe('admit card notices (scenario 3 shape)', () => {
  const item = (examId: string, i: number, version: number, centre = 'Govt College Tirupati') => ({
    candidateId: candId(examId, i),
    rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
    version,
    token: `t${i}v${version}`,
    objectKey: `cards/${i}`,
    runId: 'run-1',
    centre: { id: 'C-007', name: centre, district: 'Tirupati', address: 'Main Rd' },
    shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
    seatNo: 40 + i,
    accommodations: { groundFloor: false, scribe: false },
    photoVersion: 1,
    urgent: true,
    issuedAt: '2026-12-01T00:00:00.000Z',
  });
  const issue = (examId: string, items: ReturnType<typeof item>[]) => withTx(h.pool, (tx) => onCardIssued(h.deps, tx, examId, h.clock.iso(examId), { items }));

  it('each moved candidate is notified exactly once even when card.issued is delivered twice (and re-emitted)', async () => {
    const examId = uniqExam('card');
    await seedContacts(h.pool, examId, Array.from({ length: 6 }, (_, i) => candId(examId, i)));
    const moved = Array.from({ length: 6 }, (_, i) => item(examId, i, 2, 'New Centre'));
    const first = await issue(examId, moved);
    expect(first).toEqual({ advanced: 6, notified: 6 });
    expect(await issue(examId, moved)).toEqual({ advanced: 0, notified: 0 }); // the same event again
    expect(await issue(examId, moved.map((m) => ({ ...m, token: 'other-token' })))).toEqual({ advanced: 0, notified: 0 }); // re-emitted under a new event id
    const rows = await h.pool.query(`select kind, priority, planned_channel, payload->>'text' as text, dedupe_key from notifications where exam_id = $1`, [examId]);
    expect(rows.rows).toHaveLength(6);
    for (const r of rows.rows) {
      expect(r.kind).toBe('CARD_REISSUED');
      expect(r.priority).toBe(9); // urgent: overtakes the result backlog
      expect(r.planned_channel).toBe('SMS');
      expect(r.text).toContain('New Centre');
      expect(r.text).toContain('Shift 2');
      expect(r.text).toMatch(/seat 4\d/);
      expect(r.text.toLowerCase()).toContain('earlier card is invalid');
      expect(r.dedupe_key).toMatch(/^card:.*:v2$/);
    }
    const jobs = await outboxSendJobs(h.pool);
    expect(jobs.filter((j) => rows.rows.length && j.queue === 'jobs.notify.sms' && j.priority === 9).length).toBeGreaterThanOrEqual(6);
    // and the vendor sees one SMS each
    await runAllJobs(h, examId);
    await runAllJobs(h, examId); // jobs redelivered
    const sent = [...h.sms.accepted.entries()].filter(([ref]) => rows.rows.length && ref.endsWith(':SMS'));
    expect(sent.every(([, n]) => n === 1)).toBe(true);
  });

  it('first-issue (v1) cards are not announced by default; the setting turns it on; a stale version is silent', async () => {
    const examId = uniqExam('card-v1');
    await seedContacts(h.pool, examId, [candId(examId, 0), candId(examId, 1), candId(examId, 2)]);
    expect(await issue(examId, [item(examId, 0, 1)])).toEqual({ advanced: 1, notified: 0 });
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(0);
    await updateExamSettings(h.pool, examId, { notifyCardReady: true }, h.clock.iso(examId));
    expect(await issue(examId, [item(examId, 1, 1)])).toEqual({ advanced: 1, notified: 1 });
    expect((await h.pool.query(`select kind from notifications where exam_id = $1`, [examId])).rows[0].kind).toBe('CARD_READY');

    // v3 arrives before v2: v2 is stale and must not be announced (it would name the OLD centre)
    expect(await issue(examId, [item(examId, 2, 3, 'Newest Centre')])).toEqual({ advanced: 1, notified: 1 });
    expect(await issue(examId, [item(examId, 2, 2, 'Older Centre')])).toEqual({ advanced: 0, notified: 0 });
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1 and candidate_id = $2`, [examId, candId(examId, 2)])).toBe(1);
  });

  it('a notice that is still queued when a newer card supersedes it is suppressed instead of sent', async () => {
    const examId = uniqExam('card-sup');
    await seedContacts(h.pool, examId, [candId(examId, 0)]);
    await issue(examId, [item(examId, 0, 2, 'Old Centre')]);
    await issue(examId, [item(examId, 0, 3, 'Newest Centre')]); // v2 not sent yet
    const jobs = (await outboxSendJobs(h.pool)).filter((j) => j.job.notificationId && true);
    const v2 = (await h.pool.query(`select id from notifications where exam_id = $1 and dedupe_key like '%:v2'`, [examId])).rows[0].id;
    const v3 = (await h.pool.query(`select id from notifications where exam_id = $1 and dedupe_key like '%:v3'`, [examId])).rows[0].id;
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    h.sms.mode = 'accept';
    expect(await runJob(h, { notificationId: v2, channel: 'SMS', attempt: 0 })).toMatchObject({ status: 'SKIPPED', reason: 'superseded' });
    expect((await runJob(h, { notificationId: v3, channel: 'SMS', attempt: 0 })).status).toBe('SENT');
    expect((await h.pool.query(`select state from notifications where id = $1`, [v2])).rows[0].state).toBe('SUPPRESSED');
  });
});

describe('refunds and operator alerts', () => {
  it('a refund is announced once per refund reference', async () => {
    const examId = uniqExam('refund');
    await seedContacts(h.pool, examId, [candId(examId, 0)]);
    const p = { refundRef: `ref-${examId}`, candidateId: candId(examId, 0), refId: null, reason: 'OBJECTION_UPHELD' as const, amountPaise: 10_000, gatewayRef: 'g1', refundedAt: h.clock.iso(examId) };
    expect(await withTx(h.pool, (tx) => onRefund(h.deps, tx, examId, h.clock.iso(examId), p))).toBe(true);
    expect(await withTx(h.pool, (tx) => onRefund(h.deps, tx, examId, h.clock.iso(examId), p))).toBe(false);
    const rows = await h.pool.query(`select kind, payload->>'text' as text from notifications where exam_id = $1`, [examId]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].kind).toBe('REFUND_ISSUED');
    expect(rows.rows[0].text).toContain('Rs 100.00');
  });

  it('alerts are stored once; critical ones SMS the on-call contact once; a storm cannot eat the SMS cap', async () => {
    const examId = uniqExam('alert');
    await updateExamSettings(h.pool, examId, { onCallPhone: '9123456789' }, h.clock.iso(examId));
    const env = (severity: 'info' | 'warning' | 'critical', n = 0): Envelope<any> => ({
      id: randomUUID(),
      type: 'ops.alert',
      version: 1,
      examId,
      occurredAt: h.clock.iso(examId),
      producer: 'scanning',
      traceId: 't',
      payload: { kind: 'DLQ_GROWTH', severity, service: 'scanning', subject: `queue q${n}`, message: 'dead letters are growing', ref: {} },
    });
    const crit = env('critical');
    expect(await withTx(h.pool, (tx) => onAlert(h.deps, tx, crit))).toEqual({ stored: true, sms: 'sent' });
    expect(await withTx(h.pool, (tx) => onAlert(h.deps, tx, crit))).toEqual({ stored: false, sms: 'none' }); // redelivery
    expect(await withTx(h.pool, (tx) => onAlert(h.deps, tx, env('warning')))).toEqual({ stored: true, sms: 'none' });
    const n = await h.pool.query(`select kind, candidate_id, planned_channel, priority, payload from notifications where exam_id = $1`, [examId]);
    expect(n.rows).toHaveLength(1);
    expect(n.rows[0]).toMatchObject({ kind: 'OPS_ALERT', candidate_id: null, planned_channel: 'SMS', priority: 9 });
    expect(n.rows[0].payload.to).toBe('9123456789');
    expect(await count(`select count(*)::int as n from alerts where exam_id = $1`, [examId])).toBe(2);

    // the alert SMS goes through the same reserve/send protocol
    h.sms.mode = 'accept';
    const job = (await outboxSendJobs(h.pool)).find((j) => j.queue === 'jobs.notify.sms' && j.priority === 9 && j.job.notificationId)!;
    expect(job).toBeTruthy();
    await runAllJobs(h, examId);
    expect([...h.sms.calls].some((c) => c.endsWith(':SMS'))).toBe(true);

    // storm: only `alertSmsBudget` SMS per 10 minutes; the rest stay visible
    const budget = h.deps.cfg.alertSmsBudget;
    let suppressed = 0;
    for (let i = 0; i < budget + 5; i++) if ((await withTx(h.pool, (tx) => onAlert(h.deps, tx, env('critical', i + 10)))).sms === 'suppressed') suppressed++;
    expect(suppressed).toBeGreaterThanOrEqual(5);
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1 and kind = 'OPS_ALERT'`, [examId])).toBeLessThanOrEqual(budget);
    expect(await count(`select count(*)::int as n from alerts where exam_id = $1`, [examId])).toBe(2 + budget + 5);
  });
});

describe('reconciler on the exam clock, escalation and completion', () => {
  async function campaignOfN(examId: string, n: number, over: { sms?: number; wa?: number } = {}) {
    await seedContacts(h.pool, examId, Array.from({ length: n }, (_, i) => candId(examId, i)));
    await configureCampaign(h.pool, h.deps.cfg, h.deps.queues, examId, 1, { smsReceiptTimeoutSec: over.sms ?? 120, waReceiptTimeoutSec: over.wa ?? 600 });
    await ingest(examId, 1, 1, Array.from({ length: n }, (_, i) => resultRow(examId, i)));
    await publish(examId, 1, n);
    const c = await campaignOf(examId, 1);
    await planAll(h, c.id);
    return c;
  }

  it('a silently dropped SMS is found by the reconciler, escalated to WhatsApp (never SMS again), then to the inbox; the campaign completes ONCE', async () => {
    const examId = uniqExam('esc');
    const c = await campaignOfN(examId, 4);
    h.sms.mode = 'accept';
    h.wa.mode = 'accept';
    await runAllJobs(h, examId);
    // SMS receipts for 3 of 4 candidates; the 4th message was silently dropped (no receipt ever)
    const mine = (await h.pool.query<{ id: string; candidate_id: string }>(`select id, candidate_id from notifications where campaign_id = $1 order by candidate_id`, [c.id])).rows;
    const refs = mine.map((n) => clientRefOf(n.id, 'SMS')).filter((r) => h.sms.accepted.has(r));
    for (const n of mine.slice(0, 3)) await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(n.id, 'SMS'), status: 'DELIVERED' });
    expect(refs.length).toBe(4);
    expect((await reconcileExam(h.deps, examId)).completed).toEqual([]);
    expect(await count(`select count(*)::int as n from notifications where campaign_id = $1 and state = 'PENDING'`, [c.id])).toBe(1);

    h.clock.advance(119_000, examId);
    expect((await reconcileExam(h.deps, examId)).timedOut).toBe(0); // not yet due
    h.clock.advance(2_000, examId);
    const r = await reconcileExam(h.deps, examId);
    expect(r).toMatchObject({ timedOut: 1, escalatedWhatsapp: 1 });
    expect((await h.pool.query(`select state from deliveries where notification_id = $1 and channel = 'SMS'`, [mine[3]!.id])).rows[0].state).toBe('NO_RECEIPT');
    // the escalation job is a WhatsApp send with raised priority; running it (twice) sends once
    await runAllJobs(h, examId);
    await runAllJobs(h, examId);
    expect(h.wa.accepted.get(clientRefOf(mine[3]!.id, 'WHATSAPP'))).toBe(1);
    expect(h.sms.accepted.get(clientRefOf(mine[3]!.id, 'SMS'))).toBe(1); // never re-sent on SMS
    const waJob = (await outboxSendJobs(h.pool)).find((j) => j.job.notificationId === mine[3]!.id && j.job.channel === 'WHATSAPP')!;
    expect(waJob.priority).toBeGreaterThanOrEqual(5);

    // WhatsApp receipt never comes: 10 minutes later the in-app inbox is the guaranteed last resort
    h.clock.advance(601_000, examId);
    const r2 = await reconcileExam(h.deps, examId);
    expect(r2).toMatchObject({ timedOut: 1, escalatedInapp: 1 });
    expect(r2.completed).toEqual([c.id]);
    const d = await h.pool.query(`select channel, state, fallback from deliveries where notification_id = $1 order by channel`, [mine[3]!.id]);
    expect(d.rows).toEqual([
      { channel: 'INAPP', state: 'DELIVERED', fallback: true },
      { channel: 'SMS', state: 'NO_RECEIPT', fallback: false },
      { channel: 'WHATSAPP', state: 'NO_RECEIPT', fallback: true },
    ]);
    const camp = (await loadCampaign(h.pool, c.id))!;
    expect(camp.state).toBe('COMPLETE');
    // a late SMS receipt for the dropped message still counts as what it is: delivered (no harm, no duplicate sends)
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(mine[3]!.id, 'SMS'), status: 'DELIVERED' })).toBe('APPLIED');
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(mine[3]!.id, 'SMS'), status: 'DELIVERED' })).toBe('DUPLICATE');

    // completion is emitted exactly once, even if five reconcilers race and the campaign is "completed" again
    await Promise.all(Array.from({ length: 5 }, () => completeCampaigns(h.deps, examId, h.clock.iso(examId), c.id)));
    const emitted = await h.pool.query(`select body->'payload' as p from outbox where body->>'type' = 'campaign.completed' and body->>'examId' = $1`, [examId]);
    expect(emitted.rows).toHaveLength(1);
    expect(emitted.rows[0].p).toMatchObject({ campaignId: c.id, kind: 'RESULT', targets: 4, fallbacks: 1 });
    expect(emitted.rows[0].p.byChannel).toEqual({ SMS: 3, INAPP: 1 });
    expect(emitted.rows[0].p.durationMs).toBeGreaterThan(0);
    const inv = await computeInvariants(h.pool, h.deps.cfg, examId);
    expect(inv.filter((x) => !x.ok)).toEqual([]);
  });

  it('an explicit FAILED receipt escalates immediately, without waiting for any time-out', async () => {
    const examId = uniqExam('failed');
    const c = await campaignOfN(examId, 2);
    h.sms.mode = 'accept';
    await runAllJobs(h, examId);
    const n = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1 order by candidate_id limit 1`, [c.id])).rows[0]!;
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(n.id, 'SMS'), status: 'FAILED' })).toBe('APPLIED');
    expect((await h.pool.query(`select state from deliveries where notification_id = $1 and channel = 'SMS'`, [n.id])).rows[0].state).toBe('FAILED');
    const job = (await outboxSendJobs(h.pool)).find((j) => j.job.notificationId === n.id && j.job.channel === 'WHATSAPP');
    expect(job).toBeTruthy();
    // a late DELIVERED after FAILED is contradictory and ignored
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(n.id, 'SMS'), status: 'DELIVERED' })).toBe('IGNORED');
  });

  it('a campaign with pages still missing stays open until the pages arrive or the grace period passes', async () => {
    const examId = uniqExam('gate');
    await seedContacts(h.pool, examId, [candId(examId, 0), candId(examId, 1)]);
    await ingest(examId, 1, 1, [resultRow(examId, 0)]);
    await publish(examId, 1, 2); // the results service says 2 rows exist; only 1 arrived
    const c = await campaignOf(examId, 1);
    await planAll(h, c.id);
    h.sms.mode = 'accept';
    await runAllJobs(h, examId);
    const n0 = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1`, [c.id])).rows[0]!;
    await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(n0.id, 'SMS'), status: 'DELIVERED' });
    expect((await reconcileExam(h.deps, examId)).completed).toEqual([]); // 1 of 2 rows seen: not complete
    await ingest(examId, 1, 2, [resultRow(examId, 1)]); // the missing page arrives late
    await planAll(h, c.id);
    await runAllJobs(h, examId);
    const n1 = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1 and id <> $2`, [c.id, n0.id])).rows[0]!;
    await applyReceipt(h.deps, 'SMS', { messageId: 'm2', clientRef: clientRefOf(n1.id, 'SMS'), status: 'DELIVERED' });
    expect((await reconcileExam(h.deps, examId)).completed).toEqual([c.id]);
  });

  it('a page arriving after completion re-opens the campaign without a second campaign.completed', async () => {
    const examId = uniqExam('reopen');
    await seedContacts(h.pool, examId, [candId(examId, 0), candId(examId, 1)]);
    await ingest(examId, 1, 1, [resultRow(examId, 0)]);
    await publish(examId, 1, 1);
    const c = await campaignOf(examId, 1);
    await planAll(h, c.id);
    h.sms.mode = 'accept';
    await runAllJobs(h, examId);
    const n0 = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1`, [c.id])).rows[0]!;
    await applyReceipt(h.deps, 'SMS', { messageId: 'm', clientRef: clientRefOf(n0.id, 'SMS'), status: 'DELIVERED' });
    expect((await reconcileExam(h.deps, examId)).completed).toEqual([c.id]);
    await ingest(examId, 1, 2, [resultRow(examId, 1)]); // late page
    expect((await loadCampaign(h.pool, c.id))!.state).toBe('ACTIVE');
    await planAll(h, c.id);
    await runAllJobs(h, examId);
    const n1 = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1 and id <> $2`, [c.id, n0.id])).rows[0]!;
    await applyReceipt(h.deps, 'SMS', { messageId: 'm2', clientRef: clientRefOf(n1.id, 'SMS'), status: 'DELIVERED' });
    await reconcileExam(h.deps, examId);
    expect((await loadCampaign(h.pool, c.id))!.state).toBe('COMPLETE');
    expect(await count(`select count(*)::int as n from outbox where body->>'type' = 'campaign.completed' and body->>'examId' = $1`, [examId])).toBe(1);
    expect((await computeInvariants(h.pool, h.deps.cfg, examId)).find((x) => x.id === 'NOTIF-6')!.ok).toBe(true);
  });

  it('a receipt that overtakes the SENT bookkeeping is matched by clientRef and not overwritten afterwards', async () => {
    const examId = uniqExam('overtake');
    const c = await campaignOfN(examId, 1);
    const n = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1`, [c.id])).rows[0]!;
    // the vendor already answered 202 (and delivered), the receipt arrives before our "SENT" update commits
    h.sms.mode = 'accept';
    h.armCrash('before_record'); // we die right after the vendor answered: the row stays RESERVED
    await runJob(h, { notificationId: n.id, channel: 'SMS', attempt: 0 }).catch(() => undefined);
    h.armCrash(null);
    expect((await h.pool.query(`select state from deliveries where notification_id = $1`, [n.id])).rows[0].state).toBe('RESERVED');
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'vendor-id-1', clientRef: clientRefOf(n.id, 'SMS'), status: 'DELIVERED' })).toBe('APPLIED');
    const row = (await h.pool.query(`select state, vendor_msg_id from deliveries where notification_id = $1`, [n.id])).rows[0];
    expect(row).toMatchObject({ state: 'DELIVERED', vendor_msg_id: 'vendor-id-1' });
    expect((await runJob(h, { notificationId: n.id, channel: 'SMS', attempt: 0 })).status).toBe('SKIPPED'); // redelivered job: not a second send
    expect(h.sms.accepted.get(clientRefOf(n.id, 'SMS'))).toBe(1);
  });
});

describe('repair paths for lost jobs (defence in depth)', () => {
  it('the sweeper re-creates a lost escalation step - but only after the channel has been closed for a while, and re-running it sends once', async () => {
    const examId = uniqExam('sweep');
    const { createNotification } = await import('./notifications-harness');
    await seedContacts(h.pool, examId, [candId(examId, 0)]);
    const nid = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    h.sms.mode = 'accept';
    await runJob(h, { notificationId: nid, channel: 'SMS', attempt: 0 }); // SENT, no receipt will ever come
    h.clock.advance(200_000, examId);
    expect((await reconcileExam(h.deps, examId)).escalatedWhatsapp).toBe(1); // NO_RECEIPT -> WhatsApp job enqueued...
    const waJobs = () => outboxSendJobs(h.pool).then((j) => j.filter((x) => x.job.notificationId === nid && x.job.channel === 'WHATSAPP'));
    expect(await waJobs()).toHaveLength(1);
    // ...which gets LOST (dead-lettered / purged): the notification is stuck on a closed channel
    await h.pool.query(`delete from outbox where routing_key = 'jobs.notify.whatsapp' and body->'payload'->>'notificationId' = $1`, [nid]);
    expect(await waJobs()).toHaveLength(0);
    // just closed: the sweeper must not second-guess a job that may still be queued
    expect((await reconcileExam(h.deps, examId, { sweep: true, stallSec: 600 })).swept).toBe(0);
    h.clock.advance(601_000, examId);
    expect((await reconcileExam(h.deps, examId, { sweep: true, stallSec: 600 })).swept).toBe(1);
    expect(await waJobs()).toHaveLength(1);
    // the re-created job and (hypothetically) a surviving original both run: one WhatsApp message
    h.wa.mode = 'accept';
    const job = (await waJobs())[0]!.job;
    await runJob(h, job);
    await runJob(h, job);
    expect(h.wa.accepted.get(clientRefOf(nid, 'WHATSAPP'))).toBe(1);
    // and once the WhatsApp row exists the sweeper leaves the notification alone
    expect((await reconcileExam(h.deps, examId, { sweep: true, stallSec: 1 })).swept).toBe(0);
  });

  it('requeueUnsent re-creates the job of a planned notification that was never attempted; original + repair jobs together still send once', async () => {
    const examId = uniqExam('requeue');
    const { requeueUnsent } = await import('../../services/notifications/reconciler');
    await seedContacts(h.pool, examId, Array.from({ length: 4 }, (_, i) => candId(examId, i)));
    await ingest(examId, 1, 1, Array.from({ length: 4 }, (_, i) => resultRow(examId, i)));
    await publish(examId, 1, 4);
    const c = await campaignOf(examId, 1);
    await planAll(h, c.id);
    // the broker lost the jobs of two notifications (nobody ever attempted them)
    const lost = (await h.pool.query<{ id: string }>(`select id from notifications where campaign_id = $1 order by id limit 2`, [c.id])).rows.map((r) => r.id);
    await h.pool.query(`delete from outbox where routing_key = 'jobs.notify.sms' and body->'payload'->>'notificationId' = any($1::text[])`, [lost]);
    h.sms.mode = 'accept';
    await runAllJobs(h, examId); // the surviving jobs run
    expect(await count(`select count(*)::int as n from deliveries where notification_id = any($1::uuid[])`, [lost])).toBe(0);
    expect(await requeueUnsent(h.deps, c.id)).toBe(2); // exactly the two unattempted ones
    await runAllJobs(h, examId);
    await runAllJobs(h, examId); // redelivered: harmless
    for (const id of lost) expect(h.sms.accepted.get(clientRefOf(id, 'SMS'))).toBe(1);
    expect(await requeueUnsent(h.deps, c.id)).toBe(0);
  });
});

describe('send protocol edge cases', () => {
  it('429 / 503: nothing accepted -> the row is REJECTED and the job requeued with a delay; the retry then sends exactly once', async () => {
    const examId = uniqExam('rej');
    await seedContacts(h.pool, examId, [candId(examId, 0)]);
    const { createNotification } = await import('./notifications-harness');
    const nid = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    h.requeued.length = 0;
    h.sms.mode = 'reject429';
    const r1 = await runJob(h, { notificationId: nid, channel: 'SMS', attempt: 0 });
    expect(r1).toMatchObject({ status: 'REQUEUED', reason: 'vendor_rejected' });
    expect(h.requeued).toHaveLength(1);
    expect(h.requeued[0]!.job.attempt).toBe(1);
    expect(h.requeued[0]!.delayMs).toBeGreaterThanOrEqual(1000);
    expect((await h.pool.query(`select state, rejections, vendor_msg_id from deliveries where notification_id = $1`, [nid])).rows[0]).toMatchObject({ state: 'REJECTED', rejections: 1, vendor_msg_id: null });
    h.sms.mode = 'reject503';
    expect((await runJob(h, h.requeued[0]!.job)).status).toBe('REQUEUED');
    expect((await h.pool.query(`select rejections, attempts from deliveries where notification_id = $1`, [nid])).rows[0]).toMatchObject({ rejections: 2, attempts: 2 });
    h.sms.mode = 'accept';
    expect((await runJob(h, h.requeued[1]!.job)).status).toBe('SENT');
    expect((await runJob(h, h.requeued[1]!.job)).status).toBe('SKIPPED');
    expect(h.sms.accepted.get(clientRefOf(nid, 'SMS'))).toBe(1);
  });

  it('no token: the vendor is not called and the job is requeued with a delay', async () => {
    const examId = uniqExam('tok');
    await seedContacts(h.pool, examId, [candId(examId, 0)]);
    const { createNotification } = await import('./notifications-harness');
    const nid = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    h.requeued.length = 0;
    const before = h.sms.calls.length;
    h.limiter.grant = () => false;
    expect(await runJob(h, { notificationId: nid, channel: 'SMS', attempt: 0 })).toMatchObject({ status: 'REQUEUED', reason: 'no_token' });
    h.limiter.grant = () => true;
    expect(h.sms.calls.length).toBe(before);
    expect(await count(`select count(*)::int as n from deliveries where notification_id = $1`, [nid])).toBe(0); // nothing reserved while waiting
    expect(h.requeued).toHaveLength(1);
  });

  it('a candidate with no contact number skips straight down the ladder to the inbox', async () => {
    const examId = uniqExam('nocontact');
    const { createNotification } = await import('./notifications-harness');
    const nid = await createNotification(h, { examId, candidateId: candId(examId, 0) }); // no contacts row
    expect((await runJob(h, { notificationId: nid, channel: 'SMS', attempt: 0 })).status).toBe('ESCALATED');
    const wa = (await outboxSendJobs(h.pool)).find((j) => j.job.notificationId === nid && j.job.channel === 'WHATSAPP')!;
    expect((await runJob(h, wa.job)).status).toBe('ESCALATED');
    const n = (await h.pool.query(`select state, reached_channel from notifications where id = $1`, [nid])).rows[0];
    expect(n).toEqual({ state: 'REACHED', reached_channel: 'INAPP' });
    // no vendor was called, so no "send" is on record for the rate invariant (NOTIF-4 counts sent_at)
    expect((await h.pool.query(`select channel, sent_at from deliveries where notification_id = $1 and channel <> 'INAPP' order by channel`, [nid])).rows).toEqual([
      { channel: 'SMS', sent_at: null },
      { channel: 'WHATSAPP', sent_at: null },
    ]);
    expect(h.sms.calls.filter((c) => c.startsWith(nid))).toHaveLength(0);
    expect(h.wa.calls.filter((c) => c.startsWith(nid))).toHaveLength(0);
  });

  it('a definitive 4xx is a FAILED delivery and escalates; an ambiguous outcome is NEVER retried on the channel', async () => {
    const examId = uniqExam('4xx');
    await seedContacts(h.pool, examId, [candId(examId, 0), candId(examId, 1)]);
    const { createNotification } = await import('./notifications-harness');
    const a = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    const b = await createNotification(h, { examId, candidateId: candId(examId, 1) });
    h.sms.mode = 'fail400';
    expect((await runJob(h, { notificationId: a, channel: 'SMS', attempt: 0 })).status).toBe('ESCALATED');
    h.sms.mode = 'accept_then_timeout';
    expect((await runJob(h, { notificationId: b, channel: 'SMS', attempt: 0 })).status).toBe('UNKNOWN');
    h.sms.mode = 'accept';
    expect((await runJob(h, { notificationId: b, channel: 'SMS', attempt: 0 })).status).toBe('SKIPPED'); // redelivery after the timeout
    expect(h.sms.accepted.get(clientRefOf(b, 'SMS'))).toBe(1);
    // the receipt for the message whose response was lost settles it by clientRef: no escalation, no money spent twice
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'late', clientRef: clientRefOf(b, 'SMS'), status: 'DELIVERED' })).toBe('APPLIED');
    expect((await h.pool.query(`select state from notifications where id = $1`, [b])).rows[0].state).toBe('REACHED');
    expect(h.wa.calls.filter((c) => c.startsWith(b))).toHaveLength(0);
  });
});

describe('vendor message ids are traceability, not identity (the clientRef is)', () => {
  it('a vendor that answers two different messages with the same id does not break the sender: both sends are recorded, the second id is suffixed, the collapsed one is later escalated', async () => {
    const examId = uniqExam('idreuse');
    const { createNotification } = await import('./notifications-harness');
    await seedContacts(h.pool, examId, [candId(examId, 0), candId(examId, 1)]);
    const a = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    const b = await createNotification(h, { examId, candidateId: candId(examId, 1) });
    h.sms.mode = 'accept';
    h.sms.fixedMsgId = 'collapsed-id';
    try {
      expect((await runJob(h, { notificationId: a, channel: 'SMS', attempt: 0 })).status).toBe('SENT');
      expect((await runJob(h, { notificationId: b, channel: 'SMS', attempt: 0 })).status).toBe('SENT'); // no unique violation, no stuck RESERVED row
    } finally {
      h.sms.fixedMsgId = null;
    }
    const rows = (await h.pool.query(`select notification_id, state, vendor_msg_id, detail from deliveries where exam_id = $1 order by sent_at`, [examId])).rows;
    expect(rows.map((r) => r.state)).toEqual(['SENT', 'SENT']);
    expect(rows[0].vendor_msg_id).toBe('collapsed-id');
    expect(rows[1].vendor_msg_id).toBe(`collapsed-id#${rows[1].notification_id}`);
    expect(rows[1].detail).toBe('vendor reused message id collapsed-id');
    // the vendor sends ONE receipt (for the id it knows); it is matched by clientRef to the first
    expect(await applyReceipt(h.deps, 'SMS', { messageId: 'collapsed-id', clientRef: clientRefOf(rows[0].notification_id, 'SMS'), status: 'DELIVERED' })).toBe('APPLIED');
    // the collapsed message never gets its own receipt: the reconciler finds it like any silent loss
    h.clock.advance(200_000, examId);
    expect((await reconcileExam(h.deps, examId)).escalatedWhatsapp).toBe(1);
    const inv = (await computeInvariants(h.pool, h.deps.cfg, examId)).find((x) => x.id === 'NOTIF-3')!;
    expect(inv.ok).toBe(true);
    expect((inv.detail as { vendorIdReuseByVendor: number }).vendorIdReuseByVendor).toBe(1);
  });

  it('a receipt carrying an id that belongs to ANOTHER delivery is still applied (also when ten of them race)', async () => {
    const examId = uniqExam('rcptclash');
    const { createNotification } = await import('./notifications-harness');
    const n = 10;
    await seedContacts(h.pool, examId, Array.from({ length: n + 1 }, (_, i) => candId(examId, i)));
    const owner = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    h.sms.mode = 'accept';
    await runJob(h, { notificationId: owner, channel: 'SMS', attempt: 0 }); // holds vendor id SMS-<owner>:SMS-1
    const ownerId = (await h.pool.query(`select vendor_msg_id from deliveries where notification_id = $1`, [owner])).rows[0].vendor_msg_id as string;
    const others: string[] = [];
    for (let i = 1; i <= n; i++) {
      const id = await createNotification(h, { examId, candidateId: candId(examId, i) });
      h.armCrash('before_record'); // the process dies after the vendor answered: the row stays RESERVED, no vendor id recorded
      await runJob(h, { notificationId: id, channel: 'SMS', attempt: 0 }).catch(() => undefined);
      h.armCrash(null);
      others.push(id);
    }
    const results = await Promise.all(others.map((id) => applyReceipt(h.deps, 'SMS', { messageId: ownerId, clientRef: clientRefOf(id, 'SMS'), status: 'DELIVERED' })));
    expect(results.every((r) => r === 'APPLIED')).toBe(true);
    expect(await count(`select count(*)::int as n from deliveries where exam_id = $1 and state = 'DELIVERED'`, [examId])).toBe(n);
    expect(await count(`select count(*)::int as n from deliveries where exam_id = $1 and vendor_msg_id = $2`, [examId, ownerId])).toBe(1); // still only the owner holds it
    expect((await computeInvariants(h.pool, h.deps.cfg, examId)).filter((x) => !x.ok)).toEqual([]);
  });
});

describe('the database refuses to represent a violation', () => {
  const fails = async (sql: string, args: unknown[], pattern: RegExp) => {
    await expect(h.pool.query(sql, args)).rejects.toThrow(pattern);
  };
  it('unique dedupe key, one delivery row per (notification, channel), state/evidence CHECKs, campaign publication guard', async () => {
    const examId = uniqExam('db');
    const { createNotification } = await import('./notifications-harness');
    const nid = await createNotification(h, { examId, candidateId: candId(examId, 0), key: `key-${examId}` });
    await fails(`insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, planned_channel, payload) values ($1, $2, 'x', 'REFUND_ISSUED', $3, 'SMS', '{}')`, [randomUUID(), examId, `key-${examId}`], /notifications_dedupe_key_uq/);
    await h.pool.query(`insert into deliveries (notification_id, channel, exam_id, state, attempts, reserved_at) values ($1, 'SMS', $2, 'RESERVED', 1, now())`, [nid, examId]);
    await fails(`insert into deliveries (notification_id, channel, exam_id, state) values ($1, 'SMS', $2, 'RESERVED')`, [nid, examId], /deliveries_notification_channel_pk/);
    await fails(`update deliveries set state = 'SENT' where notification_id = $1`, [nid], /deliveries_sent_ck/); // SENT needs a vendor id + time
    await fails(`update deliveries set state = 'DELIVERED' where notification_id = $1`, [nid], /deliveries_delivered_ck/); // DELIVERED needs a receipt time
    await fails(`insert into deliveries (notification_id, channel, exam_id, state) values ($1, 'INAPP', $2, 'SENT')`, [nid, examId], /deliveries_inapp_ck/);
    await fails(`insert into deliveries (notification_id, channel, exam_id, state) values ($1, 'FAX', $2, 'RESERVED')`, [nid, examId], /deliveries_channel_ck/);
    await fails(`update notifications set state = 'REACHED' where id = $1`, [nid], /notifications_reached_ck/);
    // two deliveries may not share a vendor message id on a channel
    const n2 = await createNotification(h, { examId, candidateId: candId(examId, 1) });
    await h.pool.query(`update deliveries set vendor_msg_id = 'same-id', state = 'SENT', sent_at = now() where notification_id = $1`, [nid]);
    await h.pool.query(`insert into deliveries (notification_id, channel, exam_id, state, vendor_msg_id, sent_at) values ($1, 'SMS', $2, 'SENT', 'other-id', now())`, [n2, examId]);
    await fails(`update deliveries set vendor_msg_id = 'same-id' where notification_id = $1`, [n2], /deliveries_vendor_msg_uq/);
    // a campaign cannot be ACTIVE without a publication time; a candidate cannot be planned twice in one campaign
    const c = await campaignOf(examId, 77);
    await fails(`update campaigns set state = 'ACTIVE' where id = $1`, [c.id], /campaigns_published_ck/);
    await h.pool.query(`insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, campaign_id, planned_channel, payload) values ($1, $2, 'cx', 'RESULT', $3, $4, 'SMS', '{}')`, [randomUUID(), examId, `r1-${examId}`, c.id]);
    await fails(`insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, campaign_id, planned_channel, payload) values ($1, $2, 'cx', 'RESULT', $3, $4, 'SMS', '{}')`, [randomUUID(), examId, `r2-${examId}`, c.id], /notifications_campaign_candidate_uq/);
  });
});

describe('invariants are real checks: they flag violations when the data is corrupted', () => {
  it('NOTIF-2/4/5/7 turn red on corrupted data (and NOTIF-1/3 are backed by the constraints above)', async () => {
    const examId = uniqExam('red');
    const { createNotification } = await import('./notifications-harness');
    const baseline = await computeInvariants(h.pool, h.deps.cfg, examId);
    expect(baseline.every((x) => x.ok)).toBe(true);
    expect(baseline.map((x) => x.id)).toEqual(['NOTIF-1', 'NOTIF-2', 'NOTIF-3', 'NOTIF-4', 'NOTIF-5', 'NOTIF-6', 'NOTIF-7']);

    // NOTIF-4: 400 SMS "sent" inside one second
    const nids: string[] = [];
    for (let i = 0; i < 3; i++) nids.push(await createNotification(h, { examId, candidateId: candId(examId, i) }));
    await h.pool.query(
      `insert into deliveries (notification_id, channel, exam_id, state, vendor_msg_id, sent_at, attempts)
       select $1, 'SMS', $2, 'SENT', 'burst-' || g, '2026-12-05T04:30:00Z'::timestamptz + (g || ' milliseconds')::interval, 1 from generate_series(1, 1) g`,
      [nids[0], examId],
    );
    for (let i = 0; i < 400; i++) {
      const n = await createNotification(h, { examId, candidateId: candId(examId, 10 + i), key: `burst:${examId}:${i}` });
      await h.pool.query(`insert into deliveries (notification_id, channel, exam_id, state, vendor_msg_id, sent_at, attempts) values ($1, 'SMS', $2, 'SENT', $3, '2026-12-05T04:31:00Z'::timestamptz + ($4 || ' milliseconds')::interval, 1)`, [n, examId, `b-${examId}-${i}`, i]);
    }
    const r4 = (await computeInvariants(h.pool, h.deps.cfg, examId)).find((x) => x.id === 'NOTIF-4')!;
    expect(r4.ok).toBe(false);
    expect((r4.detail as { peakPerSecond: number }).peakPerSecond).toBeGreaterThan(100);

    // NOTIF-7: notification marked REACHED without any delivery evidence
    await h.pool.query(`update notifications set state = 'REACHED', reached_at = now(), reached_channel = 'SMS' where id = $1`, [nids[1]]);
    expect((await computeInvariants(h.pool, h.deps.cfg, examId)).find((x) => x.id === 'NOTIF-7')!.ok).toBe(false);

    // NOTIF-5 + NOTIF-2: a campaign marked COMPLETE although a target has no delivered notification, and a notification older than the publication
    const c = await campaignOf(examId, 5);
    await h.pool.query(`update campaigns set state = 'ACTIVE', published_at = '2026-12-06T00:00:00Z' where id = $1`, [c.id]);
    await h.pool.query(`insert into campaign_targets (campaign_id, candidate_id, exam_id, roll_no, sort_key, rank, score_x100, selected, planned) values ($1, 'ghost', $2, 'R', md5('ghost'), 1, 1, false, true)`, [c.id, examId]);
    await h.pool.query(`insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, campaign_id, planned_channel, payload, created_at) values ($1, $2, 'ghost', 'RESULT', $3, $4, 'SMS', '{}', '2026-12-05T00:00:00Z')`, [randomUUID(), examId, `early-${examId}`, c.id]);
    await h.pool.query(`update campaigns set state = 'COMPLETE', completed_at = now(), completion_emitted_at = now() where id = $1`, [c.id]);
    const after = await computeInvariants(h.pool, h.deps.cfg, examId);
    expect(after.find((x) => x.id === 'NOTIF-2')!.ok).toBe(false);
    expect(after.find((x) => x.id === 'NOTIF-5')!.ok).toBe(false);
  });
});

describe('HTTP API (real routes, real auth)', () => {
  let server: Server;
  let base: string;
  const kcfg = loadConfig('notifications', 0);
  const token = (sub: string, role: any) => signToken({ sub, role }, kcfg.jwtSecret);
  const api = async (method: string, path: string, o: { token?: string; service?: boolean; body?: unknown; raw?: string; sig?: string } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.service) headers['x-service-token'] = kcfg.serviceToken;
    if (o.sig) headers['x-vendor-signature'] = o.sig;
    const res = await fetch(base + path, { method, headers, body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  beforeAll(async () => {
    const ctx = { pool: h.pool, cfg: kcfg, clock: h.clock } as unknown as ServiceContext;
    const app = createHttpApp({ cfg: kcfg, routes: buildRoutes(ctx, h.deps), pool: h.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it('candidates see only their own notifications (and nothing of other people); staff routes need staff roles', async () => {
    const examId = uniqExam('http');
    await seedContacts(h.pool, examId, [candId(examId, 0), candId(examId, 1)]);
    const p = (i: number) => ({ refundRef: `r-${examId}-${i}`, candidateId: candId(examId, i), refId: null, reason: 'DUPLICATE_CHARGE' as const, amountPaise: 50_000, gatewayRef: 'g', refundedAt: h.clock.iso(examId) });
    await withTx(h.pool, (tx) => onRefund(h.deps, tx, examId, h.clock.iso(examId), p(0)));
    await withTx(h.pool, (tx) => onRefund(h.deps, tx, examId, h.clock.iso(examId), p(1)));
    const mine = await api('GET', `/api/v1/exams/${examId}/notifications/me`, { token: token(candId(examId, 0), 'candidate') });
    expect(mine.status).toBe(200);
    expect(mine.body.notifications).toHaveLength(1);
    expect(mine.body.notifications[0]).toMatchObject({ kind: 'REFUND_ISSUED', state: 'PENDING', channels: [] });
    expect(mine.body.notifications[0].text).toContain('Rs 500.00');
    expect(mine.body.candidateId).toBe(candId(examId, 0));
    expect((await api('GET', `/api/v1/exams/${examId}/notifications/me`)).status).toBe(401);
    expect((await api('GET', `/api/v1/exams/${examId}/notifications/campaigns`, { token: token(candId(examId, 0), 'candidate') })).status).toBe(403);
    expect((await api('GET', `/api/v1/exams/${examId}/notifications/summary`, { token: token('s1', 'finance') })).status).toBe(403);
    const sum = await api('GET', `/api/v1/exams/${examId}/notifications/summary`, { service: true });
    expect(sum.status).toBe(200);
    expect(sum.body.notifications.byKind.REFUND_ISSUED.PENDING).toBe(2);
    expect((await api('GET', `/internal/exams/${examId}/invariants`, { token: token('admin', 'admin') })).status).toBe(403); // internal: service token only
    const inv = await api('GET', `/internal/exams/${examId}/invariants`, { service: true });
    expect(inv.body.service).toBe('notifications');
    expect(inv.body.checks.every((c: any) => c.ok)).toBe(true);
  });

  it('webhooks: bad signature -> 401; valid -> applied; duplicate / unknown reference -> acknowledged and ignored', async () => {
    const examId = uniqExam('hook');
    await seedContacts(h.pool, examId, [candId(examId, 0)]);
    const { createNotification } = await import('./notifications-harness');
    const nid = await createNotification(h, { examId, candidateId: candId(examId, 0) });
    h.sms.mode = 'accept';
    await runJob(h, { notificationId: nid, channel: 'SMS', attempt: 0 });
    const raw = JSON.stringify({ messageId: 'vm-1', clientRef: clientRefOf(nid, 'SMS'), status: 'DELIVERED', at: new Date().toISOString() });
    const sig = `sha256=${hmacHex(kcfg.webhookSecret, raw)}`;
    expect((await api('POST', '/api/v1/webhooks/sms', { raw })).status).toBe(401);
    expect((await api('POST', '/api/v1/webhooks/sms', { raw, sig: 'sha256=' + '0'.repeat(64) })).status).toBe(401);
    expect((await api('POST', '/api/v1/webhooks/sms', { raw: raw + ' ', sig })).status).toBe(401); // body tampered after signing
    const ok = await api('POST', '/api/v1/webhooks/sms', { raw, sig });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, result: 'APPLIED' } });
    expect((await api('POST', '/api/v1/webhooks/sms', { raw, sig })).body.result).toBe('DUPLICATE');
    // the same receipt on the WhatsApp webhook is for a different channel: ignored
    expect((await api('POST', '/api/v1/webhooks/whatsapp', { raw, sig })).body.result).toBe('IGNORED');
    const ghost = JSON.stringify({ messageId: 'x', clientRef: `${randomUUID()}:SMS`, status: 'DELIVERED' });
    expect((await api('POST', '/api/v1/webhooks/sms', { raw: ghost, sig: `sha256=${hmacHex(kcfg.webhookSecret, ghost)}` })).body.result).toBe('UNKNOWN');
    const bad = JSON.stringify({ nope: true });
    expect((await api('POST', '/api/v1/webhooks/sms', { raw: bad, sig: `sha256=${hmacHex(kcfg.webhookSecret, bad)}` })).status).toBe(400);
    const mine = await api('GET', `/api/v1/exams/${examId}/notifications/me`, { token: token(candId(examId, 0), 'candidate') });
    expect(mine.body.notifications[0]).toMatchObject({ state: 'REACHED', reachedChannel: 'SMS' });
  });

  it('POST /campaigns is idempotent per revision, never sends, and GET shows the capacity plan with planned vs actual', async () => {
    const examId = uniqExam('camp');
    const staff = token('ro-1', 'results_officer');
    const b1 = await api('POST', `/api/v1/exams/${examId}/notifications/campaigns`, { token: staff, body: { kind: 'RESULT', revision: 1, windowSeconds: 600, smsReceiptTimeoutSec: 5, waReceiptTimeoutSec: 9 } });
    expect(b1.status).toBe(201);
    expect(b1.body.created).toBe(true);
    expect(b1.body.campaign).toMatchObject({ revision: 1, state: 'COLLECTING', phase: 'COLLECTING', params: { windowSeconds: 600, smsReceiptTimeoutSec: 5, waReceiptTimeoutSec: 9 } });
    const b2 = await api('POST', `/api/v1/exams/${examId}/notifications/campaigns`, { token: staff, body: { revision: 1, smsReceiptTimeoutSec: 7 } });
    expect(b2.status).toBe(200);
    expect(b2.body.created).toBe(false);
    expect(b2.body.campaign.id).toBe(b1.body.campaign.id);
    expect(b2.body.campaign.params).toMatchObject({ windowSeconds: 600, smsReceiptTimeoutSec: 7, waReceiptTimeoutSec: 9 });
    // nothing was sent by creating the campaign
    expect(await count(`select count(*)::int as n from notifications where exam_id = $1`, [examId])).toBe(0);
    expect((await api('POST', `/api/v1/exams/${examId}/notifications/campaigns`, { token: staff, body: { revision: 0 } })).status).toBe(400);
    expect((await api('POST', `/api/v1/exams/${examId}/notifications/campaigns`, { token: token('h1', 'helpdesk'), body: { revision: 1 } })).status).toBe(403);

    await seedContacts(h.pool, examId, Array.from({ length: 5 }, (_, i) => candId(examId, i)));
    await ingest(examId, 1, 1, Array.from({ length: 5 }, (_, i) => resultRow(examId, i)));
    await publish(examId, 1, 5);
    const id = b1.body.campaign.id;
    await planAll(h, id);
    h.sms.mode = 'accept';
    await runAllJobs(h, examId);
    const det = await api('GET', `/api/v1/exams/${examId}/notifications/campaigns/${id}`, { token: token('h1', 'helpdesk') });
    expect(det.status).toBe(200);
    const d = det.body;
    expect(d.plan).toMatchObject({ targets: 5, smsPlanned: 5, waPlanned: 0, feasible: true, smsShare: 54_000 });
    expect(d.plannedByChannel).toEqual({ SMS: 5, WHATSAPP: 0 });
    expect(d.actual.SMS.byState).toEqual({ SENT: 5 });
    expect(d.actual.SMS.accepted).toBe(5);
    expect(d.pending).toBe(5);
    expect(d.reached).toBe(0);
    expect(d.cost).toMatchObject({ pricePaise: { SMS: 18, WHATSAPP: 55 }, estimatedPaise: 5 * 18, actualPaise: 5 * 18 });
    expect(d.durations.withinWindow).toBeNull();
    expect((await api('GET', `/api/v1/exams/other-exam/notifications/campaigns/${id}`, { token: token('h1', 'helpdesk') })).status).toBe(404); // not leaked across exams
    const list = await api('GET', `/api/v1/exams/${examId}/notifications/campaigns`, { token: token('h1', 'helpdesk') });
    expect(list.body.campaigns).toHaveLength(1);
    const un = await api('GET', `/api/v1/exams/${examId}/notifications/campaigns/${id}/unreached?limit=2`, { token: token('h1', 'helpdesk') });
    expect(un.body.unreached).toHaveLength(2);
    expect(un.body.unreached[0].channels[0]).toMatchObject({ channel: 'SMS', state: 'SENT' });
    expect(un.body.nextCursor).toBeTruthy();

    // reconcile on demand: nothing is due yet; then move the clock and escalate
    const rec1 = await api('POST', `/api/v1/exams/${examId}/notifications/campaigns/${id}/reconcile`, { token: staff, body: {} });
    expect(rec1.body.report.timedOut).toBe(0);
    h.clock.advance(8_000, examId); // campaign timeout is 7 s
    const rec2 = await api('POST', `/api/v1/exams/${examId}/notifications/campaigns/${id}/reconcile`, { token: staff, body: {} });
    expect(rec2.body.report).toMatchObject({ timedOut: 5, escalatedWhatsapp: 5 });
  });

  it('alerts: list, ack once, 404 for unknown ids', async () => {
    const examId = uniqExam('alerts');
    const env: Envelope<any> = { id: randomUUID(), type: 'ops.alert', version: 1, examId, occurredAt: h.clock.iso(examId), producer: 'payments', traceId: 't', payload: { kind: 'DISPUTE', severity: 'warning', service: 'payments', subject: 'intent 1', message: 'disputed', ref: {} } };
    await withTx(h.pool, (tx) => onAlert(h.deps, tx, env));
    const list = await api('GET', `/api/v1/exams/${examId}/notifications/alerts?state=open`, { token: token('f1', 'finance') });
    expect(list.body.alerts).toHaveLength(1);
    const ack = await api('POST', `/api/v1/exams/${examId}/notifications/alerts/${env.id}/ack`, { token: token('fin-1', 'finance') });
    expect(ack.body).toMatchObject({ acked: true, ackedBy: 'fin-1', alreadyAcked: false });
    expect((await api('POST', `/api/v1/exams/${examId}/notifications/alerts/${env.id}/ack`, { token: token('fin-2', 'finance') })).body).toMatchObject({ ackedBy: 'fin-1', alreadyAcked: true });
    expect((await api('GET', `/api/v1/exams/${examId}/notifications/alerts?state=open`, { token: token('f1', 'finance') })).body.alerts).toHaveLength(0);
    expect((await api('POST', `/api/v1/exams/${examId}/notifications/alerts/nope/ack`, { token: token('fin-1', 'finance') })).status).toBe(404);
    expect((await api('PUT', `/api/v1/exams/${examId}/notifications/settings`, { token: token('ro', 'results_officer'), body: { notifyCardReady: true, smsReceiptTimeoutSec: 30, onCallPhone: '9999999999' } })).body).toMatchObject({ notifyCardReady: true, smsReceiptTimeoutSec: 30, onCallPhone: '9999999999' });
  });
});

describe('contacts and exam metadata', () => {
  it('application.completed upserts contacts; an older record never overwrites a newer one; exam.created may arrive any time', async () => {
    const examId = uniqExam('contacts');
    const rec = (phone: string, at: string) => candidateRecord(examId, 0, { phone, submittedAt: at });
    await withTx(h.pool, (tx) => onApplicationCompleted(tx, examId, { items: [rec('9000000001', '2026-11-02T00:00:00.000Z')] }));
    await withTx(h.pool, (tx) => onApplicationCompleted(tx, examId, { items: [rec('9000000002', '2026-11-03T00:00:00.000Z')] }));
    await withTx(h.pool, (tx) => onApplicationCompleted(tx, examId, { items: [rec('9000000003', '2026-11-01T00:00:00.000Z')] })); // late, older
    expect((await h.pool.query(`select phone from contacts where exam_id = $1`, [examId])).rows[0].phone).toBe('9000000002');
    // two versions of the same candidate inside ONE batch do not break the bulk upsert
    await withTx(h.pool, (tx) => onApplicationCompleted(tx, examId, { items: [rec('9000000004', '2026-11-04T00:00:00.000Z'), rec('9000000005', '2026-11-05T00:00:00.000Z')] }));
    expect((await h.pool.query(`select phone from contacts where exam_id = $1`, [examId])).rows[0].phone).toBe('9000000005');
    await withTx(h.pool, (tx) => onExamCreated(tx, examId, { name: 'Saptagiri Constable Recruitment', shortName: 'SGRB-2026', year: 2026, shifts: [{ id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:30', endTime: '12:30' }], applicationOpensAt: 'a', applicationClosesAt: 'b', feePaise: 50000, objectionFeePaise: 10000, questionsPerShift: 150, options: ['A'], marking: { correct: 100, wrong: -25, blank: 0 } }));
    await ingest(examId, 1, 1, [resultRow(examId, 0)]);
    await publish(examId, 1, 1);
    await planAll(h, (await campaignOf(examId, 1)).id);
    expect((await h.pool.query(`select payload->>'text' as t from notifications where exam_id = $1`, [examId])).rows[0].t).toContain('SGRB-2026');
  });
});

