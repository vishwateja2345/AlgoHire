import { createHash } from 'node:crypto';
import { z } from 'zod';
import { serviceUrl } from '@ph/contracts';
import { Reply, accepted, hmacHex, route, sleep } from '@ph/kernel';
import type { Clock, Redis, RouteDef } from '@ph/kernel';

/**
 * A vendor simulator (SMS or WhatsApp) with ALL of its state in Redis, so a restart or a second replica loses nothing and
 * the ground truth can be read by the scenario runner from anywhere.
 *
 * What it models (and what the platform must therefore survive):
 *  - a hard cap per second (sliding window): over the cap -> 429 + Retry-After and the message is NOT accepted
 *  - de-duplication by clientRef: the same ref returns the same id and is never delivered twice (vendors with client refs)
 *  - SILENT drops: a deterministic share of accepted messages (hash(seed, id) < dropRate) answers 202 but is never delivered
 *    and never produces a receipt
 *  - delivery receipts (DLR) posted later to the platform webhook, signed with the shared webhook secret; they follow the
 *    EXAM clock when the request carries an examId, so a clock jump makes pending receipts due
 *  - outage (503), "fail the next n" requests, accept-then-hang (the response arrives after the client gave up: the ambiguous outcome)
 *  - ground truth: who was really delivered which message (to, clientRef, text hash), duplicates per recipient + text
 */
export interface Control {
  dropRate: number;
  /** explicit FAILED receipts instead of silence (not delivered) */
  failReceiptRate: number;
  rateLimitPerSec: number;
  outage: boolean;
  /** the next n accepted requests hang 15 s before answering (the client times out) */
  timeoutAfterAcceptCount: number;
  failNextCount: number;
  failStatus: number;
  latencyMs: number;
  dlrDelayMs: number;
  dlrDelayJitterMs: number;
  dlrEnabled: boolean;
  seed: string;
  costPerMessagePaise: number;
}

export interface VendorSimOptions {
  name: 'sms' | 'whatsapp';
  label: string;
  defaults: Control;
  /** env var holding the platform receipt webhook; unset -> the notifications service as every other caller resolves it (compose DNS name, or localhost under SERVICE_HOST_MODE=localhost) */
  webhookEnv: string;
  /** fixed fallback instead of the resolved one (tests only) */
  defaultWebhook?: string;
  /** Redis key prefix (tests use a private one) */
  prefix?: string;
  hangMs?: number;
  pumpMs?: number;
}

