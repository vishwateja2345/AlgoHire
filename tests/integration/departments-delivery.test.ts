import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, sleep } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { departmentsInvariants } from '../../services/departments/invariants';
import { RETRY_BACKOFF_MS, RETRY_HORIZON_MS, RETRY_REPEAT_MS } from '../../services/departments/schedule';
import { verifySignature } from '../../services/departments/signing';
import { DeptHarness } from './departments-harness';

/**
 * Delivery of signed notifications to department endpoints, against the real simulator over HTTP, on the exam clock.
 */
let db: TestDb;
let n = 0;
const newExam = () => `x-del-${++n}`;
const HOUR = 3_600_000;

beforeAll(async () => {
  db = await createTestDb('departments');
});
afterAll(async () => {
  await db.drop();
});

async function setup(depts: string[] = ['dept-01']) {
  const h = await DeptHarness.create(newExam(), db);
  await h.startSim();
  for (const d of depts) await h.addDepartment(d);
  return h;
}
const one = async (h: DeptHarness, dept: string, seq = 1) => (await h.deliveries(dept)).find((d) => d.seq === seq)!;

async function healthy(h: DeptHarness) {
  for (const c of (await departmentsInvariants(db.pool, h.examId)).checks) expect(c.ok, `${c.id} ${JSON.stringify(c.detail)}`).toBe(true);
}

describe('normal delivery', () => {
  it('delivers every notification once, in order, signed and verified: the simulator records exactly one delivery per event', async () => {
    const h = await setup(['dept-01', 'dept-02', 'dept-03']);
    try {
      for (const d of ['dept-01', 'dept-02', 'dept-03']) for (const rev of [1, 2, 3]) await h.deliverNotice(d, rev);
      // per department strictly one at a time and in seq order: three ticks drain three notifications each
      const reports = [await h.tick(), await h.tick(), await h.tick()];
      expect(reports.map((r) => r.delivered)).toEqual([3, 3, 3]);
      expect((await h.tick()).attempted).toBe(0);
      for (const d of ['dept-01', 'dept-02', 'dept-03']) {
        const got = h.sim.received({ deptId: d, examId: h.examId }) as ReturnType<typeof h.sim.received> & { events: Array<{ seq: number; deliveries: number; revision: number }> };
        expect(got).toMatchObject({ received: 3, deliveries: 3, duplicates: 0, signatureFailures: 0, staleTimestamps: 0, outOfOrder: 0, gaps: [], maxSeq: 3 });
        expect(got.events.map((e) => [e.seq, e.revision, e.deliveries])).toEqual([[1, 1, 1], [2, 2, 1], [3, 3, 1]]);
      }
      const rows = await h.deliveries();
      expect(rows).toHaveLength(9);
      expect(rows.every((r) => r.state === 'DELIVERED' && r.attempts === 1 && r.delivered_at && r.last_status === 200)).toBe(true);
      expect(h.sim.stats()).toMatchObject({ events: 9, accepted: 9, duplicates: 0, signatureFailures: 0 });
      await healthy(h);
    } finally {
      await h.stop();
    }
  });

  it('signs with the EXAM clock: after the clock is moved a day, the timestamp header follows it (and the simulator accepts it)', async () => {
    const h = await setup();
    try {
      await h.deliverNotice('dept-01', 1);
      h.advance(24 * HOUR);
      const seen: Array<Record<string, string>> = [];
      const recording: typeof fetch = async (url, init) => {
        seen.push(init!.headers as Record<string, string>);
        return fetch(url, init);
      };
      const r = await h.tick({ fetchImpl: recording });
      expect(r.delivered).toBe(1);
      expect(seen).toHaveLength(1);
      expect(Number(seen[0]!['x-ph-timestamp'])).toBe(Math.floor(h.now().getTime() / 1000));
      expect(seen[0]!['x-ph-seq']).toBe('1');
      expect(seen[0]!['x-ph-signature']).toMatch(/^v1=[0-9a-f]{64}$/);
      expect(seen[0]!['x-ph-event-id']).toBe((await h.feedOf('dept-01'))[0]!.event_id);
      expect(h.sim.stats().staleTimestamps).toBe(0);
    } finally {
      await h.stop();
    }
  });
});

