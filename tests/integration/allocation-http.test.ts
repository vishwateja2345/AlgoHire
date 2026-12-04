import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SystemClock, createHttpApp, createLogger, digestOf, loadConfig, signToken } from '@ph/kernel';
import type { KernelConfig, ServiceContext, TestDb } from '@ph/kernel';
import type { Role } from '@ph/contracts';
import { runJob } from '../../services/allocation/exec';
import { routes } from '../../services/allocation/routes';
import { mulberry32 } from '../unit/allocation-helpers';
import { applicants, centres, createExam, deps, newExamId, putApplicants, putCentres, testDb } from './allocation-world';

let db: TestDb;
let server: Server;
let base: string;
let cfg: KernelConfig;

beforeAll(async () => {
  db = await testDb();
  cfg = loadConfig('allocation', 0);
  const ctx = { pool: db.pool, clock: new SystemClock(), log: createLogger('allocation-test', 'test', 'error'), cfg } as unknown as ServiceContext;
  const app = createHttpApp({ cfg, routes: routes(ctx), pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await db.drop();
});

const token = (role: Role, sub = `${role}-1`) => signToken({ sub, role }, cfg.jwtSecret);
async function call(method: string, path: string, o: { as?: Role | 'service' | 'none'; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.as === 'service') headers['x-service-token'] = cfg.serviceToken;
  else if (o.as !== 'none') headers.authorization = `Bearer ${token(o.as ?? 'controller')}`;
  const res = await fetch(base + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const A = (examId: string) => `/api/v1/exams/${examId}/allocation`;

describe('allocation HTTP API', () => {
  it('searches stored centre IDs, districts and addresses within the selected exam', async () => {
    const examId = newExamId();
    const anotherExam = newExamId();
    await createExam(db.pool, examId);
    await createExam(db.pool, anotherExam);
    const [first, second] = centres(2, 2, 20);
    const hall = { ...first!, centreId: 'C-014', name: 'Government Examination Centre', address: 'Lake Road' };
    await putCentres(db.pool, examId, [hall, { ...second!, centreId: 'C-140' }]);
    await putCentres(db.pool, anotherExam, [{ ...hall, centreId: 'C-015' }]);
    const find = (q: string, extra = '') => call('GET', `${A(examId)}/centres?limit=1&q=${encodeURIComponent(q)}${extra}`, { as: 'scanning_ops' });
    for (const q of ['c14', 'C-014', 'road Govt center tirupati']) {
      expect(await find(q)).toMatchObject({ status: 200, body: { items: [{ centreId: 'C-014', address: 'Lake Road' }] } });
    }
    expect((await find('C-015')).body.items).toEqual([]);
    expect((await find('lake road', '&district=D02')).body.items).toEqual([]);
    expect((await find('c14', '&status=CANCELLED')).body.items).toEqual([]);
  });

  it('authentication and roles: staff only, narrowest roles, masked view for the helpdesk', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    await putCentres(db.pool, examId, centres(2, 2, 10, 2, 1));
    expect((await call('GET', `${A(examId)}/centres`, { as: 'none' })).status).toBe(401);
    for (const role of ['candidate', 'finance', 'key_expert'] as Role[]) expect((await call('GET', `${A(examId)}/centres`, { as: role })).status, role).toBe(403);
    for (const role of ['controller', 'helpdesk', 'scanning_ops', 'admin'] as Role[]) expect((await call('GET', `${A(examId)}/centres`, { as: role })).status, role).toBe(200);
    expect((await call('GET', `${A(examId)}/summary`, { as: 'helpdesk' })).status).toBe(403);
    expect((await call('POST', `${A(examId)}/runs`, { as: 'helpdesk', body: { kind: 'FULL' } })).status).toBe(403);
    expect((await call('POST', `${A(examId)}/runs`, { as: 'candidate', body: { kind: 'FULL' } })).status).toBe(403);
    expect((await call('POST', `${A(examId)}/centres/generate`, { as: 'controller', body: {} })).status).toBe(403); // admin only
    expect((await call('GET', `/internal/exams/${examId}/invariants`, { as: 'controller' })).status).toBe(403); // service only
    expect((await call('GET', `/internal/exams/${examId}/invariants`, { as: 'service' })).status).toBe(200);
  });

  it('validates input precisely (zod) and reports business refusals with stable codes', async () => {
    const examId = newExamId();
    expect((await call('PUT', `${A(examId)}/centres`, { body: { centres: [] } })).status).toBe(400);
    expect((await call('PUT', `${A(examId)}/centres`, { body: { centres: [{ centreId: 'C-1', name: 'x', district: 'D01', seatsPerShift: 0 }] } })).body.error.code).toBe('VALIDATION');
    expect((await call('POST', `${A(examId)}/runs`, { body: { kind: 'WEIRD' } })).status).toBe(400);
    expect((await call('POST', `${A(examId)}/centres/generate`, { as: 'admin', body: { minSeats: 500, maxSeats: 100 } })).status).toBe(400);
    // exam.created has not arrived: too early (425), not a crash
    const early = await call('PUT', `${A(examId)}/centres`, { body: { centres: [{ centreId: 'C-001', name: 'A', district: 'D01', seatsPerShift: 10 }] } });
    expect(early).toMatchObject({ status: 425, body: { error: { code: 'EXAM_NOT_READY' } } });
    expect((await call('GET', `${A(examId)}/runs/not-a-run`)).status).toBe(404);
    expect((await call('POST', `${A(examId)}/centres/C-404/cancel`, { body: { reason: 'x' } })).status).toBe(404);
    expect((await call('POST', `${A(examId)}/centres/C-001/cancel`, { body: {} })).status).toBe(400);
  });

  it('POST /centres/generate with an empty body uses the documented defaults: 450 centres in 30 districts, 200-1,200 seats per shift', async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);
    const r = await call('POST', `${A(examId)}/centres/generate`, { as: 'admin', body: {} });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ centres: 450, districts: 30, created: 450, shifts: [1, 2, 3] });
    expect(r.body.seatsPerShift.min).toBeGreaterThanOrEqual(200);
    expect(r.body.seatsPerShift.max).toBeLessThanOrEqual(1200);
    expect(r.body.totalCapacity).toBe(r.body.totalSeatsPerShift * 3);
    const s = (await call('GET', `${A(examId)}/summary?centres=false`)).body;
    expect(s.totals).toMatchObject({ centres: 450, capacity: r.body.totalCapacity, assigned: 0 });
    expect(s.districts).toHaveLength(30);
  });

  it('end to end through HTTP: centres, run, poll, verify, no-op re-run, paging, digest, cancellation, invariants', { timeout: 120_000 }, async () => {
    const examId = newExamId();
    await createExam(db.pool, examId);

    // generate demo centres (admin), deterministic, idempotent
    const gen = await call('POST', `${A(examId)}/centres/generate`, { as: 'admin', body: { centres: 12, districts: 4, targetCandidates: 400, seed: 'http' } });
    expect(gen.status).toBe(200);
    expect(gen.body).toMatchObject({ centres: 12, created: 12, updated: 0, unchanged: 0 });
    expect(gen.body.totalCapacity).toBeGreaterThanOrEqual(Math.ceil(1.06 * 400) - 3);
    const again = await call('POST', `${A(examId)}/centres/generate`, { as: 'admin', body: { centres: 12, districts: 4, targetCandidates: 400, seed: 'http' } });
    expect(again.body).toMatchObject({ created: 0, updated: 0, unchanged: 12 });

    const list = await call('GET', `${A(examId)}/centres?district=D01`);
    expect(list.body.items.length).toBe(3);
    expect(list.body.items[0].shifts).toHaveLength(3);

    await putApplicants(db.pool, examId, applicants(250, 4, mulberry32(2), { groundRate: 0.03, scribeRate: 0.02 }));

    // POST /runs answers at once; a worker (here: runJob) executes it
    const post = await call('POST', `${A(examId)}/runs`, { body: { kind: 'FULL' } });
    expect(post.status).toBe(202);
    const runId = post.body.runId as string;
    expect((await call('GET', `${A(examId)}/runs/${runId}`)).body).toMatchObject({ state: 'QUEUED', kind: 'FULL', seed: 'ssrb' });
    await runJob(db.pool, deps, examId, runId);
    const done = (await call('GET', `${A(examId)}/runs/${runId}`)).body;
    expect(done).toMatchObject({ state: 'COMPLETED', outcome: 'APPLIED' });
    expect(done.stats).toMatchObject({ assigned: 250, unallocated: 0 });
    expect(done.inputDigest).toHaveLength(64);

    // verify replays the stored input snapshot and reproduces both digests
    const v = await call('POST', `${A(examId)}/runs/${runId}/verify`);
    expect(v.body).toMatchObject({ identical: true, source: 'snapshot', inputDigest: done.inputDigest, outputDigest: done.outputDigest, recomputedDigest: done.outputDigest });

    // re-run: UNCHANGED, digests equal, and it can be verified through the snapshot of the run with the same input
    const post2 = await call('POST', `${A(examId)}/runs`, { body: { kind: 'FULL' } });
    await runJob(db.pool, deps, examId, post2.body.runId);
    const second = (await call('GET', `${A(examId)}/runs/${post2.body.runId}`)).body;
    expect(second).toMatchObject({ state: 'COMPLETED', outcome: 'UNCHANGED', outputDigest: done.outputDigest });
    expect((await call('POST', `${A(examId)}/runs/${post2.body.runId}/verify`)).body).toMatchObject({ identical: true, source: 'snapshot' });
    expect((await call('GET', `${A(examId)}/runs`)).body.items.map((r: any) => r.runId)).toEqual([post2.body.runId, runId]);
    expect((await call('GET', `${A(examId)}/runs?kind=TOPUP`)).body.items).toEqual([]);

    // a different request (different seed) on top of existing seats is refused with a 409 recorded on the run
    const post3 = await call('POST', `${A(examId)}/runs`, { body: { kind: 'FULL', seed: 'other' } });
    await runJob(db.pool, deps, examId, post3.body.runId);
    expect((await call('GET', `${A(examId)}/runs/${post3.body.runId}`)).body).toMatchObject({ state: 'FAILED', outcome: 'REJECTED', error: { status: 409, code: 'ALLOCATION_WOULD_CHANGE' } });

    // paging through every assignment; the client-side digest equals the server's and the run's
    const all: any[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const page: { body: { items: any[]; nextCursor: string | null } } = await call('GET', `${A(examId)}/assignments?limit=50${cursor ? `&cursor=${cursor}` : ''}`);
      all.push(...page.body.items);
      cursor = page.body.nextCursor;
      if (!cursor) break;
    }
    expect(all).toHaveLength(250);
    const dig = (await call('GET', `${A(examId)}/assignments/digest`)).body;
    expect(dig).toEqual({ count: 250, digest: done.outputDigest });
    const mine = digestOf([...all].sort((a, b) => (a.candidateId < b.candidateId ? -1 : 1)).map((a) => [a.candidateId, a.centreId, a.shift, a.seatNo]));
    expect(mine).toBe(dig.digest);

    // filters and the helpdesk's masked view
    const one = all[17];
    expect((await call('GET', `${A(examId)}/assignments?candidateId=${one.candidateId}`)).body.items).toEqual([one]);
    expect((await call('GET', `${A(examId)}/assignments?centreId=${one.centreId}&shift=${one.shift}`)).body.items.every((a: any) => a.centreId === one.centreId && a.shift === one.shift)).toBe(true);
    const masked = (await call('GET', `${A(examId)}/assignments?rollNo=${one.rollNo}`, { as: 'helpdesk' })).body.items;
    expect(masked).toEqual([{ rollNo: one.rollNo, centreId: one.centreId, shift: one.shift, seatNo: one.seatNo }]);

    // cancellation: idempotent request, executed by a worker, provable "nobody else disturbed"
    const victim = one.centreId as string;
    const before = (await call('GET', `${A(examId)}/assignments/digest?excludeCentreId=${victim}`)).body;
    const c1 = await call('POST', `${A(examId)}/centres/${victim}/cancel`, { body: { reason: 'flood' } });
    const c2 = await call('POST', `${A(examId)}/centres/${victim}/cancel`, { body: { reason: 'flood again' } });
    expect(c1.status).toBe(202);
    expect(c2.body.operationId).toBe(c1.body.operationId);
    expect(c2.body.created).toBe(false);
    await runJob(db.pool, deps, examId, c1.body.operationId);
    const op = (await call('GET', `${A(examId)}/operations/${c1.body.operationId}`)).body;
    expect(op).toMatchObject({ state: 'COMPLETED', kind: 'CANCEL_MOVE', centreId: victim, unplaced: 0 });
    expect(op.moved).toBe(op.affected);
    expect((await call('GET', `${A(examId)}/assignments/digest?excludeRunId=${op.runId}`)).body).toEqual(before);
    expect((await call('GET', `${A(examId)}/assignments?centreId=${victim}`)).body.items).toEqual([]);
    expect((await call('GET', `${A(examId)}/centres?status=CANCELLED`)).body.items.map((c: any) => c.centreId)).toEqual([victim]);
    expect((await call('PUT', `${A(examId)}/centres`, { body: { centres: [{ centreId: victim, name: 'x', district: 'D01', seatsPerShift: 50 }] } })).body.error.code).toBe('CENTRE_CANCELLED');

    // the summary agrees with the tables
    const s = (await call('GET', `${A(examId)}/summary`)).body;
    expect(s.totals).toMatchObject({ centres: 12, cancelledCentres: 1, assigned: 250 });
    expect(s.applicants).toMatchObject({ active: 250, seated: 250, unseated: 0, unallocated: 0 });
    expect(s.districts.reduce((n: number, d: any) => n + d.assigned, 0)).toBe(250);
    expect(s.runs.latestFull.runId).toBe(runId);
    expect((await call('GET', `${A(examId)}/unallocated`)).body.items).toEqual([]);

    // capacity below what is assigned is refused through the API as well
    const busiest = (s.centres as any[]).filter((c) => c.status === 'ACTIVE').sort((a, b) => b.assigned - a.assigned)[0];
    const cur = (await call('GET', `${A(examId)}/centres?district=${busiest.district}`)).body.items.find((c: any) => c.centreId === busiest.centreId);
    const tooSmall = await call('PUT', `${A(examId)}/centres`, { body: { centres: [{ centreId: busiest.centreId, name: cur.name, district: cur.district, address: cur.address, seatsPerShift: 3, groundSeats: 1, scribeSlots: 1 }] } });
    expect(tooSmall).toMatchObject({ status: 409, body: { error: { code: 'CAPACITY_BELOW_ASSIGNED' } } });

    const inv = (await call('GET', `/internal/exams/${examId}/invariants`, { as: 'service' })).body;
    expect(inv.service).toBe('allocation');
    expect(inv.checks.every((c: any) => c.ok)).toBe(true);
  });
});
