import { randomUUID } from 'node:crypto';
import { connect } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import { Broker, ConsumerHost, SystemClock, createLogger, sleep } from '@ph/kernel';
import type { ServiceContext, TestDb } from '@ph/kernel';
import { consumers } from '../../services/allocation/handlers';
import { createRun } from '../../services/allocation/runs';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, deps, examPayload, expectInvariants, newExamId, outboxCount, putApplicants, putCentres, seatMap, testDb } from './allocation-world';

const AMQP = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';
const log = createLogger('allocation-consumers-test', 'test', 'error');
const uniq = () => randomUUID().slice(0, 8);

/** Private copies of the allocation queues: no bindings, so nothing from the real topology leaks in or out. */
const inputs: QueueDef = { ...QUEUES.allocationInputs, name: `test.allocation.inputs.${uniq()}`, bindings: [] };
const jobs: QueueDef = { ...QUEUES.jobsAllocation, name: `test.allocation.jobs.${uniq()}` };

let db: TestDb;
let broker: Broker;

beforeAll(async () => {
  db = await testDb();
  broker = new Broker(AMQP, log, [inputs, jobs]);
  await broker.start();
  const host = new ConsumerHost(broker, db.pool, log, 'allocation', 'allocation@test');
  const ctx = { clock: new SystemClock() } as unknown as ServiceContext;
  const [inputSpec, jobSpec] = consumers(ctx);
  await host.register({ ...inputSpec!, queue: inputs });
  await host.register({ ...jobSpec!, queue: jobs });
});
afterAll(async () => {
  await broker.close();
  // leave the broker as we found it: drop the private queues (main, dead-letter and the five retry tiers)
  const conn = await connect(AMQP);
  const ch = await conn.createChannel();
  for (const q of [inputs.name, jobs.name]) {
    for (const name of [q, `${q}.dlq`, ...[1, 2, 3, 4, 5].map((i) => `${q}.retry.${i}`)]) await ch.deleteQueue(name).catch(() => undefined);
  }
  await conn.close();
  await db.drop();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 20_000, step = 50): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
}

const envelope = (type: string, examId: string, payload: unknown, id: string = randomUUID()): Envelope => ({ id, type, version: 1, examId, occurredAt: new Date().toISOString(), producer: 'applications', traceId: randomUUID().slice(0, 8), payload });
const send = (q: QueueDef, env: Envelope) => broker.publish({ exchange: '', routingKey: q.name, body: env });
const completed = (examId: string, list: ReturnType<typeof applicants>, id?: string) =>
  envelope(
    'application.completed',
    examId,
    {
      items: list.map((a) => ({
        candidateId: a.candidateId,
        rollNo: a.rollNo,
        name: 'n',
        dob: '2000-01-01',
        phone: '9',
        email: 'e@x.org',
        category: 'GEN',
        needs: { groundFloor: !!a.ground, scribe: !!a.scribe },
        districtPrefs: a.prefs,
        postPrefs: [],
        submittedAt: a.submittedAt,
        photo: { key: 'k', version: 1, sha256: 's' },
        waived: false,
      })),
    },
    id,
  );
const count = async (examId: string, table = 'applicants', where = '') => (await db.pool.query(`select count(*)::int n from ${table} where exam_id = $1 ${where}`, [examId])).rows[0].n as number;