describe('a department that is down: retries on the exam clock', () => {
  it('backs off 5 s, 30 s, 2 min, 10 min, 1 h, then 6 h; a day later (clock advanced) the endpoint is back and the notification arrives; other departments are unaffected', async () => {
    const h = await setup(['dept-01', 'dept-02']);
    try {
      h.sim.controlDept('dept-01', { down: true });
      await h.deliverNotice('dept-01', 1);
      await h.deliverNotice('dept-02', 1);
      const t0 = h.now().getTime();

      const first = await h.tick();
      expect(first).toMatchObject({ attempted: 2, delivered: 1, failed: 1 });
      expect(await one(h, 'dept-02')).toMatchObject({ state: 'DELIVERED', attempts: 1 }); // the healthy department did not wait for the sick one
      let d = await one(h, 'dept-01');
      expect(d).toMatchObject({ state: 'PENDING', attempts: 1, last_status: 503, last_error: 'HTTP 503' });
      let failedAt = t0;
      expect(d.next_attempt_at.getTime()).toBe(failedAt + RETRY_BACKOFF_MS[0]!);

      for (let i = 0; i < RETRY_BACKOFF_MS.length; i++) {
        const delay = RETRY_BACKOFF_MS[i]!;
        h.advance(delay - 1);
        expect((await h.tick()).attempted, `not due ${delay - 1} ms after the failure`).toBe(0);
        h.advance(1);
        expect((await h.tick()).attempted, `due after ${delay} ms`).toBe(1);
        failedAt += delay;
        d = await one(h, 'dept-01');
        expect(d.attempts).toBe(i + 2);
        const nextDelay = RETRY_BACKOFF_MS[i + 1] ?? RETRY_REPEAT_MS;
        expect(d.next_attempt_at.getTime()).toBe(failedAt + nextDelay);
      }
      expect(d.attempts).toBe(6);
      expect(d.next_attempt_at.getTime() - failedAt).toBe(6 * HOUR); // from the sixth failure on: every 6 hours

      // a runner advances the exam clock by 24 h and the department fixed its server
      h.advance(24 * HOUR);
      h.sim.controlDept('dept-01', { down: false });
      const retry = await h.tick();
      expect(retry).toMatchObject({ attempted: 1, delivered: 1 });
      d = await one(h, 'dept-01');
      expect(d).toMatchObject({ state: 'DELIVERED', attempts: 7, last_error: null });
      const got = h.sim.received({ deptId: 'dept-01', examId: h.examId }) as { received: number; deliveries: number; duplicates: number; rejectedWhileDown: number };
      expect(got).toMatchObject({ received: 1, deliveries: 1, duplicates: 0 }); // the department's server saw it exactly once, after being down
      expect(got.rejectedWhileDown).toBe(6);
      await healthy(h);
    } finally {
      await h.stop();
    }
  });

  it('after the 72-hour horizon the delivery is DEAD, the feed stays pullable (signed, verifiable), and an admin can revive it', async () => {
    const h = await setup();
    await h.startHttp();
    try {
      h.sim.controlDept('dept-01', { down: true });
      await h.deliverNotice('dept-01', 1);
      const t0 = h.now().getTime();
      let guard = 0;
      for (;;) {
        await h.tick();
        const d = await one(h, 'dept-01');
        if (d.state === 'DEAD') break;
        expect(d.state).toBe('PENDING');
        h.advanceTo(d.next_attempt_at);
        if (++guard > 60) throw new Error('never became DEAD');
      }
      const dead = await one(h, 'dept-01');
      expect(dead.state).toBe('DEAD');
      expect(dead.attempts).toBeGreaterThanOrEqual(15);
      expect(dead.attempts).toBeLessThanOrEqual(25);
      expect(h.now().getTime() - t0).toBe(RETRY_HORIZON_MS); // the last attempt was the one scheduled for the deadline
      expect(dead.last_error).toBe('HTTP 503');
      expect((await h.tick()).attempted).toBe(0); // DEAD is not retried

      // pull API: the department catches up and verifies with the same code as for webhooks
      const feed = await h.http('GET', h.url('/dept-01/feed'), { role: 'department', deptId: 'dept-01' });
      expect(feed.status).toBe(200);
      expect(feed.body).toMatchObject({ headSeq: 1, hasMore: false, nextAfterSeq: 1 });
      const entry = feed.body.entries[0];
      expect(entry.delivery).toMatchObject({ state: 'DEAD', attempts: dead.attempts });
      expect(verifySignature({ secret: h.secrets.get('dept-01')!, timestamp: String(entry.timestamp), signature: entry.signature, rawBody: entry.rawBody, nowSeconds: Math.floor(h.now().getTime() / 1000) })).toEqual({ ok: true });
      expect(JSON.parse(entry.rawBody)).toEqual(entry.body);

      // revive: a fresh 72 h horizon, delivered as soon as the endpoint is repaired
      const revived = await h.http('POST', h.url('/dept-01/deliveries/retry-dead'), { role: 'admin' });
      expect(revived.body.revived).toBe(1);
      h.sim.controlDept('dept-01', { down: false });
      expect((await h.tick()).delivered).toBe(1);
      expect((await one(h, 'dept-01')).state).toBe('DELIVERED');
      await healthy(h);
    } finally {
      await h.stop();
    }
  });
});

