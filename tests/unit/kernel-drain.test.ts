import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, request } from 'node:http';
import { describe, expect, it } from 'vitest';
import { drainServer } from '@ph/kernel';

const listen = (server: Server): Promise<number> => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const get = (port: number, path: string, agent?: Agent): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });

describe('draining an HTTP server before a restart', () => {
  it('lets a request in flight finish, then closes', async () => {
    const server = createServer((req, res) => setTimeout(() => res.end('done'), 300));
    const port = await listen(server);
    const inFlight = get(port, '/slow');
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    await drainServer(server, 5_000);
    expect(await inFlight).toEqual({ status: 200, body: 'done' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(server.listening).toBe(false);
  });

  it('closes idle keep-alive connections instead of waiting for them', async () => {
    const server = createServer((_req, res) => res.end('ok'));
    const port = await listen(server);
    const agent = new Agent({ keepAlive: true });
    expect((await get(port, '/', agent)).body).toBe('ok');
    const t0 = Date.now();
    await drainServer(server, 5_000);
    expect(Date.now() - t0).toBeLessThan(1_000);
    agent.destroy();
  });

  it('gives up on a request that never finishes after the time limit', async () => {
    const server = createServer(() => undefined);
    const port = await listen(server);
    const stuck = get(port, '/never').catch(() => 'closed');
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    await drainServer(server, 400);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(await stuck).toBe('closed');
  });

  it('is a no-op for a server that is not listening', async () => {
    await expect(drainServer(createServer(), 100)).resolves.toBeUndefined();
  });
});
