import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Reply, callJson, created, createHttpApp, createTestDb, chaos, loadConfig, route, signToken } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';

/** Exercises the HTTP layer every service is built on: auth, validation, idempotency, trace ids, pause. */
describe('kernel http layer', () => {
  let db: TestDb;
  let server: Server;
  let callee: Server;
  let base: string;
  let executions = 0;
  const cfg = loadConfig('http-test', 0, { database: false });
  const token = (role: string, sub = 'u1') => signToken({ sub, role: role as never }, cfg.jwtSecret);

  beforeAll(async () => {
    db = await createTestDb('ledger');
    // a component this service calls: paused (503), or failing on its own (500)
    callee = http.createServer((req, res) => {
      const paused = req.url === '/paused';
      res.writeHead(paused ? 503 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: paused ? 'SERVICE_PAUSED' : 'INTERNAL', message: 'secret internal detail' } }));
    });
    callee.listen(0);
    await new Promise((r) => callee.once('listening', r));
    const calleeBase = `http://127.0.0.1:${(callee.address() as AddressInfo).port}`;
    const routes = [
      route({ method: 'get', path: '/t/public', summary: 'p', auth: 'public', handler: () => ({ ok: true }) }),
      route({ method: 'get', path: '/t/cacheable', summary: 'c', auth: 'public', handler: () => new Reply(200, { ok: true }, { 'cache-control': 'public, max-age=5' }) }),
      route({ method: 'get', path: '/t/db-timeout', summary: 'pool timeout', auth: 'public', handler: () => { throw new Error('Connection terminated due to connection timeout'); } }),
      route({ method: 'get', path: '/t/db-refused', summary: 'postgres not listening', auth: 'public', handler: () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', syscall: 'connect' }); } }),
      route({ method: 'get', path: '/t/db-starting', summary: 'postgres starting', auth: 'public', handler: () => { throw Object.assign(new Error('the database system is starting up'), { code: '57P03' }); } }),
      route({ method: 'get', path: '/t/db-real-bug', summary: 'bug', auth: 'public', handler: () => { throw new TypeError("Cannot read properties of undefined (reading 'x')"); } }),
      route({ method: 'get', path: '/t/up-refused', summary: 'callee gone', auth: 'public', handler: async () => (await callJson('http://127.0.0.1:1', '/x', { timeoutMs: 2000 })).body }),
      route({ method: 'get', path: '/t/up-paused', summary: 'callee paused', auth: 'public', handler: async () => (await callJson(calleeBase, '/paused')).body }),
      route({ method: 'get', path: '/t/up-broken', summary: 'callee fails on its own', auth: 'public', handler: async () => (await callJson(calleeBase, '/broken')).body }),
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
    callee.close();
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
    expect(res.status).toBe(400);
    expect(res.headers.get('x-trace-id')).toBe('trace-abc');
    expect(await res.json()).toMatchObject({
      error: { code: 'VALIDATION', details: [{ path: 'amount' }] },
      traceId: 'trace-abc',
    });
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

  it('every response is nosniff; whatever was asked with a bearer token is private and not stored unless the route chooses its own policy', async () => {
    const anonymous = await call('/t/public');
    expect(anonymous.headers.get('x-content-type-options')).toBe('nosniff');
    expect(anonymous.headers.get('cache-control')).toBeNull();
    const auth = { authorization: `Bearer ${token('finance')}` };
    expect((await call('/t/finance', { headers: auth })).headers.get('cache-control')).toBe('private, no-store');
    expect((await call('/t/finance', { headers: { authorization: 'Bearer garbage' } })).headers.get('cache-control')).toBe('private, no-store'); // a 401 is not cacheable either
    const own = await call('/t/cacheable', { headers: auth });
    expect(own.headers.get('cache-control')).toBe('public, max-age=5');
    expect(own.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('a paused process answers 503 to everything (it behaves like a stopped service) in the standard envelope, with a trace id and a retry hint', async () => {
    chaos.paused = true;
    try {
      const res = await call('/t/public', { headers: { 'x-trace-id': 'trace-paused' } });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('2');
      expect(await res.json()).toMatchObject({ error: { code: 'SERVICE_PAUSED', retryable: true }, traceId: 'trace-paused' });
      expect((await call('/healthz')).status).toBe(503);
    } finally {
      chaos.paused = false;
    }
    expect((await call('/t/public')).status).toBe(200);
  });

  it('a database that is overloaded or gone is 503 BUSY with Retry-After, never a 500, and says nothing about the connection', async () => {
    for (const path of ['/t/db-timeout', '/t/db-refused', '/t/db-starting']) {
      const res = await call(path, { headers: { 'x-trace-id': 'trace-db' } });
      expect(res.status, path).toBe(503);
      expect(res.headers.get('retry-after')).toBe('2');
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ error: { code: 'BUSY', retryable: true }, traceId: 'trace-db' });
      expect(text).not.toMatch(/postgres|127\.0\.0\.1|5432|timeout|ECONN/i);
    }
    expect((await call('/t/db-real-bug')).status).toBe(500); // a genuine bug in a handler is still an internal error
  });

  it('a component this one calls that is gone or paused is 503 UPSTREAM_UNAVAILABLE with Retry-After, never a 500; a callee that fails on its own stays an error', async () => {
    for (const path of ['/t/up-refused', '/t/up-paused']) {
      const res = await call(path, { headers: { 'x-trace-id': 'trace-up' } });
      expect(res.status, path).toBe(503);
      expect(res.headers.get('retry-after')).toBe('2');
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ error: { code: 'UPSTREAM_UNAVAILABLE', retryable: true }, traceId: 'trace-up' });
      expect(text).not.toMatch(/127\.0\.0\.1|ECONN|fetch failed|SERVICE_PAUSED|secret internal detail/i);
    }
    expect((await call('/t/up-broken')).status).toBe(500);
  });
});