describe('ordering', () => {
  it('delivery N+1 is never attempted while N is pending; both then arrive in order', async () => {
    const h = await setup();
    try {
      h.sim.controlDept('dept-01', { down: true });
      await h.deliverNotice('dept-01', 1);
      await h.tick(); // seq 1 fails, due again in 5 s
      await h.deliverNotice('dept-01', 2); // seq 2 is due right now
      expect((await h.tick()).attempted, 'seq 2 must wait for seq 1').toBe(0);
      h.sim.controlDept('dept-01', { down: false });
      h.advance(5_000);
      const first = await h.tick();
      expect(first.delivered).toBe(1);
      expect((await one(h, 'dept-01', 1)).state).toBe('DELIVERED');
      expect((await one(h, 'dept-01', 2)).attempts).toBe(0); // not before seq 1 is done
      expect((await h.tick()).delivered).toBe(1);
      const got = h.sim.received({ deptId: 'dept-01', examId: h.examId }) as { events: Array<{ seq: number }>; outOfOrder: number; gaps: number[] };
      expect(got.events.map((e) => e.seq)).toEqual([1, 2]);
      expect(got).toMatchObject({ outOfOrder: 0, gaps: [] });
    } finally {
      await h.stop();
    }
  });

  it('a DEAD delivery does not block the ones behind it', async () => {
    const h = await setup();
    try {
      h.sim.controlDept('dept-01', { down: true });
      await h.deliverNotice('dept-01', 1);
      for (let i = 0; i < 60; i++) {
        await h.tick();
        const d = await one(h, 'dept-01', 1);
        if (d.state === 'DEAD') break;
        h.advanceTo(d.next_attempt_at);
      }
      expect((await one(h, 'dept-01', 1)).state).toBe('DEAD');
      h.sim.controlDept('dept-01', { down: false });
      await h.deliverNotice('dept-01', 2);
      expect((await h.tick()).delivered).toBe(1);
      expect((await one(h, 'dept-01', 2)).state).toBe('DELIVERED');
      // the department learns from the gap and pulls: seq 1 is still in the feed
      expect((h.sim.received({ deptId: 'dept-01', examId: h.examId }) as { gaps: number[] }).gaps).toEqual([1]);
      expect(await h.count('feed')).toBe(2);
    } finally {
      await h.stop();
    }
  });
});

