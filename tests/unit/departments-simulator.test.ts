import { describe, expect, it } from 'vitest';
import { FakeClock } from '@ph/kernel';
import { signature } from '../../services/departments/signing';
import { DepartmentSim } from '../../simulators/department-endpoint/sim';

/** The simulator is the department's server in tests: its own verification and bookkeeping must be right. */
const EXAM = 'exam-1';
const SECRET = 'the-shared-secret-123';
const mk = () => {
  const clock = new FakeClock(Date.parse('2026-12-12T04:30:00Z'));
  const sim = new DepartmentSim(clock);
  sim.control({ secrets: { 'dept-01': SECRET, 'dept-02': SECRET } });
  return { clock, sim };
};

function request(o: { eventId?: string; seq?: number; secret?: string; ts?: number; body?: Record<string, unknown>; clock: FakeClock }) {
  const body = { eventId: o.eventId ?? `ev-${o.seq ?? 1}`, seq: o.seq ?? 1, kind: 'SELECTION_LIST', exam: EXAM, revision: 1, ...(o.body ?? {}) };
  const raw = Buffer.from(JSON.stringify(body));
  const ts = o.ts ?? Math.floor(o.clock.nowMs(EXAM) / 1000);
  return {
    raw,
    headers: { 'x-ph-event-id': body.eventId as string, 'x-ph-seq': String(body.seq), 'x-ph-timestamp': String(ts), 'x-ph-signature': signature(o.secret ?? SECRET, ts, raw.toString('utf8')) },
  };
}

