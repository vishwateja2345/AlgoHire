import { QUEUES } from '@ph/contracts';
import type { PayloadOf } from '@ph/contracts';
import { FakeClock, createLogger, createTestDb, setRuntime, uuidv5 } from '@ph/kernel';
import type { Pool, TestDb } from '@ph/kernel';
import { planChunk } from '../../services/notifications/campaigns';
import { loadNotifyConfig } from '../../services/notifications/config';
import { runSendJob, sendJobId } from '../../services/notifications/delivery';
import type { NotifyDeps, SendJob, SendResult } from '../../services/notifications/delivery';
import { FakeLimiter } from '../../services/notifications/limiter';
import type { VendorClient, VendorOutcome, VendorRequest } from '../../services/notifications/vendor';
import { enqueueMany } from '../../services/notifications/outbox-bulk';

/**
 * Shared harness for the DB-backed notification tests (property + integration): a throw-away database with the real
 * migrations, a controllable clock, a fake vendor that is the ORACLE for "how many times did the vendor accept this
 * message", and an outbox drain that plays the broker (jobs are the real outbox rows the service wrote).
 */
export type VendorMode = 'accept' | 'accept_then_timeout' | 'lost' | 'reject429' | 'reject503' | 'fail400';

export class FakeVendor implements VendorClient {
  mode: VendorMode = 'accept';
  /** clientRef -> how many times the vendor ACCEPTED it (the oracle: must never exceed 1) */
  accepted = new Map<string, number>();
  calls: string[] = [];
  /** artificial latency so concurrent callers really interleave */
  latencyMs = 0;
  /** when set, EVERY accepted message is answered with this vendor id (a vendor that collapses look-alike messages) */
  fixedMsgId: string | null = null;
  constructor(readonly channel: 'SMS' | 'WHATSAPP') {}

  async send(req: VendorRequest): Promise<VendorOutcome> {
    this.calls.push(req.clientRef);
    if (this.latencyMs) await new Promise((r) => setTimeout(r, Math.random() * this.latencyMs));
    const bump = () => this.accepted.set(req.clientRef, (this.accepted.get(req.clientRef) ?? 0) + 1);
    switch (this.mode) {
      case 'accept':
        bump();
        return { kind: 'ACCEPTED', vendorMsgId: this.fixedMsgId ?? `${this.channel}-${req.clientRef}-${this.accepted.get(req.clientRef)}` };
      case 'accept_then_timeout':
        bump(); // the vendor took it, the response never arrived
        return { kind: 'AMBIGUOUS', detail: 'timeout' };
      case 'lost':
        return { kind: 'AMBIGUOUS', detail: 'timeout' }; // the request never reached the vendor
      case 'reject429':
        return { kind: 'REJECTED', status: 429, retryAfterMs: 1000, reason: 'RATE_LIMIT', detail: 'HTTP 429' };
      case 'reject503':
        return { kind: 'REJECTED', status: 503, retryAfterMs: 2000, reason: 'UNAVAILABLE', detail: 'HTTP 503' };
      case 'fail400':
        return { kind: 'FAILED', status: 400, detail: 'HTTP 400' };
    }
  }
}

export class SimulatedCrash extends Error {
  constructor(readonly point: string) {
    super(`simulated crash ${point}`);
    this.name = 'SimulatedCrash';
  }
}

export interface Harness {
  db: TestDb;
  pool: Pool;
  clock: FakeClock;
  deps: NotifyDeps;
  sms: FakeVendor;
  wa: FakeVendor;
  limiter: FakeLimiter;
  requeued: Array<{ job: SendJob; delayMs: number; priority: number }>;
  /** arm a crash for the next send job at this point (consumed once) */
  armCrash: (point: 'after_reserve' | 'before_record' | null) => void;
  close: () => Promise<void>;
}