describe('at-least-once, de-duplicated by event id', () => {
  it('injected failures (500s) are retried and the department records exactly one delivery', async () => {
    const h = await setup();
    try {
      h.sim.controlDept('dept-01', { failNext: 2 });
      await h.deliverNotice('dept-01', 1);
      expect((await h.tick()).failed).toBe(1);
      h.advance(5_000);
      expect((await h.tick()).failed).toBe(1);
      h.advance(30_000);
      expect((await h.tick()).delivered).toBe(1);
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'DELIVERED', attempts: 3 });
      expect(h.sim.received({ deptId: 'dept-01', examId: h.examId })).toMatchObject({ received: 1, deliveries: 1, duplicates: 0, injectedFailures: 2 });
    } finally {
      await h.stop();
    }
  });

  it('a department that stores the notification but answers too slowly is re-sent the same event id; the platform still records ONE delivery', async () => {
    const h = await setup();
    try {
      h.env.timeoutMs = 300;
      h.sim.controlDept('dept-01', { slowMs: 900 });
      await h.deliverNotice('dept-01', 1);
      const r = await h.tick();
      expect(r.failed).toBe(1);
      expect((await one(h, 'dept-01')).last_error).toMatch(/timeout|abort/i);
      h.sim.controlDept('dept-01', { slowMs: 0 });
      h.advance(5_000);
      expect((await h.tick()).delivered).toBe(1);
      const got = h.sim.received({ deptId: 'dept-01', examId: h.examId }) as { events: Array<{ deliveries: number }>; received: number; duplicates: number };
      expect(got.received).toBe(1); // one event ...
      expect(got.events[0]!.deliveries).toBe(2); // ... seen twice by the department, which de-duplicates by x-ph-event-id
      expect(got.duplicates).toBe(1);
      expect(await h.count('deliveries', `and state = 'DELIVERED'`)).toBe(1);
      await healthy(h);
      await sleep(700); // let the simulator finish its slow reply before the server closes
    } finally {
      await h.stop();
    }
  });

  it('two workers ticking at once never POST the same notification twice (lease + fencing token)', async () => {
    const depts = ['dept-01', 'dept-02', 'dept-03', 'dept-04', 'dept-05', 'dept-06'];
    const h = await setup(depts);
    try {
      for (const d of depts) await h.deliverNotice(d, 1);
      const reports = await Promise.all([h.tick(), h.tick(), h.tick()]);
      expect(reports.reduce((a, r) => a + r.attempted, 0)).toBe(6);
      expect(reports.reduce((a, r) => a + r.delivered, 0)).toBe(6);
      expect(h.sim.stats()).toMatchObject({ events: 6, accepted: 6, duplicates: 0 });
      await healthy(h);
    } finally {
      await h.stop();
    }
  });

  it('a worker that dies after the POST but before recording it: the lease expires, the notification is re-sent with the SAME event id and recorded once', async () => {
    const h = await setup();
    try {
      await h.deliverNotice('dept-01', 1);
      let crashed = false;
      const killing = new Proxy(db.pool, {
        get(target, prop) {
          if (prop === 'query')
            return (text: unknown, ...rest: unknown[]) => {
              if (!crashed && typeof text === 'string' && text.includes(`state = 'DELIVERED'`)) {
                crashed = true;
                return Promise.reject(new Error('worker killed after the POST'));
              }
              return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
            };
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      await expect(h.tick({ pool: killing as typeof db.pool })).rejects.toThrow(/worker killed/);
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'PENDING', attempts: 0 }); // the success was never recorded
      expect((await h.tick()).attempted, 'the dead worker still holds the lease').toBe(0);
      await db.pool.query(`update deliveries set lease_until = now() - interval '1 second' where exam_id = $1`, [h.examId]); // 30 s of wall clock later
      expect((await h.tick()).delivered).toBe(1);
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'DELIVERED', attempts: 1 });
      const got = h.sim.received({ deptId: 'dept-01', examId: h.examId }) as { events: Array<{ deliveries: number }>; duplicates: number };
      expect(got.events).toHaveLength(1);
      expect(got.events[0]!.deliveries).toBe(2); // at-least-once: the receiver de-duplicates
      expect(got.duplicates).toBe(1);
      await healthy(h);
    } finally {
      await h.stop();
    }
  });
});

