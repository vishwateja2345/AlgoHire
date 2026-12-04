import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { loadConfig, setExamClock, sleep } from '@ph/kernel';
import { closeSimEnv, initSimEnv, startReceiver, startSim, until } from './sms-sim-harness';

let redis: Awaited<ReturnType<typeof initSimEnv>>['redis'];

beforeAll(async () => {
  redis = (await initSimEnv()).redis;
});
afterAll(closeSimEnv);

describe('SMS vendor simulator', () => {
  it('accepts a message with 202 {id}; the same clientRef returns the same id and is delivered once', async () => {
    const s = await startSim({ dropRate: 0 });
    const a = await s.send('ref-1', '9111111111', 'result text');
    expect(a.status).toBe(202);
    expect(a.body.id).toMatch(/^sms_/);
    const b = await s.send('ref-1', '9111111111', 'result text');
    expect(b.status).toBe(202);
    expect(b.body.id).toBe(a.body.id);
    const stats = (await s.call('GET', '/_stats')).body;
    expect(stats).toMatchObject({ accepted: 1, delivered: 1, duplicateRequests: 1, dropped: 0, duplicatesByRecipientAndKey: 0 });
    const d = (await s.call('GET', '/_delivered/9111111111')).body;
    expect(d.messages).toHaveLength(1);
    expect(d.messages[0].clientRef).toBe('ref-1');
  });

  it('enforces the per-second cap: over the cap -> 429 with Retry-After and the message is NOT accepted', async () => {
    const s = await startSim({ dropRate: 0, rateLimitPerSec: 20 });
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => s.send(`cap-${i}`, `9200000${String(i).padStart(3, '0')}`)));
    const ok = results.filter((r) => r.status === 202).length;
    const limited = results.filter((r) => r.status === 429);
    expect(ok).toBeGreaterThanOrEqual(20);
    expect(ok).toBeLessThan(60);
    expect(limited.length).toBe(60 - ok);
    for (const r of limited) {
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(Number(r.headers.get('retry-after-ms'))).toBeGreaterThan(0);
    }
    const stats = (await s.call('GET', '/_stats')).body;
    expect(stats.accepted).toBe(ok);
    expect(stats.rejected429).toBe(limited.length);
    expect(stats.perSecondMax).toBeLessThanOrEqual(20);
    // a rejected message is genuinely not accepted: retrying it later is safe and delivers it exactly once
    const refused = results.findIndex((r) => r.status === 429);
    await sleep(1100);
    expect((await s.send(`cap-${refused}`, `9200000${String(refused).padStart(3, '0')}`)).status).toBe(202);
    expect((await s.call('GET', `/_delivered/9200000${String(refused).padStart(3, '0')}`)).body.messages).toHaveLength(1);
  });

  it('never accepts more than the cap in ANY 1-second window, even when hammered across a second boundary', async () => {
    const s = await startSim({ dropRate: 0, rateLimitPerSec: 25 });
    const t0 = Date.now();
    let n = 0;
    while (Date.now() - t0 < 2300) {
      await Promise.all(Array.from({ length: 10 }, () => s.send(`win-${n++}`, `9210${String(n).padStart(6, '0')}`)));
    }
    const stats = (await s.call('GET', '/_stats')).body;
    expect(stats.perSecondMax).toBeLessThanOrEqual(25);
    expect(stats.rejected429).toBeGreaterThan(0);
    expect(stats.accepted).toBeLessThanOrEqual(25 * 3 + 1);
  });

  it('silently drops a deterministic ~2%: still 202, never delivered, never a receipt; the same set drops on every run', async () => {
    const N = 1500;
    const refs = Array.from({ length: N }, (_, i) => `drop-${i}`);
    const run = async () => {
      const s = await startSim({ rateLimitPerSec: 0, dropRate: 0.02, dlrEnabled: false });
      for (let i = 0; i < N; i += 100) await Promise.all(refs.slice(i, i + 100).map((r, j) => s.send(r, `93${String(i + j).padStart(8, '0')}`)));
      const stats = (await s.call('GET', '/_stats')).body;
      const delivered = new Set<string>();
      let cursor: string | null = '0';
      while (cursor !== null) {
        const page: any = (await s.call('GET', `/_report?limit=500&cursor=${cursor}`)).body;
        for (const it of page.items) for (const m of it.messages) delivered.add(m.clientRef);
        cursor = page.nextCursor;
      }
      return { stats, delivered };
    };
    const a = await run();
    expect(a.stats.accepted).toBe(N);
    expect(a.stats.dropped / N).toBeGreaterThan(0.008);
    expect(a.stats.dropped / N).toBeLessThan(0.04);
    expect(a.stats.delivered + a.stats.dropped).toBe(N);
    expect(a.delivered.size).toBe(a.stats.delivered);
    const b = await run(); // fresh sim, same seed, same refs
    expect([...b.delivered].sort()).toEqual([...a.delivered].sort());
  });

  it('posts signed delivery receipts to the callback for delivered messages only; dropped messages never produce one', async () => {
    const secret = loadConfig('x', 0, { database: false }).webhookSecret;
    const rx = await startReceiver(secret);
    const s = await startSim({ dropRate: 0.25, rateLimitPerSec: 0 });
    const N = 120;
    for (let i = 0; i < N; i++) await s.send(`dlr-${i}`, `9400000${String(i).padStart(3, '0')}`, `t${i}`, { callbackUrl: rx.url });
    const stats0 = (await s.call('GET', '/_stats')).body;
    expect(stats0.dropped).toBeGreaterThan(0);
    await until(() => rx.got.length >= stats0.delivered);
    await sleep(300);
    expect(rx.got).toHaveLength(stats0.delivered);
    expect(rx.got.every((g) => g.signed)).toBe(true);
    for (const g of rx.got) expect(g.body).toMatchObject({ status: 'DELIVERED', clientRef: expect.stringMatching(/^dlr-/), messageId: expect.stringMatching(/^sms_/) });
    const delivered = new Set((await s.call('GET', '/_report?limit=1000')).body.items.flatMap((i: any) => i.messages.map((m: any) => m.clientRef)));
    expect(new Set(rx.got.map((g) => g.body.clientRef))).toEqual(delivered);
    expect((await s.call('GET', '/_stats')).body.dlrAcked).toBe(stats0.delivered);
  });

  it.each(['sms', 'whatsapp'] as const)(
    '%s: without a callbackUrl the receipt goes to the notifications webhook resolved like every other service URL, never a hard-coded compose host name',
    async (name) => {
      const secret = loadConfig('x', 0, { database: false }).webhookSecret;
      const rx = await startReceiver(secret);
      const before = process.env.SERVICE_URL_NOTIFICATIONS;
      process.env.SERVICE_URL_NOTIFICATIONS = rx.base;
      try {
        const s = await startSim({ dropRate: 0, rateLimitPerSec: 0, dlrDelayMs: 10, dlrDelayJitterMs: 10 }, { name, engineDefaultWebhook: true });
        await s.send(`dflt-${name}`, '9600000001');
        await until(() => rx.got.length === 1);
        expect(rx.got[0]).toMatchObject({ signed: true, path: `/api/v1/webhooks/${name}`, body: { clientRef: `dflt-${name}`, status: 'DELIVERED' } });
      } finally {
        if (before === undefined) delete process.env.SERVICE_URL_NOTIFICATIONS;
        else process.env.SERVICE_URL_NOTIFICATIONS = before;
      }
    },
  );

  it('receipt timing follows the EXAM clock when the message carries an examId', async () => {
    const secret = loadConfig('x', 0, { database: false }).webhookSecret;
    const rx = await startReceiver(secret);
    const examId = `simclock-${randomUUID().slice(0, 6)}`;
    const s = await startSim({ dropRate: 0, rateLimitPerSec: 0, dlrDelayMs: 600_000, dlrDelayJitterMs: 0 });
    try {
      await s.send('clk-1', '9500000001', 'x', { callbackUrl: rx.url, examId });
      await s.send('clk-2', '9500000002', 'x', { callbackUrl: rx.url }); // real time: 10 minutes away
      await sleep(400);
      expect(rx.got).toHaveLength(0);
      await setExamClock(redis, examId, { advanceMs: 601_000 });
      await until(() => rx.got.length === 1);
      expect(rx.got[0]!.body.clientRef).toBe('clk-1');
      await sleep(300);
      expect(rx.got).toHaveLength(1); // the real-time one is still pending
    } finally {
      await setExamClock(redis, examId, { reset: true });
    }
  });

  it('fault injection: outage (503), failNextCount, accept-then-hang, latency; reset clears everything', async () => {
    const s = await startSim({ dropRate: 0, rateLimitPerSec: 0 }, { hangMs: 500 });
    expect((await s.call('PUT', '/_control', { outage: true })).body.outage).toBe(true);
    const down = await s.send('o-1');
    expect(down.status).toBe(503);
    expect(Number(down.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    await s.call('PUT', '/_control', { outage: false, failNextCount: 2, failStatus: 500 });
    expect((await s.send('f-1')).status).toBe(500);
    expect((await s.send('f-2')).status).toBe(500);
    expect((await s.send('f-3')).status).toBe(202);
    // accept then hang: the message is accepted and delivered immediately, the response only arrives later
    await s.call('PUT', '/_control', { timeoutAfterAcceptCount: 1 });
    const t0 = Date.now();
    const slow = s.send('h-1', '9600000001');
    await sleep(150);
    expect((await s.call('GET', '/_delivered/9600000001')).body.messages).toHaveLength(1);
    expect((await slow).status).toBe(202);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
    const t1 = Date.now();
    await s.send('h-2'); // only ONE request hung
    expect(Date.now() - t1).toBeLessThan(300);
    await s.call('PUT', '/_control', { latencyMs: 200 });
    const t2 = Date.now();
    await s.send('lat-1');
    expect(Date.now() - t2).toBeGreaterThanOrEqual(190);
    const stats = (await s.call('GET', '/_stats')).body;
    expect(stats.rejected503).toBe(1);
    expect(stats.failedNext).toBe(2);
    await s.call('POST', '/_reset', {});
    expect((await s.call('GET', '/_stats')).body).toMatchObject({ accepted: 0, delivered: 0, rejected503: 0 });
    expect((await s.call('GET', '/_control')).body.latencyMs).toBe(0); // control back to defaults
  });

  it('ground truth catches a duplicate SMS (same recipient, same text, different clientRef)', async () => {
    const s = await startSim({ dropRate: 0, rateLimitPerSec: 0 });
    await s.send('d-1', '9700000001', 'Your result is out');
    await s.send('d-2', '9700000001', 'Your result is out');
    await s.send('d-3', '9700000001', 'A different message');
    const stats = (await s.call('GET', '/_stats')).body;
    expect(stats.duplicatesByRecipientAndKey).toBe(1);
    expect((await s.call('GET', '/_delivered/9700000001')).body.messages).toHaveLength(3);
  });

  it('rejects malformed requests with 400', async () => {
    const s = await startSim();
    expect((await s.call('POST', '/v1/messages', { to: '1' })).status).toBe(400);
    expect((await s.call('PUT', '/_control', { dropRate: 7 })).status).toBe(400);
  });

  it('is fast: thousands of requests/second accepted when under the cap (floor asserted here; the separate-process benchmark is in the report)', async () => {
    const s = await startSim({ dropRate: 0.02, rateLimitPerSec: 0, dlrEnabled: false });
    const N = 6000;
    const conc = 64;
    let next = 0;
    let ok = 0;
    const t0 = Date.now();
    await Promise.all(
      Array.from({ length: conc }, async () => {
        for (;;) {
          const i = next++;
          if (i >= N) return;
          const r = await s.send(`perf-${i}`, `98${String(i).padStart(8, '0')}`);
          if (r.status === 202) ok++;
        }
      }),
    );
    const rps = (ok * 1000) / (Date.now() - t0);
    console.log(`sms-sim throughput: ${Math.round(rps)} accepted req/s (in-process client + server)`);
    expect(ok).toBe(N);
    expect(rps).toBeGreaterThan(300); // pathology detector only (client and server share one process on a busy box); the benchmark is the separate-process run in the report
  });
});