export async function createHarness(opts: { start?: number } = {}): Promise<Harness> {
  const db = await createTestDb('notifications');
  const clock = new FakeClock(opts.start ?? Date.parse('2026-12-05T04:30:00Z'));
  setRuntime({ service: 'notifications', clock });
  const sms = new FakeVendor('SMS');
  const wa = new FakeVendor('WHATSAPP');
  const limiter = new FakeLimiter();
  let armed: 'after_reserve' | 'before_record' | null = null;
  const deps: NotifyDeps = {
    pool: db.pool,
    clock,
    cfg: { ...loadNotifyConfig({ publicBaseUrl: 'http://localhost:8080' }), maxTokenWaitMs: 50 },
    vendors: { SMS: sms, WHATSAPP: wa },
    limiter,
    log: createLogger('notifications-test', 'test', 'silent'),
    queues: QUEUES,
    crash: (point) => {
      if (armed === point) {
        armed = null;
        throw new SimulatedCrash(point);
      }
    },
  };
  return {
    db,
    pool: db.pool,
    clock,
    deps,
    sms,
    wa,
    limiter,
    requeued: [],
    armCrash: (p) => (armed = p),
    close: () => db.drop(),
  };
}

export const iso = (h: Harness, examId: string): string => h.clock.iso(examId);

export async function seedContacts(pool: Pool, examId: string, ids: string[], phone = (i: number) => `9${String(100_000_000 + i).slice(-9)}`): Promise<void> {
  await pool.query(
    `insert into contacts (exam_id, candidate_id, roll_no, name, phone, email, submitted_at)
     select $1, u.cid, 'SG26' || lpad(u.i::text, 6, '0'), 'Candidate ' || u.i, u.phone, 'c' || u.i || '@example.org', '2026-11-01T00:00:00Z'
       from unnest($2::text[], $3::int[], $4::text[]) as u(cid, i, phone) on conflict do nothing`,
    [examId, ids, ids.map((_, i) => i + 1), ids.map((_, i) => phone(i))],
  );
}

/** Creates a notification directly (any planned channel) plus its first send job in the outbox, like the planner does. */
export async function createNotification(
  h: Harness,
  o: { examId: string; candidateId: string | null; channel?: 'SMS' | 'WHATSAPP'; priority?: number; kind?: string; key?: string; campaignId?: string | null; payload?: Record<string, unknown> },
): Promise<string> {
  const key = o.key ?? `test:${o.examId}:${o.candidateId}:${Math.random()}`;
  const id = uuidv5(`notif:${key}`);
  const channel = o.channel ?? 'SMS';
  await h.pool.query(
    `insert into notifications (id, exam_id, candidate_id, kind, dedupe_key, campaign_id, planned_channel, priority, payload, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz)`,
    [id, o.examId, o.candidateId, o.kind ?? 'REFUND_ISSUED', key, o.campaignId ?? null, channel, o.priority ?? 1, JSON.stringify({ text: `hello ${o.candidateId}`, ...(o.payload ?? {}) }), h.clock.iso(o.examId)],
  );
  await enqueueMany(h.pool, channel === 'SMS' ? QUEUES.jobsNotifySms : QUEUES.jobsNotifyWhatsapp, o.examId, [{ id: sendJobId(id, channel), payload: { notificationId: id, channel, attempt: 0 }, priority: o.priority ?? 1 }]);
  return id;
}

export interface OutboxJob {
  id: string;
  queue: string;
  job: SendJob;
  priority: number;
}

/** The send jobs the service has written to its outbox (the broker would deliver these). */
export async function outboxSendJobs(pool: Pool): Promise<OutboxJob[]> {
  const r = await pool.query<{ id: string; routing_key: string; priority: number; body: { payload: SendJob } }>(
    `select id, routing_key, priority, body from outbox where routing_key in ($1, $2) order by seq`,
    [QUEUES.jobsNotifySms.name, QUEUES.jobsNotifyWhatsapp.name],
  );
  return r.rows.map((x) => ({ id: x.id, queue: x.routing_key, job: x.body.payload, priority: x.priority }));
}