describe('signatures, secrets and endpoints', () => {
  it('a department holding a stale secret rejects with 401 (never recorded as delivered); after rotate-secret the next attempt is signed with the new secret', async () => {
    const h = await setup();
    await h.startHttp();
    try {
      h.sim.controlDept('dept-01', { secret: 'the-secret-the-department-lost-track-of' });
      await h.deliverNotice('dept-01', 1);
      expect((await h.tick()).failed).toBe(1);
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'PENDING', last_status: 401, last_error: 'HTTP 401' });
      expect(h.sim.received({ deptId: 'dept-01', examId: h.examId })).toMatchObject({ received: 0, signatureFailures: 1 });

      const rotated = await h.http('POST', h.url('/dept-01/rotate-secret'), { role: 'admin' });
      expect(rotated.status).toBe(200);
      expect(rotated.body.secret).toMatch(/^[0-9a-f]{64}$/);
      h.sim.controlDept('dept-01', { secret: rotated.body.secret });
      h.advance(5_000);
      expect((await h.tick()).delivered).toBe(1);
      expect(h.sim.received({ deptId: 'dept-01', examId: h.examId })).toMatchObject({ received: 1, signatureFailures: 1 });
    } finally {
      await h.stop();
    }
  });

  it('a broken receiver (badSignatureCheck) is retried like any failure', async () => {
    const h = await setup();
    try {
      h.sim.controlDept('dept-01', { badSignatureCheck: true });
      await h.deliverNotice('dept-01', 1);
      await h.tick();
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'PENDING', last_status: 401 });
      h.sim.controlDept('dept-01', { badSignatureCheck: false });
      h.advance(5_000);
      expect((await h.tick()).delivered).toBe(1);
    } finally {
      await h.stop();
    }
  });

  it('a department with no endpoint yet fails with NO_WEBHOOK_URL on the normal schedule; setting its webhook makes the waiting notification due at once', async () => {
    const h = await setup([]);
    await h.startHttp();
    try {
      await h.addDepartment('dept-01', { webhook: false });
      await h.deliverNotice('dept-01', 1);
      await h.tick();
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'PENDING', attempts: 1, last_error: 'NO_WEBHOOK_URL' });
      h.advance(40 * 60_000);
      await h.tick();
      expect((await one(h, 'dept-01')).attempts).toBe(2);
      h.advance(1_000);
      const set = await h.http('PUT', '/api/v1/departments/me/webhook', { role: 'department', deptId: 'dept-01', body: { examId: h.examId, url: `${h.simUrl}/hook/dept-01` } });
      expect(set.status).toBe(200);
      expect(set.body).toEqual({ deptId: 'dept-01', examId: h.examId, webhookUrl: `${h.simUrl}/hook/dept-01` });
      expect(JSON.stringify(set.body)).not.toContain(h.secrets.get('dept-01')!);
      expect((await h.tick()).delivered).toBe(1);
    } finally {
      await h.stop();
    }
  });

  it('a redirecting or refusing endpoint counts as a failure, never as a delivery', async () => {
    const h = await setup();
    try {
      await h.db.pool.query(`update departments set webhook_url = $3 where exam_id = $1 and dept_id = $2`, [h.examId, 'dept-01', `${h.simUrl}/does-not-exist`]);
      await h.deliverNotice('dept-01', 1);
      await h.tick();
      expect(await one(h, 'dept-01')).toMatchObject({ state: 'PENDING', last_status: 404 });
      await h.db.pool.query(`update departments set webhook_url = 'http://127.0.0.1:9/hook' where exam_id = $1`, [h.examId]); // nothing listens there
      h.advance(5_000);
      await h.tick();
      expect((await one(h, 'dept-01')).last_error).toMatch(/fetch failed|ECONNREFUSED|connect/i);
      expect((await one(h, 'dept-01')).state).toBe('PENDING');
    } finally {
      await h.stop();
    }
  });
});