describe('WhatsApp vendor simulator (same core, different defaults)', () => {
  it('is configured 99.9% reliable, 500/s, receipts 3-20 s late, with a cost counter', async () => {
    const s = await startSim({ dropRate: 0.001, rateLimitPerSec: 500, dlrDelayMs: 3000, dlrDelayJitterMs: 17000, costPerMessagePaise: 55, dlrEnabled: false }, { name: 'whatsapp' });
    const c = (await s.call('GET', '/_control')).body;
    expect(c).toMatchObject({ dropRate: 0.001, rateLimitPerSec: 500, dlrDelayMs: 3000, dlrDelayJitterMs: 17000 });
    for (let i = 0; i < 3; i++) await s.send(`wa-${i}`, `9800000${i}00`);
    const stats = (await s.call('GET', '/_stats')).body;
    expect(stats).toMatchObject({ accepted: 3, costPerMessage: 55, costPaise: 165 });
    expect((await s.send('wa-0', '980000000')).body.id).toMatch(/^wamid_/);
    // receiptDelayMs / receiptDelayJitterMs are accepted as aliases
    const upd = (await s.call('PUT', '/_control', { receiptDelayMs: 100, receiptDelayJitterMs: 50 })).body;
    expect(upd).toMatchObject({ dlrDelayMs: 100, dlrDelayJitterMs: 50 });
  });
});