const num = (v: unknown, d: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/** deterministic unit interval value from (seed, id): the same message is dropped on every run */
export const hashUnit = (seed: string, id: string): number => Number.parseInt(createHash('sha1').update(`${seed}:${id}`).digest('hex').slice(0, 8), 16) / 0x1_0000_0000;
const sha = (s: string): string => createHash('sha1').update(s).digest('hex');

const ACCEPT_LUA = `
local ctl, stats, rl, seq, dedupe, recips, rk, dlr, exams = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5], KEYS[6], KEYS[7], KEYS[8], KEYS[9]
local limit = tonumber(ARGV[1]); local outage = ARGV[2] == '1'
local ref, id, to, th = ARGV[3], ARGV[4], ARGV[5], ARGV[6]
local deliver = ARGV[7] == '1'; local dlrDue = tonumber(ARGV[8]); local dlrPayload = ARGV[9]
local prefix = ARGV[10]; local price = tonumber(ARGV[11]); local examId = ARGV[12]; local ttl = tonumber(ARGV[13])
if outage then redis.call('HINCRBY', stats, 'rejected503', 1); return {'OUTAGE'} end
local fn = tonumber(redis.call('HGET', ctl, 'failNextCount') or '0')
if fn > 0 then redis.call('HINCRBY', ctl, 'failNextCount', -1); redis.call('HINCRBY', stats, 'failedNext', 1); return {'FAILNEXT'} end
local t = redis.call('TIME'); local nowMs = t[1] * 1000 + math.floor(t[2] / 1000)
if limit > 0 then
  redis.call('ZREMRANGEBYSCORE', rl, '-inf', nowMs - 1000)
  if redis.call('ZCARD', rl) >= limit then
    local o = redis.call('ZRANGE', rl, 0, 0, 'WITHSCORES')
    local retry = math.max(1, tonumber(o[2]) + 1000 - nowMs)
    redis.call('HINCRBY', stats, 'rejected429', 1)
    return {'RATELIMIT', retry}
  end
  redis.call('ZADD', rl, nowMs, nowMs .. ':' .. redis.call('INCR', seq))
  redis.call('PEXPIRE', rl, 3000)
end
local pk = prefix .. ':ps:' .. math.floor(nowMs / 1000)
local c = redis.call('INCR', pk); redis.call('EXPIRE', pk, 10)
if c > tonumber(redis.call('HGET', stats, 'perSecondMax') or '0') then redis.call('HSET', stats, 'perSecondMax', c) end
local ex = redis.call('HGET', dedupe, ref)
if ex then redis.call('HINCRBY', stats, 'duplicateRequests', 1); return {'DUP', ex} end
redis.call('HSET', dedupe, ref, id); redis.call('EXPIRE', dedupe, ttl)
redis.call('HINCRBY', stats, 'accepted', 1)
if price > 0 then redis.call('HINCRBY', stats, 'costPaise', price) end
if deliver then
  redis.call('SADD', recips, to); redis.call('EXPIRE', recips, ttl)
  local rkey = prefix .. ':r:' .. to
  redis.call('RPUSH', rkey, ref .. '|' .. th .. '|' .. nowMs); redis.call('EXPIRE', rkey, ttl)
  redis.call('HINCRBY', stats, 'delivered', 1)
  if redis.call('HINCRBY', rk, to .. '|' .. th, 1) > 1 then redis.call('HINCRBY', stats, 'duplicatesByRecipientAndKey', 1) end
  redis.call('EXPIRE', rk, ttl)
else
  redis.call('HINCRBY', stats, 'dropped', 1)
end
if dlrDue >= 0 then
  redis.call('ZADD', dlr, dlrDue, dlrPayload); redis.call('EXPIRE', dlr, ttl)
  if examId ~= '' then redis.call('SADD', exams, examId) end
end
local hang = tonumber(redis.call('HGET', ctl, 'timeoutAfterAcceptCount') or '0')
local h = 0
if hang > 0 then redis.call('HINCRBY', ctl, 'timeoutAfterAcceptCount', -1); h = 1 end
return {'OK', id, h}`;

const CLAIM_LUA = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
for _, v in ipairs(items) do redis.call('ZREM', KEYS[1], v) end
return items`;

/** EVALSHA with a one-time SCRIPT LOAD (and a reload after a Redis restart): the 3 KB script is not re-sent with every message. */
function luaRunner(redis: Redis, source: string): (numKeys: number, ...args: Array<string | number>) => Promise<unknown> {
  let sha: string | null = null;
  return async (numKeys, ...args) => {
    if (sha) {
      try {
        return await redis.evalsha(sha, numKeys, ...args);
      } catch (e) {
        if (!String((e as Error).message).includes('NOSCRIPT')) throw e;
      }
    }
    sha = (await redis.script('LOAD', source)) as string;
    return redis.evalsha(sha, numKeys, ...args);
  };
}

const ControlPatch = z
  .object({
    dropRate: z.number().min(0).max(1),
    failReceiptRate: z.number().min(0).max(1),
    rateLimitPerSec: z.number().int().min(0).max(1_000_000),
    outage: z.boolean(),
    timeoutAfterAcceptCount: z.number().int().min(0),
    failNextCount: z.number().int().min(0),
    failStatus: z.number().int().min(400).max(599),
    latencyMs: z.number().int().min(0).max(60_000),
    dlrDelayMs: z.number().int().min(0).max(3_600_000),
    dlrDelayJitterMs: z.number().int().min(0).max(3_600_000),
    receiptDelayMs: z.number().int().min(0).max(3_600_000),
    receiptDelayJitterMs: z.number().int().min(0).max(3_600_000),
    dlrEnabled: z.boolean(),
    seed: z.union([z.string(), z.number()]),
    costPerMessagePaise: z.number().int().min(0),
  })
  .partial();

export interface VendorSim {
  routes: RouteDef[];
  startPump(): void;
  stop(): void;
  control(): Promise<Control>;
  /** drain due receipts right now (tests) */
  pumpOnce(): Promise<number>;
  prefix: string;
}

export function createVendorSim(redis: Redis, clock: Clock, secrets: { webhookSecret: string }, o: VendorSimOptions): VendorSim {
  const P = o.prefix ?? `sim:${o.name}`;
  const k = {
    ctl: `${P}:ctl`,
    stats: `${P}:stats`,
    rl: `${P}:rl`,
    seq: `${P}:seq`,
    dedupe: `${P}:dedupe`,
    recips: `${P}:recips`,
    rk: `${P}:rk`,
    dlrReal: `${P}:dlr:real`,
    dlrExam: (e: string) => `${P}:dlr:exam:${e}`,
    exams: `${P}:dlr:exams`,
  };
  const TTL = 12 * 3600;
  const acceptScript = luaRunner(redis, ACCEPT_LUA);
  const claimScript = luaRunner(redis, CLAIM_LUA);
  // resolved per use: a hard-coded `http://notifications:8111` never resolves in host-mode dev, and every receipt would then be lost
  const webhookDefault = () => process.env[o.webhookEnv] ?? o.defaultWebhook ?? `${serviceUrl('notifications')}/api/v1/webhooks/${o.name}`;
  let cache: { at: number; value: Control } | null = null;

  async function control(): Promise<Control> {
    if (cache && Date.now() - cache.at < 250) return cache.value;
    const h = await redis.hgetall(k.ctl);
    const d = o.defaults;
    const value: Control = {
      dropRate: num(h.dropRate, d.dropRate),
      failReceiptRate: num(h.failReceiptRate, d.failReceiptRate),
      rateLimitPerSec: num(h.rateLimitPerSec, d.rateLimitPerSec),
      outage: h.outage === undefined ? d.outage : h.outage === '1',
      timeoutAfterAcceptCount: num(h.timeoutAfterAcceptCount, d.timeoutAfterAcceptCount),
      failNextCount: num(h.failNextCount, d.failNextCount),
      failStatus: num(h.failStatus, d.failStatus),
      latencyMs: num(h.latencyMs, d.latencyMs),
      dlrDelayMs: num(h.dlrDelayMs, d.dlrDelayMs),
      dlrDelayJitterMs: num(h.dlrDelayJitterMs, d.dlrDelayJitterMs),
      dlrEnabled: h.dlrEnabled === undefined ? d.dlrEnabled : h.dlrEnabled === '1',
      seed: h.seed ?? d.seed,
      costPerMessagePaise: num(h.costPerMessagePaise, d.costPerMessagePaise),
    };
    cache = { at: Date.now(), value };
    return value;
  }

  async function setControl(patch: z.infer<typeof ControlPatch>): Promise<Control> {
    const p = { ...patch } as Record<string, unknown>;
    if (p.receiptDelayMs !== undefined) p.dlrDelayMs = p.receiptDelayMs;
    if (p.receiptDelayJitterMs !== undefined) p.dlrDelayJitterMs = p.receiptDelayJitterMs;
    delete p.receiptDelayMs;
    delete p.receiptDelayJitterMs;
    const args: string[] = [];
    for (const [key, v] of Object.entries(p)) if (v !== undefined) args.push(key, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    if (args.length) await redis.hset(k.ctl, ...args);
    cache = null;
    return control();
  }

  async function reset(keepControl: boolean): Promise<number> {
    let n = 0;
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${P}:*`, 'COUNT', 500);
      cursor = next;
      const del = keys.filter((x) => !(keepControl && x === k.ctl));
      if (del.length) n += await redis.unlink(...del);
    } while (cursor !== '0');
    cache = null;
    return n;
  }

  async function stats(): Promise<Record<string, number>> {
    const h = await redis.hgetall(k.stats);
    const g = (n: string) => num(h[n], 0);
    const c = await control();
    return {
      accepted: g('accepted'),
      rejected429: g('rejected429'),
      rejected503: g('rejected503'),
      failedNext: g('failedNext'),
      dropped: g('dropped'),
      delivered: g('delivered'),
      duplicateRequests: g('duplicateRequests'),
      duplicatesByRecipientAndKey: g('duplicatesByRecipientAndKey'),
      perSecondMax: g('perSecondMax'),
      dlrSent: g('dlrSent'),
      dlrAcked: g('dlrAcked'),
      dlrFailed: g('dlrFailed'),
      costPerMessage: c.costPerMessagePaise,
      costPaise: g('costPaise'),
    };
  }

  const reportItem = (to: string, rows: string[]) => ({
    to,
    messages: rows.map((r) => {
      const [clientRef, textHash, at] = r.split('|');
      return { clientRef, textHash, at: new Date(Number(at)).toISOString() };
    }),
  });

  /* ------------------------------------------------------------------------------------------- DLR delivery */
  let pumping = false;
  let timer: NodeJS.Timeout | null = null;
  const inflight = new Set<Promise<void>>();

  async function fire(payload: { id: string; ref: string; to: string; examId: string; callbackUrl: string | null; status: 'DELIVERED' | 'FAILED' }): Promise<void> {
    const url = payload.callbackUrl ?? webhookDefault();
    const body = JSON.stringify({ messageId: payload.id, clientRef: payload.ref, status: payload.status, at: clock.iso(payload.examId || undefined) });
    await redis.hincrby(k.stats, 'dlrSent', 1);
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-vendor-signature': `sha256=${hmacHex(secrets.webhookSecret, body)}` },
          body,
          signal: AbortSignal.timeout(5000),
        });
        await res.arrayBuffer().catch(() => undefined);
        if (res.ok) {
          await redis.hincrby(k.stats, 'dlrAcked', 1);
          return;
        }
      } catch {
        /* retry */
      }
      await sleep(100 * 2 ** attempt);
    }
    await redis.hincrby(k.stats, 'dlrFailed', 1);
  }

  async function claim(key: string, nowMs: number, max: number): Promise<string[]> {
    return (await claimScript(1, key, nowMs, max)) as string[];
  }

  async function pumpOnce(): Promise<number> {
    const c = await control();
    if (!c.dlrEnabled) return 0;
    const due: string[] = [...(await claim(k.dlrReal, Date.now(), 500))];
    for (const examId of await redis.smembers(k.exams)) {
      const key = k.dlrExam(examId);
      due.push(...(await claim(key, clock.nowMs(examId), 500)));
      if ((await redis.zcard(key)) === 0) await redis.srem(k.exams, examId);
    }
    for (const raw of due) {
      const p = fire(JSON.parse(raw)).finally(() => inflight.delete(p));
      inflight.add(p);
      if (inflight.size >= 64) await Promise.race(inflight);
    }
    return due.length;
  }

  /* ------------------------------------------------------------------------------------------------- routes */
  const MessageBody = z.object({
    to: z.string().min(1).describe('recipient phone number'),
    text: z.string().describe('message text'),
    clientRef: z.string().min(1).describe('client reference: the vendor de-duplicates on it'),
    callbackUrl: z.string().optional().describe('where to post the delivery receipt (default: the platform webhook)'),
    examId: z.string().optional().describe('when present, receipt timing follows this exam’s virtual clock'),
  });

  const routes: RouteDef[] = [
    route({
      method: 'post',
      path: '/v1/messages',
      summary: `Send a message through the ${o.label}`,
      description:
        'Answers 202 `{id}` when accepted. Over the per-second cap: 429 with Retry-After (the message is NOT accepted). Outage: 503. ' +
        'The same clientRef returns the same id and is never delivered twice. A deterministic share of accepted messages is silently dropped (still 202, never a receipt).',
      tags: ['Simulator', o.label],
      auth: 'public',
      body: MessageBody,
      handler: async (c) => {
        const b = c.body as z.infer<typeof MessageBody>;
        const ctl = await control();
        if (ctl.latencyMs) await sleep(ctl.latencyMs);
        const id = `${o.name === 'sms' ? 'sms' : 'wamid'}_${sha(b.clientRef).slice(0, 20)}`;
        const dropped = hashUnit(String(ctl.seed), id) < ctl.dropRate;
        const failed = !dropped && hashUnit(`${ctl.seed}:fail`, id) < ctl.failReceiptRate;
        const deliver = !dropped && !failed;
        const wantsReceipt = !dropped; // silent drops never produce a receipt
        const delay = ctl.dlrDelayMs + Math.floor(hashUnit(`${ctl.seed}:dlr`, id) * ctl.dlrDelayJitterMs);
        const examId = b.examId ?? '';
        const dueAt = wantsReceipt ? (examId ? clock.nowMs(examId) : Date.now()) + delay : -1;
        const payload = JSON.stringify({ id, ref: b.clientRef, to: b.to, examId, callbackUrl: b.callbackUrl ?? null, status: failed ? 'FAILED' : 'DELIVERED' });
        const res = (await acceptScript(
          9,
          k.ctl,
          k.stats,
          k.rl,
          k.seq,
          k.dedupe,
          k.recips,
          k.rk,
          examId ? k.dlrExam(examId) : k.dlrReal,
          k.exams,
          ctl.rateLimitPerSec,
          ctl.outage ? '1' : '0',
          b.clientRef,
          id,
          b.to,
          sha(b.text).slice(0, 12),
          deliver ? '1' : '0',
          dueAt,
          payload,
          P,
          ctl.costPerMessagePaise, // the vendor bills every accepted message, delivered or silently dropped
          examId,
          TTL,
        )) as [string, string | number, number?];
        switch (res[0]) {
          case 'OUTAGE':
            return new Reply(503, { error: { code: 'UNAVAILABLE', message: `${o.label} is down` } }, { 'retry-after': '2', 'retry-after-ms': '2000' });
          case 'FAILNEXT':
            return new Reply(ctl.failStatus, { error: { code: 'INJECTED_FAILURE', message: 'failNextCount' } });
          case 'RATELIMIT': {
            const ms = Number(res[1]);
            return new Reply(429, { error: { code: 'RATE_LIMITED', message: 'over the per-second cap; message not accepted' } }, { 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))), 'retry-after-ms': String(ms) });
          }
          default:
            if (res[2] === 1) await sleep(o.hangMs ?? 15_000); // accepted, but the client has long given up
            return accepted({ id: String(res[1]) });
        }
      },
    }),
    route({
      method: 'get',
      path: '/_control',
      summary: `Current fault-injection settings of the ${o.label}`,
      tags: ['Simulator', o.label],
      auth: 'public',
      handler: async () => control(),
    }),
    route({
      method: 'put',
      path: '/_control',
      summary: `Change fault-injection settings of the ${o.label}`,
      description:
        'Partial update. `dropRate` silent-drop share, `rateLimitPerSec` cap (0 = unlimited), `outage` 503 for everything, `timeoutAfterAcceptCount` the next n accepted requests answer only after 15 s, ' +
        '`failNextCount` + `failStatus` the next n requests fail, `latencyMs`, `dlrDelayMs`/`dlrDelayJitterMs` (alias `receiptDelayMs`/`receiptDelayJitterMs`), `dlrEnabled`, `failReceiptRate` explicit FAILED receipts, `seed`.',
      tags: ['Simulator', o.label],
      auth: 'public',
      body: ControlPatch,
      handler: async (c) => setControl(c.body as z.infer<typeof ControlPatch>),
    }),
    route({
      method: 'post',
      path: '/_reset',
      summary: `Forget every message, receipt and counter of the ${o.label}`,
      description: 'Also restores the default control settings unless `keepControl` is true.',
      tags: ['Simulator', o.label],
      auth: 'public',
      body: z.object({ keepControl: z.boolean().default(false) }),
      handler: async (c) => ({ reset: true, keysRemoved: await reset((c.body as { keepControl: boolean }).keepControl) }),
    }),
    route({
      method: 'get',
      path: '/_stats',
      summary: `Ground-truth counters of the ${o.label}`,
      description: '`accepted` 202s for new messages, `rejected429`, `dropped` (accepted but never delivered), `delivered`, `duplicatesByRecipientAndKey` (same recipient + same text delivered more than once), `perSecondMax` (most messages accepted in any whole second).',
      tags: ['Simulator', o.label],
      auth: 'public',
      handler: async () => stats(),
    }),
    route({
      method: 'get',
      path: '/_report',
      summary: `Per recipient: the messages really delivered (to, clientRef, text hash)`,
      description: 'Cursor-paginated over recipients. Scenarios use it to prove every candidate was reached and nobody got a duplicate.',
      tags: ['Simulator', o.label],
      auth: 'public',
      query: z.object({ limit: z.coerce.number().int().min(1).max(5000).default(500), cursor: z.string().default('0') }),
      handler: async (c) => {
        const q = c.query as { limit: number; cursor: string };
        let cursor = q.cursor;
        const tos: string[] = [];
        do {
          const [next, got] = await redis.sscan(k.recips, cursor, 'COUNT', q.limit);
          cursor = next;
          tos.push(...got);
        } while (tos.length < q.limit && cursor !== '0');
        const pipe = redis.pipeline();
        for (const to of tos) pipe.lrange(`${P}:r:${to}`, 0, -1);
        const rows = (await pipe.exec()) ?? [];
        return { items: tos.map((to, i) => reportItem(to, (rows[i]?.[1] as string[]) ?? [])), nextCursor: cursor === '0' ? null : cursor };
      },
    }),
    route({
      method: 'get',
      path: '/_delivered/:to',
      summary: `Messages really delivered to one recipient`,
      tags: ['Simulator', o.label],
      auth: 'public',
      params: z.object({ to: z.string() }),
      handler: async (c) => {
        const to = (c.params as { to: string }).to;
        return reportItem(to, await redis.lrange(`${P}:r:${to}`, 0, -1));
      },
    }),
  ];

  return {
    routes,
    prefix: P,
    control,
    pumpOnce,
    startPump() {
      const ms = o.pumpMs ?? 50;
      timer = setInterval(() => {
        if (pumping) return;
        pumping = true;
        pumpOnce()
          .catch(() => undefined)
          .finally(() => (pumping = false));
      }, ms);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
