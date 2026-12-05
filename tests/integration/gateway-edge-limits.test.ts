import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, createRedis, loadConfig, signToken } from '@ph/kernel';
import type { Redis, ServiceContext } from '@ph/kernel';
import { APP_CSP, mountEdge } from '../../services/gateway/edge';

/**
 * The edge counts a signed-in account against its own budget and everybody else against their address. A fake upstream answers 200 so
 * only the edge's decision is visible. The client address comes from X-Forwarded-For behind one trusted hop, and every test uses an
 * address and accounts of its own: the counters live in the shared Redis, which a running stack uses too.
 */
let redis: Redis;
let upstream: Server;
let edge: Server;
let base: string;
let distDir: string;
const cfg = loadConfig('gateway', 0, { database: false });

beforeAll(async () => {
  distDir = mkdtempSync(path.join(tmpdir(), 'ph-edge-'));
  writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>app</title>');
  process.env.WEB_DIST = distDir;
  process.env.TRUSTED_PROXY_HOPS = '1';
  process.env.RATE_LIMIT_PER_MIN = '4';
  process.env.RATE_LIMIT_ACCOUNT_PER_MIN = '6';
  process.env.RATE_LIMIT_MACHINE_PER_MIN = '30';
  upstream = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  process.env.SERVICE_URL_LOOKUP = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  redis = createRedis(process.env.REDIS_URL ?? 'redis://localhost:6379', 'gateway-edge-test');
  redis.on('error', () => undefined);
  const app = express();
  app.set('trust proxy', true); // as the kernel's HTTP app does: req.ip is the address the edge selected from X-Forwarded-For
  mountEdge(app, { cfg, log: createLogger('gateway-edge-test', 'test', 'error'), redis } as unknown as ServiceContext);
  edge = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(edge.address() as AddressInfo).port}`;
});

afterAll(async () => {
  edge.close();
  upstream.close();
  redis.disconnect();
  for (const k of ['TRUSTED_PROXY_HOPS', 'RATE_LIMIT_PER_MIN', 'RATE_LIMIT_ACCOUNT_PER_MIN', 'RATE_LIMIT_MACHINE_PER_MIN', 'SERVICE_URL_LOOKUP', 'WEB_DIST']) delete process.env[k];
  rmSync(distDir, { recursive: true, force: true });
});

const address = () => `10.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`;
const token = (role: 'candidate' | 'hub' | 'service', sub: string = randomUUID(), secret: string = cfg.jwtSecret) => signToken({ sub, role }, secret);
const get = (ip: string, bearer?: string) => fetch(`${base}/api/v1/verify/abc`, { headers: { 'x-forwarded-for': ip, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } });
const statuses = async (n: number, ip: string, bearer?: string): Promise<number[]> => {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await get(ip, bearer)).status);
  return out;
};

describe('gateway edge: who is counted', () => {
  it('a caller that is not signed in is limited per address, with the minute to wait in Retry-After', async () => {
    const ip = address();
    expect(await statuses(6, ip)).toEqual([200, 200, 200, 200, 429, 429]);
    const refused = await get(ip);
    expect(refused.status).toBe(429);
    const wait = Number(refused.headers.get('retry-after'));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
    const body = (await refused.json()) as { error: Record<string, unknown> };
    expect(body.error).toMatchObject({ code: 'RATE_LIMITED', message: 'too many requests from this address', retryable: true });
    expect(await statuses(2, address())).toEqual([200, 200]); // another address is unaffected
  });

  it('signed-in accounts behind one address each get a budget of their own, and a flood from the address does not take it away', async () => {
    const ip = address();
    expect(await statuses(6, ip)).toContain(429); // the address is exhausted for anybody not signed in
    const [a, b] = [token('candidate'), token('candidate')];
    expect(await statuses(6, ip, a)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(await statuses(6, ip, b)).toEqual([200, 200, 200, 200, 200, 200]);
    const over = await get(ip, a);
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { message: string } }).error.message).toBe('too many requests from this account');
    expect((await get(ip, b)).status).toBe(429); // an account is limited too, just not by its neighbours
  });

  it('a scan hub or service account has the larger machine budget', async () => {
    const ip = address();
    const hub = token('hub', `hub-${randomUUID()}`);
    expect((await statuses(30, ip, hub)).every((s) => s === 200)).toBe(true);
    expect((await get(ip, hub)).status).toBe(429);
    const service = token('service');
    expect((await statuses(12, ip, service)).every((s) => s === 200)).toBe(true);
  });

  it('a token that does not verify buys nothing: it counts against the address like no token at all', async () => {
    const ip = address();
    const forged = token('hub', 'hub-H01', 'not-the-secret-of-this-platform');
    expect(await statuses(6, ip, forged)).toEqual([200, 200, 200, 200, 429, 429]);
    expect(await statuses(6, address(), 'garbage')).toEqual([200, 200, 200, 200, 429, 429]);
  });
});

describe('gateway edge: browser protections', () => {
  it('the app shell carries a content security policy that allows only its own origin, and API answers do not carry the strict one', async () => {
    const shell = await fetch(`${base}/portal/admit-card`);
    expect(shell.status).toBe(200);
    expect(shell.headers.get('content-security-policy')).toBe(APP_CSP);
    expect(APP_CSP).toContain("script-src 'self'");
    expect(APP_CSP).toContain("object-src 'none'");
    expect(APP_CSP).toContain("frame-ancestors 'none'");
    expect(APP_CSP).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline|\*/);
    // a PDF or JSON response keeps only the framing rule: a strict policy there can stop the browser's own PDF viewer
    const api = await get(address());
    expect(api.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    for (const [h, v] of [['x-frame-options', 'DENY'], ['referrer-policy', 'strict-origin-when-cross-origin'], ['permissions-policy', 'camera=(self), microphone=(), geolocation=(), payment=()']]) expect(shell.headers.get(h as string)).toBe(v);
  });
});