describe('department endpoint simulator', () => {
  it('accepts a validly signed notification once and counts a re-send as a duplicate of the same event', async () => {
    const { clock, sim } = mk();
    const r = request({ seq: 1, clock });
    expect((await sim.hook('dept-01', r.raw, r.headers)).status).toBe(200);
    expect(await sim.hook('dept-01', r.raw, r.headers)).toEqual({ status: 200, body: { ok: true, duplicate: true } });
    expect(sim.received({ deptId: 'dept-01', examId: EXAM })).toMatchObject({ received: 1, deliveries: 2, duplicates: 1, signatureFailures: 0, gaps: [], outOfOrder: 0 });
  });

  it('rejects a tampered body, a wrong secret, missing headers and a replay older than 5 minutes (exam clock), recording none of them', async () => {
    const { clock, sim } = mk();
    const ok = request({ seq: 1, clock });
    const tampered = { raw: Buffer.from(ok.raw.toString().replace('"seq":1', '"seq":1 ')), headers: ok.headers };
    expect((await sim.hook('dept-01', tampered.raw, tampered.headers)).status).toBe(401);
    const wrong = request({ seq: 1, clock, secret: 'somebody-elses-secret' });
    expect((await sim.hook('dept-01', wrong.raw, wrong.headers)).status).toBe(401);
    expect((await sim.hook('dept-01', ok.raw, { ...ok.headers, 'x-ph-signature': undefined })).status).toBe(401);
    expect((await sim.hook('dept-01', ok.raw, { ...ok.headers, 'x-ph-timestamp': 'now' })).status).toBe(401);

    const old = request({ seq: 2, clock });
    clock.advance(5 * 60_000 + 2_000, EXAM); // the captured request is replayed more than 5 minutes later
    expect(await sim.hook('dept-01', old.raw, old.headers)).toEqual({ status: 401, body: { error: 'STALE_TIMESTAMP' } });
    const got = sim.received({ deptId: 'dept-01', examId: EXAM });
    expect(got).toMatchObject({ received: 0, signatureFailures: 4, staleTimestamps: 1 });
    // the clock that matters is the EXAM clock of the notification's exam, not the wall clock
    const fresh = request({ seq: 3, clock });
    expect((await sim.hook('dept-01', fresh.raw, fresh.headers)).status).toBe(200);
  });

  it('refuses notifications whose headers disagree with the body, and malformed bodies', async () => {
    const { clock, sim } = mk();
    const r = request({ seq: 4, clock });
    expect((await sim.hook('dept-01', r.raw, { ...r.headers, 'x-ph-seq': '5' })).status).toBe(400);
    expect((await sim.hook('dept-01', Buffer.from('not json'), r.headers)).status).toBe(400);
    expect((await sim.hook('dept-01', Buffer.from('{"exam":"exam-1"}'), r.headers)).status).toBe(400);
  });

  it('tracks gaps (seq numbers never received below the highest seen) and out-of-order arrival, per department', async () => {
    const { clock, sim } = mk();
    for (const seq of [1, 2, 5]) {
      const r = request({ seq, clock });
      await sim.hook('dept-01', r.raw, r.headers);
    }
    expect(sim.received({ deptId: 'dept-01', examId: EXAM })).toMatchObject({ gaps: [3, 4], maxSeq: 5, outOfOrder: 0 });
    const late = request({ seq: 3, clock });
    await sim.hook('dept-01', late.raw, late.headers);
    expect(sim.received({ deptId: 'dept-01', examId: EXAM })).toMatchObject({ gaps: [4], outOfOrder: 1 });
    const other = request({ seq: 1, clock });
    await sim.hook('dept-02', other.raw, other.headers);
    expect(sim.received({ deptId: 'dept-02', examId: EXAM })).toMatchObject({ gaps: [], maxSeq: 1 });
    expect(sim.stats()).toMatchObject({ events: 5, departments: 2 });
  });

  it('switches: down answers 503 and records nothing; failNext answers 500 n times; a per-department switch overrides the global one', async () => {
    const { clock, sim } = mk();
    sim.controlDept('dept-01', { down: true });
    const r1 = request({ seq: 1, clock });
    expect((await sim.hook('dept-01', r1.raw, r1.headers)).status).toBe(503);
    expect((await sim.hook('dept-02', r1.raw, r1.headers)).status).toBe(200); // another department is fine
    sim.controlDept('dept-01', { down: false, failNext: 2 });
    expect((await sim.hook('dept-01', r1.raw, r1.headers)).status).toBe(500);
    expect((await sim.hook('dept-01', r1.raw, r1.headers)).status).toBe(500);
    expect((await sim.hook('dept-01', r1.raw, r1.headers)).status).toBe(200);
    expect(sim.received({ deptId: 'dept-01', examId: EXAM })).toMatchObject({ received: 1, deliveries: 1, rejectedWhileDown: 1, injectedFailures: 2 });

    sim.control({ down: true });
    const r2 = request({ seq: 2, clock });
    expect((await sim.hook('dept-02', r2.raw, r2.headers)).status).toBe(503); // global switch
    sim.controlDept('dept-02', { down: false });
    expect((await sim.hook('dept-02', r2.raw, r2.headers)).status).toBe(200); // per-department override wins
    sim.control({ failNext: 1 });
    const r3 = request({ seq: 3, clock });
    expect((await sim.hook('dept-02', r3.raw, r3.headers)).status).toBe(500); // the global counter hits whoever calls next
    expect((await sim.hook('dept-02', r3.raw, r3.headers)).status).toBe(200); // and is then spent
  });

  it('slowMs records the notification and then delays only the reply; badSignatureCheck rejects everything with 401', async () => {
    const { clock, sim } = mk();
    sim.controlDept('dept-01', { slowMs: 150 });
    const r = request({ seq: 1, clock });
    const t0 = Date.now();
    const pending = sim.hook('dept-01', r.raw, r.headers);
    await new Promise((res) => setTimeout(res, 30));
    expect((sim.received({ deptId: 'dept-01', examId: EXAM }) as { received: number }).received).toBe(1); // already stored
    expect((await pending).status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);

    sim.controlDept('dept-01', { slowMs: 0, badSignatureCheck: true });
    const r2 = request({ seq: 2, clock });
    expect((await sim.hook('dept-01', r2.raw, r2.headers)).status).toBe(401);
    expect(sim.received({ deptId: 'dept-01', examId: EXAM })).toMatchObject({ received: 1, signatureFailures: 1 });
  });

  it('a department with no secret configured is accepted but flagged as unverified; reset forgets data and switches but keeps secrets unless told otherwise', async () => {
    const { clock, sim } = mk();
    const r = request({ seq: 1, clock, secret: 'whatever' });
    expect((await sim.hook('dept-99', r.raw, r.headers)).status).toBe(200);
    expect(sim.received({ deptId: 'dept-99', examId: EXAM })).toMatchObject({ received: 1, unverified: 1 });
    sim.controlDept('dept-01', { down: true });
    sim.reset();
    expect(sim.stats()).toMatchObject({ requests: 0, events: 0 });
    expect(sim.snapshot()).toMatchObject({ global: { failNext: 0 }, perDept: {}, secretsConfigured: ['dept-01', 'dept-02'] });
    sim.reset({ secrets: true });
    expect(sim.snapshot().secretsConfigured).toEqual([]);
  });
});