/** Runs one job the way the consumer does: the requeue hook records the delayed copy. */
export async function runJob(h: Harness, job: SendJob): Promise<SendResult> {
  return runSendJob(h.deps, job, {
    requeue: async (next, delayMs, priority) => {
      h.requeued.push({ job: next, delayMs, priority });
    },
  });
}

export async function stateOf(pool: Pool, notificationId: string): Promise<Array<{ channel: string; state: string; attempts: number; vendor_msg_id: string | null }>> {
  return (await pool.query(`select channel, state, attempts, vendor_msg_id from deliveries where notification_id = $1 order by channel`, [notificationId])).rows;
}

/* ------------------------------------------------------------------------------------------------ event builders */

export const phoneOf = (i: number): string => `9${String(100_000_000 + i).slice(-9)}`;
export const candId = (examId: string, i: number): string => `${examId}-cand-${String(i).padStart(5, '0')}`;

export function candidateRecord(examId: string, i: number, over: Partial<PayloadOf<'application.completed'>['items'][number]> = {}): PayloadOf<'application.completed'>['items'][number] {
  return {
    candidateId: candId(examId, i),
    rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
    name: `Candidate ${i}`,
    dob: '2000-01-01',
    phone: phoneOf(i),
    email: `c${i}@example.org`,
    category: 'GEN',
    needs: { groundFloor: false, scribe: false },
    districtPrefs: ['D01'],
    postPrefs: [],
    submittedAt: '2026-11-01T00:00:00.000Z',
    photo: { key: `photos/${i}`, version: 1, sha256: 'x' },
    waived: false,
    ...over,
  };
}

export function resultRow(examId: string, i: number, over: Partial<PayloadOf<'result.rows'>['items'][number]> = {}): PayloadOf<'result.rows'>['items'][number] {
  return {
    candidateId: candId(examId, i),
    rollNo: `SG26${String(i + 1).padStart(6, '0')}`,
    name: `Candidate ${i}`,
    shift: 1,
    rank: i + 1,
    position: i + 1,
    normalisedX100: 9000 - i,
    rawX100: 8800 - i,
    correct: 100,
    wrong: 10,
    blank: 40,
    sheetId: `sheet-${i}`,
    imageKey: `sheets/${i}`,
    keyVersion: 1,
    specVersion: 1,
    selection: null,
    change: null,
    explain: null,
    ...over,
  };
}

export const changedBy = (prevRank: number): NonNullable<PayloadOf<'result.rows'>['items'][number]['change']> => ({ prevRevision: 1, prevRank, prevNormalisedX100: 8000, prevSelection: null });

export const publishedPayload = (h: Harness, examId: string, revision: number, count: number, kind: 'INITIAL' | 'CORRECTION' = 'INITIAL'): PayloadOf<'result.published'> => ({
  revision,
  kind,
  publishAt: h.clock.iso(examId),
  publishedAt: h.clock.iso(examId),
  count,
  digest: 'digest',
  reason: 'test',
  changedCount: 0,
});

/** Runs planChunk until the campaign is fully planned (the plan job chain, without the broker). */
export async function planAll(h: Harness, campaignId: string, max = 500): Promise<number> {
  let chunks = 0;
  for (; chunks < max; chunks++) {
    const r = await planChunk(h.deps, campaignId);
    if (r.done) return chunks + 1;
  }
  throw new Error('planner did not finish');
}

/** Plays the broker for send jobs: runs every distinct (notification, channel) job once. */
export async function runAllJobs(h: Harness, examId?: string): Promise<number> {
  const jobs = await outboxSendJobs(h.pool);
  const seen = new Set<string>();
  let n = 0;
  for (const j of jobs) {
    const key = `${j.job.notificationId}:${j.job.channel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (examId) {
      const e = await h.pool.query(`select 1 from notifications where id = $1 and exam_id = $2`, [j.job.notificationId, examId]);
      if (!e.rowCount) continue;
    }
    await runJob(h, j.job);
    n++;
  }
  return n;
}
