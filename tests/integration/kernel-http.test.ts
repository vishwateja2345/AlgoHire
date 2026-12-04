import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { created, createHttpApp, createTestDb, chaos, loadConfig, route, signToken } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';

/** Exercises the HTTP layer every service is built on: auth, validation, idempotency, trace ids, pause. */
describe('kernel http layer', () => {
  let db: TestDb;
  let server: Server;
  let base: string;
  let executions = 0;
  const cfg = loadConfig('http-test', 0, { database: false });
  const token = (role: string, sub = 'u1') => signToken({ sub, role: role as never }, cfg.jwtSecret);

  beforeAll(async () => {
    db = await createTestDb('ledger');
    const routes = [
      route({ method: 'get', path: '/t/public', summary: 'p', auth: 'public', handler: () => ({ ok: true }) }),
      route({ method: 'get', path: '/t/finance', summary: 'f', auth: ['finance'], handler: (c) => ({ who: c.principal?.role }) }),
      route({ method: 'get', path: '/t/internal', summary: 'i', auth: 'service', handler: () => ({ internal: true }) }),
      route({
        method: 'post',
        path: '/t/pay/:examId',
        summary: 'idempotent create',
        auth: ['candidate'],
        idempotent: true,
        params: z.object({ examId: z.string() }),
        body: z.object({ amount: z.number().int().positive() }),
        handler: async (c) => {
          executions++;
          await new Promise((r) => setTimeout(r, 80));
          return created({ id: `pay-${executions}`, amount: (c.body as { amount: number }).amount });
        },
      }),
    ];
    const app = createHttpApp({ cfg, routes, pool: db.pool, serveApi: true, ready: async () => ({}), mountInfra: () => undefined });
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await db.drop();
  });

  const call = (path: string, init: RequestInit = {}) => fetch(base + path, init);

  it('enforces authentication and roles; admin passes role checks, internal routes need the service token', async () => {
    expect((await call('/t/public')).status).toBe(200);
    expect((await call('/t/finance')).status).toBe(401);
    expect((await call('/t/finance', { headers: { authorization: `Bearer ${token('candidate')}` } })).status).toBe(403);
    expect((await call('/t/finance', { headers: { authorization: `Bearer ${token('finance')}` } })).status).toBe(200);
    expect((await call('/t/finance', { headers: { authorization: `Bearer ${token('admin')}` } })).status).toBe(200);
    expect((await call('/t/finance', { headers: { authorization: 'Bearer garbage' } })).status).toBe(401);
    expect((await call('/t/internal', { headers: { authorization: `Bearer ${token('admin')}` } })).status).toBe(403); // internal routes need the service token, not a user token
    expect((await call('/t/internal')).status).toBe(401);
    expect((await call('/t/internal', { headers: { 'x-service-token': cfg.serviceToken } })).status).toBe(200);
    expect((await call('/t/internal', { headers: { 'x-service-token': 'wrong' } })).status).toBe(401);
  });

  it('validates input and answers with a structured error that carries the trace id', async () => {
    const res = await call('/t/pay/e1', { method: 'POST', headers: { authorization: `Bearer ${token('candidate')}`, 'content-type': 'application/json', 'idempotency-key': 'k-bad', 'x-trace-id': 'trace-abc' }, body: JSON.stringify({ amount: -5 }) });
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error.code).toBe('VALIDATION');
    expect(body.error.details[0].path).toBe('amount');
    expect(res.headers.get('x-trace-id')).toBe('trace-abc');
    expect(body.traceId).toBe('trace-abc');
  });

  it('Idempotency-Key: executes once, replays the stored response, rejects a different payload', async () => {
    executions = 0;
    const post = (key: string | null, amount: number) =>
      call('/t/pay/e1', { method: 'POST', headers: { authorization: `Bearer ${token('candidate')}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify({ amount }) });
    expect((await post(null, 500)).status).toBe(400); // key is mandatory on this route
    const first = await post('key-1', 500);
    expect(first.status).toBe(201);
    const second = await post('key-1', 500);
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replay')).toBe('true');
    expect(await second.json()).toEqual(await first.json());
    expect(executions).toBe(1);
    expect((await post('key-1', 999)).status).toBe(422); // same key, different request
  });

  it('Idempotency-Key: 10 concurrent identical requests run the handler exactly once', async () => {
    executions = 0;
    const post = () => call('/t/pay/e2', { method: 'POST', headers: { authorization: `Bearer ${token('candidate', 'u9')}`, 'content-type': 'application/json', 'idempotency-key': 'race-key' }, body: JSON.stringify({ amount: 500 }) });
    const results = await Promise.all(Array.from({ length: 10 }, post));
    expect(executions).toBe(1);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true); // others either replay or are told to retry
  });

  it('a paused process answers 503 to everything (it behaves like a stopped service)', async () => {
    chaos.paused = true;
    try {
      expect((await call('/t/public')).status).toBe(503);
      expect((await call('/healthz')).status).toBe(503);
    } finally {
      chaos.paused = false;
    }
    expect((await call('/t/public')).status).toBe(200);
  });
});
