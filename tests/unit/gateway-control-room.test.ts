import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signToken } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';
import { mountEdge } from '../../services/gateway/edge';
import { mountSimProxy, opsRoutes } from '../../services/gateway/ops';

const ctx = { cfg: { demoMode: false, chaosEnabled: false, serviceToken: 'internal', jwtSecret: 'isolated-test-secret' } } as ServiceContext;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('control room operational boundaries', () => {
  it('keeps clock changes and fault injection disabled before touching dependencies', async () => {
    const routes = opsRoutes(ctx);
    for (const [path, code] of [['/api/v1/ops/clock', 'DEMO_DISABLED'], ['/api/v1/ops/chaos/:target/:action', 'CHAOS_DISABLED']]) {
      const route = routes.find((r) => r.method === 'post' && r.path === path)!;
      expect(route.auth).toEqual(['admin']);
      await expect(route.handler({} as never)).rejects.toMatchObject({ status: 404, code });
    }
  });

  it('keeps the simulator proxy closed even to an administrator when test mode is disabled', async () => {
    const app = express();
    mountSimProxy(app, ctx);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/ops/sim/scan-hub/_stats`;
      const call = (role: 'admin' | 'controller') => fetch(url, { headers: { authorization: `Bearer ${signToken({ sub: 'test-user', role }, ctx.cfg.jwtSecret)}` } });
      expect((await fetch(url)).status).toBe(401);
      expect((await call('controller')).status).toBe(403);
      const admin = await call('admin');
      expect(admin.status).toBe(404);
      expect(await admin.json()).toMatchObject({ error: { code: 'DEMO_DISABLED' } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps test identity routes closed at the edge when the upstream may allow them', async () => {
    const app = express();
    const log = { info: vi.fn(), warn: vi.fn() };
    mountEdge(app, { ...ctx, log } as unknown as ServiceContext);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/auth`;
      const requests = [
        fetch(`${base}/demo-accounts`),
        fetch(`${base}/demo-accounts/?format=json`),
        fetch(`${base}/mint`, { method: 'POST' }),
      ];
      for (const response of await Promise.all(requests)) {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: { code: 'DEMO_DISABLED' } });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports readiness and pauses independently and checks a combined service and worker only once', async () => {
    vi.stubEnv('SERVICE_HOST_MODE', 'localhost');
    const probe = vi.fn(async (input: string) => {
      const { port, pathname } = new URL(input);
      if (port === '8103') return Response.json({ status: 'paused' }, { status: 503 });
      if (pathname === '/readyz' && port === '8105') return Response.json({ status: 'not-ready' }, { status: 503 });
      return Response.json({ status: pathname === '/healthz' ? 'ok' : 'ready', instance: 'local-instance', role: 'all' });
    });
    vi.stubGlobal('fetch', probe);
    const endpoint = opsRoutes(ctx).find((r) => r.path === '/api/v1/ops/services')!;
    const reading = await endpoint.handler({} as never);
    expect(reading).toMatchObject({ services: expect.arrayContaining([
      expect.objectContaining({ name: 'payments', ok: false, status: 'paused' }),
      expect.objectContaining({ name: 'admitcards', ok: true, readiness: 'not-ready' }),
      expect.objectContaining({ name: 'cards-worker', hostedBy: 'admitcards', readiness: 'not-ready' }),
      expect.objectContaining({ name: 'scanning', ok: true, readiness: 'ready' }),
    ]) });
    expect(probe.mock.calls.filter(([url]) => url.includes(':8105/'))).toHaveLength(2);
  });

  it('preserves other integrity results when one endpoint is missing and another returns incomplete data', async () => {
    vi.stubEnv('SERVICE_HOST_MODE', 'localhost');
    vi.stubGlobal('fetch', async (input: string) => {
      const { port } = new URL(input);
      if (port === '8101') return Response.json({}, { status: 404 });
      if (port === '8102') return Response.json({ checks: null });
      return Response.json({ checks: [{ id: 'X-1', name: 'Example check', ok: true }] });
    });
    const route = opsRoutes(ctx).find((r) => r.path === '/api/v1/ops/invariants')!;
    const result = await route.handler({ query: { examId: 'isolated-test' } } as never);
    expect(result).toMatchObject({
      ok: false, checked: 11, unreachable: ['applications'],
      services: expect.arrayContaining([
        expect.objectContaining({ service: 'identity', status: 'no-endpoint' }),
        expect.objectContaining({ service: 'applications', status: 'unreachable' }),
      ]),
    });
  });
});
