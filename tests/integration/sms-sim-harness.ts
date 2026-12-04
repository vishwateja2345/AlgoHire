import express from 'express';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { RedisClock, createHttpApp, createRedis, loadConfig, sleep } from '@ph/kernel';
import type { Redis } from '@ph/kernel';
import { createVendorSim } from '../../libs/sim/vendor-sim';
import type { Control, VendorSim } from '../../libs/sim/vendor-sim';
import { verifySignature } from '../../services/notifications/routes';

/** In-process vendor simulators on random ports with private Redis keys: tests never touch a running sim or each other. */
export const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
export const SMS_DEFAULTS: Control = {
  dropRate: 0.02,
  failReceiptRate: 0,
  rateLimitPerSec: 100,
  outage: false,
  timeoutAfterAcceptCount: 0,
  failNextCount: 0,
  failStatus: 503,
  latencyMs: 0,
  dlrDelayMs: 50,
  dlrDelayJitterMs: 100,
  dlrEnabled: true,
  seed: 'sms-sim',
  costPerMessagePaise: 18,
};

export interface Started {
  sim: VendorSim;
  url: string;
  close: () => Promise<void>;
  call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; headers: Headers }>;
  send: (ref: string, to?: string, text?: string, extra?: Record<string, unknown>) => Promise<{ status: number; body: any; headers: Headers }>;
}

let redis: Redis | undefined;
let clock: RedisClock | undefined;
const closers: Array<() => Promise<void>> = [];

export async function initSimEnv(): Promise<{ redis: Redis; clock: RedisClock }> {
  if (!redis) {
    redis = createRedis(REDIS);
    clock = new RedisClock(redis);
    await clock.start();
  }
  return { redis, clock: clock! };
}

export async function closeSimEnv(): Promise<void> {
  for (const c of closers.splice(0)) await c().catch(() => undefined);
  await clock?.stop();
  redis?.disconnect();
  redis = undefined;
  clock = undefined;
}

export async function startSim(
  overrides: Partial<Control> = {},
  opts: { name?: 'sms' | 'whatsapp'; hangMs?: number; engineDefaultWebhook?: boolean } = {},
): Promise<Started> {
  const { redis: r, clock: c } = await initSimEnv();
  const cfg = loadConfig('sms-vendor', 0, { database: false });
  const sim = createVendorSim(r, c, { webhookSecret: cfg.webhookSecret }, {
    name: opts.name ?? 'sms',
    label: 'test vendor',
    webhookEnv: 'TEST_UNUSED_WEBHOOK',
    ...(opts.engineDefaultWebhook ? {} : { defaultWebhook: 'http://127.0.0.1:1/never' }),
    defaults: { ...SMS_DEFAULTS, ...overrides },
    prefix: `simtest:${randomUUID().slice(0, 8)}`,
    hangMs: opts.hangMs ?? 400,
    pumpMs: 20,
  });
  const app = createHttpApp({ cfg, routes: sim.routes, pool: null, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  sim.startPump();
  const close = async () => {
    sim.stop();
    server.closeAllConnections();
    await new Promise((res) => server.close(res));
    let cursor = '0';
    do {
      const [next, keys] = await r.scan(cursor, 'MATCH', `${sim.prefix}:*`, 'COUNT', 500);
      cursor = next;
      if (keys.length) await r.unlink(...keys);
    } while (cursor !== '0');
  };
  closers.push(close);
  const call: Started['call'] = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  return { sim, url, close, call, send: (ref, to = '9000000001', text = `hello ${ref}`, extra = {}) => call('POST', '/v1/messages', { to, text, clientRef: ref, ...extra }) };
}

/** A platform webhook stand-in that verifies the signature like the real endpoint does (at /hook and at the real webhook paths). */
export async function startReceiver(secret: string) {
  const got: Array<{ body: any; signed: boolean; path: string }> = [];
  const app = express();
  app.post(['/hook', '/api/v1/webhooks/sms', '/api/v1/webhooks/whatsapp'], express.raw({ type: () => true }), (req, res) => {
    const signed = verifySignature(req.body as Buffer, req.header('x-vendor-signature'), secret);
    got.push({ body: JSON.parse((req.body as Buffer).toString()), signed, path: req.path });
    res.json({ ok: true });
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((res) => server.close(res));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { got, base, url: `${base}/hook` };
}

export const until = async (cond: () => boolean | Promise<boolean>, ms = 8000, step = 25) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await sleep(step);
  }
  throw new Error('condition not met in time');
};