describe('allocation consumers over RabbitMQ', () => {
  it('ingests exam.created and application.completed; duplicates and replays change nothing', async () => {
    const examId = newExamId();
    const batch = applicants(120, 4, mulberry32(1));
    // events of an exam may arrive in any order: the applicants come BEFORE exam.created
    const msg = completed(examId, batch);
    await send(inputs, msg);
    await send(inputs, msg); // same message delivered twice (broker redelivery): inbox drops it
    await until(async () => (await count(examId)) === 120);
    await send(inputs, envelope('exam.created', examId, examPayload([1, 2, 3])));
    await until(async () => (await count(examId, 'exams')) === 1);
    expect((await db.pool.query(`select shift_ids from exams where exam_id = $1`, [examId])).rows[0].shift_ids).toEqual([1, 2, 3]);

    // a replay of the same facts under a new message id (e.g. a rebuild) is ignored row by row
    await send(inputs, completed(examId, batch));
    await send(inputs, envelope('exam.created', examId, examPayload([1, 2, 3]))); // twice is fine
    await sleep(500);
    expect(await count(examId)).toBe(120);
    expect(await count(examId, 'exams')).toBe(1);
    // a later exam.created with one more shift only adds
    await putCentres(db.pool, examId, centres(2, 2, 10));
    await send(inputs, envelope('exam.created', examId, examPayload([1, 2, 3, 4])));
    await until(async () => (await count(examId, 'slots')) === 8);
    expect((await db.pool.query(`select shift_ids from exams where exam_id = $1`, [examId])).rows[0].shift_ids).toEqual([1, 2, 3, 4]);
  });

  it('a withdrawal that overtakes the completed event wins; one that follows a seat frees it exactly once', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, centres(2, 2, 20));
    const list = applicants(30, 2, mulberry32(2));
    const early = list[0]!;
    await send(inputs, envelope('application.withdrawn', examId, { candidateId: early.candidateId, rollNo: early.rollNo, reason: 'DISQUALIFIED' }));
    await until(async () => (await count(examId)) === 1);
    await send(inputs, completed(examId, list));
    await until(async () => (await count(examId)) === 30);
    expect((await db.pool.query(`select status from applicants where exam_id = $1 and candidate_id = $2`, [examId, early.candidateId])).rows[0].status).toBe('WITHDRAWN');

    const { run } = await createRun(db.pool, deps, { examId, kind: 'FULL', seed: 'ssrb' });
    await send(jobs, envelope(jobs.name, examId, { runId: run.runId, kind: 'FULL' }, run.runId));
    await until(async () => (await db.pool.query(`select state from runs where run_id = $1`, [run.runId])).rows[0].state === 'COMPLETED');
    expect(await count(examId, 'assignments')).toBe(29); // the withdrawn candidate never got a seat

    const victim = list[5]!;
    const wd = envelope('application.withdrawn', examId, { candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'WITHDRAWN' });
    await send(inputs, wd);
    await send(inputs, wd); // duplicate delivery
    await send(inputs, envelope('application.withdrawn', examId, { candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'WITHDRAWN' })); // same fact, new message id
    await until(async () => (await count(examId, 'assignments')) === 28);
    await sleep(500);
    expect(await outboxCount(db.pool, examId, 'seat.released')).toBe(1); // exactly one release event
    await expectInvariants(db.pool, examId);
  });

  it('while a run holds the exam, withdrawals are retried (not lost, not blocking a connection) and applied afterwards', { timeout: 60_000 }, async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, centres(2, 2, 20));
    const list = applicants(20, 2, mulberry32(3));
    await putApplicants(db.pool, examId, list);
    const { run } = await createRun(db.pool, deps, { examId, kind: 'FULL', seed: 'ssrb' });
    const { runJob } = await import('../../services/allocation/exec');
    await runJob(db.pool, deps, examId, run.runId);
    const victim = list[3]!;

    // another operation is "running": it holds the exam lock
    const holder = await db.pool.connect();
    await holder.query('begin');
    await holder.query(`select pg_advisory_xact_lock(7104, hashtext($1))`, [examId]);
    await send(inputs, envelope('application.withdrawn', examId, { candidateId: victim.candidateId, rollNo: victim.rollNo, reason: 'WITHDRAWN' }));
    await sleep(2500); // the handler tried, hit the lock, handed the message to the retry tier
    expect(await count(examId, 'assignments')).toBe(20);
    await holder.query('commit');
    holder.release();
    await until(async () => (await count(examId, 'assignments')) === 19, 30_000);
    await expectInvariants(db.pool, examId);
  });

  it('the job consumer executes a queued run once, also when the job message is delivered twice', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, centres(3, 3, 15));
    await putApplicants(db.pool, examId, applicants(100, 3, mulberry32(4)));
    const { run } = await createRun(db.pool, deps, { examId, kind: 'FULL', seed: 'ssrb' });
    const job = envelope(jobs.name, examId, { runId: run.runId, kind: 'FULL' }, run.runId);
    await Promise.all([send(jobs, job), send(jobs, job), send(jobs, envelope(jobs.name, examId, { runId: run.runId, kind: 'FULL' }))]); // 2x same message + a re-enqueued one (sweeper)
    await until(async () => (await db.pool.query(`select state from runs where run_id = $1`, [run.runId])).rows[0].state === 'COMPLETED');
    await sleep(800);
    expect(await outboxCount(db.pool, examId, 'allocation.run_completed')).toBe(1);
    expect(await count(examId, 'assignments')).toBe(100);
    const seats = await seatMap(db.pool, examId);
    expect(new Set([...seats.values()].map((v) => v.split('/v')[1])).size).toBe(1); // every candidate at version 1
    await expectInvariants(db.pool, examId);
  });
});
