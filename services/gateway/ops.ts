import express from 'express';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { HEADERS, QUEUES, RETRY, SERVICES, SERVICE_PORTS, SIMULATORS, registry, serviceUrl } from '@ph/contracts';
import type { ServiceName, SimulatorName } from '@ph/contracts';
import {
  AppError,
  badRequest,
  blockersForRetiring,
  callJson,
  errMsg,
  getDualPublish,
  getExamClock,
  listConsumers,
  notFound,
  principalFromHeader,
  route,
  setDualPublish,
  setExamClock,
  sleep,
  unauthorized,
} from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { sharedReading } from './shared-reading';

const OPS_ROLES = ['admin', 'controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert', 'helpdesk'] as const;
/** Reading the exam time is harmless and every desk shows it, so every staff role may ask (the sheet reviewers' desk included). */
const CLOCK_READERS = [...OPS_ROLES, 'reviewer'] as const;

/** Worker deployments (compose service name -> the service whose code they run and its port). */
export const WORKERS: Record<string, { service: ServiceName; port: number }> = {
  'allocation-worker': { service: 'allocation', port: SERVICE_PORTS.allocation },
  'cards-worker': { service: 'admitcards', port: SERVICE_PORTS.admitcards },
  'scan-worker': { service: 'scanning', port: SERVICE_PORTS.scanning },
  'scoring-worker': { service: 'scoring', port: SERVICE_PORTS.scoring },
  'payments-worker': { service: 'payments', port: SERVICE_PORTS.payments },
  'notify-worker': { service: 'notifications', port: SERVICE_PORTS.notifications },
  'results-worker': { service: 'results', port: SERVICE_PORTS.results },
  'dispatch-worker': { service: 'departments', port: SERVICE_PORTS.departments },
};

function hostOf(name: string): string {
  return process.env.SERVICE_HOST_MODE === 'localhost' ? 'localhost' : name;
}

function chaosUrl(target: string): string | null {
  if ((SERVICES as readonly string[]).includes(target)) return serviceUrl(target as ServiceName);
  if ((SIMULATORS as readonly string[]).includes(target)) return serviceUrl(target as SimulatorName);
  const w = WORKERS[target];
  return w ? `http://${hostOf(target)}:${w.port}` : null;
}

/** Process liveness and dependency readiness answer different operational questions. */
async function probe(base: string, token: string) {
  const t0 = Date.now();
  // Health probes must observe paused and recovering processes independently of the application client's circuit breaker.
  const options = { headers: { accept: 'application/json', [HEADERS.serviceToken]: token }, signal: AbortSignal.timeout(2000) };
  try {
    const [health, ready] = await Promise.all([
      fetch(`${base}/healthz`, options).then(async (r) => ({ status: r.status, body: await r.json() as { status?: string; role?: string; instance?: string } })),
      fetch(`${base}/readyz`, options).then(async (r) => {
        const data = await r.json() as { status?: string };
        return r.ok && data.status === 'ready';
      }).catch(() => false),
    ]);
    return { ok: health.status === 200 && health.body.status === 'ok', ms: Date.now() - t0, role: health.body.role, instance: health.body.instance, status: health.body.status, readiness: ready ? 'ready' : 'not-ready' };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: errMsg(e), readiness: 'unknown' };
  }
}

/** Local all-role processes also serve their workers. Keep the API aliases, but identify the real process and probe it once. */
async function probeServices(token: string) {
  const owners = SERVICES.filter((s) => s !== 'gateway');
  const targets = [
    ...owners.map((name) => ({ name, base: serviceUrl(name), kind: 'service' as const })),
    ...Object.entries(WORKERS).map(([name, w]) => {
      const base = chaosUrl(name)!;
      return { name, base, kind: 'worker' as const, hostedBy: base === serviceUrl(w.service) ? w.service : undefined };
    }),
    ...SIMULATORS.map((name) => ({ name, base: serviceUrl(name), kind: 'simulator' as const })),
  ];
  const readings = new Map<string, ReturnType<typeof probe>>();
  const services = await Promise.all(targets.map(async ({ base, ...target }) => {
    const reading = readings.get(base) ?? probe(base, token);
    readings.set(base, reading);
    return { ...target, ...(await reading) };
  }));
  return { services };
}

interface MgmtQueue {
  name: string;
  messages?: number;
  messages_ready?: number;
  messages_unacknowledged?: number;
  consumers?: number;
  message_stats?: { publish_details?: { rate?: number }; deliver_get_details?: { rate?: number }; ack_details?: { rate?: number } };
}

async function rabbitGet<T>(ctx: ServiceContext, path: string): Promise<T> {
  const u = new URL(ctx.cfg.amqpUrl);
  const base = process.env.RABBITMQ_MGMT_URL ?? `http://${u.hostname}:15672`;
  const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(`${base}${path}`, { headers: { authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    // a slow or unreachable management API is a dependency problem the operator can retry, not an internal error of the gateway
    throw new AppError(503, 'BROKER_MGMT_UNAVAILABLE', `the RabbitMQ management API did not answer (${(e as Error).name === 'TimeoutError' ? 'timed out' : 'unreachable'})`);
  }
  if (!res.ok) throw new AppError(502, 'BROKER_MGMT_UNAVAILABLE', `RabbitMQ management API answered ${res.status}`);
  return (await res.json()) as T;
}

function rabbitQueues(ctx: ServiceContext): Promise<MgmtQueue[]> {
  const encodedHost = new URL(ctx.cfg.amqpUrl).pathname.slice(1);
  const vhost = encodedHost ? decodeURIComponent(encodedHost) : '/';
  return rabbitGet<MgmtQueue[]>(ctx, `/api/queues/${encodeURIComponent(vhost)}`);
}

interface MgmtSamples {
  samples?: Array<{ sample: number; timestamp: number }>;
}
interface MgmtOverview {
  queue_totals?: { messages_details?: MgmtSamples; messages_ready_details?: MgmtSamples; messages_unacknowledged_details?: MgmtSamples };
  message_stats?: { publish_details?: MgmtSamples; ack_details?: MgmtSamples };
}

/**
 * Broker-wide history for the control room: how much work is waiting, and how many messages were sent and handled
 * per minute. RabbitMQ keeps these samples itself (counters for rates, a gauge for depth), so the chart is filled
 * the moment the page opens instead of starting empty.
 *
 * The broker refreshes its statistics about once a minute but reports them on a finer grid, so every reading appears
 * twice. Rates are therefore taken between real updates (rows where something changed), never between two copies of
 * the same reading, which would show a rate of zero every other point.
 */
export function throughputHistory(o: MgmtOverview): Array<{ t: number; waiting: number; sentPerMin: number; handledPerMin: number }> {
  type Sample = { sample: number; timestamp: number };
  const ascending = (d?: MgmtSamples): Sample[] => [...(d?.samples ?? [])].sort((a, b) => a.timestamp - b.timestamp);
  const valueAt = (series: Sample[], t: number): number => {
    let v = 0;
    for (const s of series) {
      if (s.timestamp > t) break;
      v = s.sample;
    }
    return v;
  };

  const gauge = ascending(o.queue_totals?.messages_details);
  const sent = ascending(o.message_stats?.publish_details);
  const handled = ascending(o.message_stats?.ack_details);
  let rows = gauge.map((g) => ({ t: g.timestamp, waiting: g.sample, sent: valueAt(sent, g.timestamp), handled: valueAt(handled, g.timestamp) }));

  // the first sample of a window can be an all-zero pad; counters never fall back to zero, so it is not a reading
  const [a, b] = rows;
  if (a && b && ((a.sent === 0 && b.sent > 0) || (a.handled === 0 && b.handled > 0) || (a.waiting === 0 && b.waiting > 0))) rows = rows.slice(1);

  const updates = rows.filter((r, i) => i === 0 || r.waiting !== rows[i - 1]!.waiting || r.sent !== rows[i - 1]!.sent || r.handled !== rows[i - 1]!.handled);
  // nothing ever changed in the window: the system is idle, which is a reading too
  if (updates.length < 2) return rows.length > 1 ? rows.map((r) => ({ t: r.t, waiting: r.waiting, sentPerMin: 0, handledPerMin: 0 })) : [];

  const perMin = (now: number, before: number, ms: number): number => Math.max(0, Math.round(((now - before) * 60_000) / Math.max(1, ms)));
  const out = updates.slice(1).map((u, i) => {
    const prev = updates[i]!;
    return { t: u.t, waiting: u.waiting, sentPerMin: perMin(u.sent, prev.sent, u.t - prev.t), handledPerMin: perMin(u.handled, prev.handled, u.t - prev.t) };
  });

  // nothing changed for longer than one refresh: the system went quiet, so say so instead of ending the line early
  const last = rows[rows.length - 1]!;
  if (last.t - updates[updates.length - 1]!.t >= 90_000) out.push({ t: last.t, waiting: last.waiting, sentPerMin: 0, handledPerMin: 0 });
  return out;
}

async function readExamOverview(ctx: ServiceContext, examId: string) {
  const token = ctx.cfg.serviceToken;
  const e = encodeURIComponent(examId);
  const get = async (service: ServiceName, p: string) => {
    try {
      return (await callJson(serviceUrl(service), p, { serviceToken: token, timeoutMs: 6000, ok: [404, 403, 409, 425] })).body;
    } catch (err) {
      return { error: errMsg(err) };
    }
  };
  const [clock, applications, allocation, cards, scanning, scoring, results, notifications, payments, lookup] = await Promise.all([
    getExamClock(ctx.redis, examId),
    get('applications', `/api/v1/exams/${e}/applications/summary`),
    get('allocation', `/api/v1/exams/${e}/allocation/summary`),
    get('admitcards', `/api/v1/exams/${e}/cards/summary`),
    get('scanning', `/api/v1/exams/${e}/scanning/summary`),
    get('scoring', `/api/v1/exams/${e}/scoring/summary`),
    get('results', `/api/v1/exams/${e}/results/status`),
    get('notifications', `/api/v1/exams/${e}/notifications/summary`),
    get('payments', `/api/v1/exams/${e}/payments/summary`),
    get('lookup', `/api/v1/exams/${e}/readmodel/status`),
  ]);
  return { examId, clock, applications, allocation, cards, scanning, scoring, results, notifications, payments, lookup };
}

export function opsRoutes(ctx: ServiceContext): RouteDef[] {
  const token = ctx.cfg.serviceToken;
  const knownQueues = Object.values(QUEUES).map((q) => q.name);
  const health = sharedReading(() => probeServices(token), 500);
  const brokerQueues = sharedReading(() => rabbitQueues(ctx), 500);
  const overview = sharedReading((examId) => readExamOverview(ctx, examId));

  return [
    route({
      method: 'get',
      path: '/api/v1/config',
      summary: 'Public runtime configuration for the web app',
      tags: ['Ops'],
      auth: 'public',
      handler: () => ({
        demoMode: ctx.cfg.demoMode,
        chaosEnabled: ctx.cfg.chaosEnabled,
        publicBaseUrl: ctx.cfg.publicBaseUrl,
        retry: RETRY,
      }),
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/services',
      summary: 'Health of every service, worker deployment and simulator',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      handler: () => health.read('platform'),
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/consumers',
      summary: 'Live queue consumers (one entry per running replica and queue)',
      description: 'Replicas announce themselves every 10 s. Scale a worker and watch the list grow.',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      handler: async () => ({ consumers: (await listConsumers(ctx.redis)).sort((a, b) => a.queue.localeCompare(b.queue) || a.instance.localeCompare(b.instance)) }),
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/clock',
      summary: 'The virtual clock of an exam',
      tags: ['Ops'],
      auth: [...CLOCK_READERS],
      query: z.object({ examId: z.string() }),
      handler: async (c) => getExamClock(ctx.redis, (c.query as { examId: string }).examId),
    }),
    route({
      method: 'post',
      path: '/api/v1/ops/clock',
      summary: 'Tell the system what time it is (per exam)',
      description:
        'Time is an input: every service reads the exam clock from Redis. Use this to reach the publication minute, expire deadlines or trigger a day-late retry without waiting. Returns after every process had time to pick the change up.',
      tags: ['Ops'],
      auth: ['admin'],
      body: z.object({
        examId: z.string(),
        setTo: z.string().datetime().optional(),
        advanceSeconds: z.number().optional(),
        advanceMs: z.number().optional(),
        reset: z.boolean().optional(),
      }),
      handler: async (c) => {
        if (!ctx.cfg.demoMode) throw notFound('Examination clock adjustments are disabled in this environment.', 'DEMO_DISABLED');
        const b = c.body as { examId: string; setTo?: string; advanceSeconds?: number; advanceMs?: number; reset?: boolean };
        const out = await setExamClock(ctx.redis, b.examId, { setTo: b.setTo, advanceMs: b.advanceMs ?? (b.advanceSeconds !== undefined ? b.advanceSeconds * 1000 : undefined), reset: b.reset });
        overview.invalidate(b.examId);
        await sleep(400); // processes poll every 250 ms and are also pushed a notification
        return out;
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/queues',
      summary: 'Depth, consumers and rates of every platform queue (main, retry tiers, dead letters)',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      handler: async () => {
        const all = await brokerQueues.read('platform');
        const queues = all
          .filter((q) => /^(q|jobs)\./.test(q.name))
          .map((q) => ({
            name: q.name,
            kind: q.name.endsWith('.dlq') ? 'dead-letter' : q.name.includes('.retry.') ? 'retry' : 'main',
            ready: q.messages_ready ?? 0,
            unacked: q.messages_unacknowledged ?? 0,
            consumers: q.consumers ?? 0,
            publishRate: q.message_stats?.publish_details?.rate ?? 0,
            deliverRate: q.message_stats?.deliver_get_details?.rate ?? 0,
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const count = (kind: string) => queues.reduce((sum, q) => sum + (q.kind === kind ? q.ready + q.unacked : 0), 0);
        return { queues, totals: { backlog: count('main'), retrying: count('retry'), deadLettered: count('dead-letter') } };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/throughput',
      summary: 'Recent history of the message backlog and of messages sent and handled per minute',
      description: 'Samples come from the broker, so a freshly opened control room already has its charts filled in.',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      query: z.object({ minutes: z.coerce.number().int().min(5).max(60).default(15) }),
      handler: async (c) => {
        const minutes = (c.query as { minutes: number }).minutes;
        const stepSeconds = minutes <= 15 ? 30 : 60;
        const overview = await rabbitGet<MgmtOverview>(ctx, `/api/overview?lengths_age=${minutes * 60}&lengths_incr=${stepSeconds}&msg_rates_age=${minutes * 60}&msg_rates_incr=${stepSeconds}`);
        return { stepSeconds, samples: throughputHistory(overview) };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/dlq/:queue',
      summary: 'Peek at dead-lettered messages of a queue (they stay in place)',
      tags: ['Ops'],
      auth: ['admin'],
      params: z.object({ queue: z.string() }),
      query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
      handler: async (c) => {
        const { queue } = c.params as { queue: string };
        if (!knownQueues.includes(queue)) throw notFound('unknown queue');
        return { queue: `${queue}.dlq`, messages: await ctx.broker.peek(`${queue}.dlq`, (c.query as { limit: number }).limit) };
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/ops/dlq/:queue/redrive',
      summary: 'Move dead-lettered messages back to the live queue after the cause was fixed',
      tags: ['Ops'],
      auth: ['admin'],
      params: z.object({ queue: z.string() }),
      body: z.object({ max: z.number().int().min(1).max(100_000).default(1000) }),
      handler: async (c) => {
        const { queue } = c.params as { queue: string };
        if (!knownQueues.includes(queue)) throw notFound('unknown queue');
        const redriven = await ctx.broker.redrive(`${queue}.dlq`, queue, (c.body as { max: number }).max);
        brokerQueues.invalidate('platform');
        return { queue, redriven };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/invariants',
      summary: 'Run every service-owned invariant check for an exam and aggregate the result',
      description:
        'Each service computes its checks from its own database (`/internal/exams/:examId/invariants`). Unreachable services are listed, never silently skipped. The scenario runner and reviewers use this after every scenario.',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      query: z.object({ examId: z.string() }),
      handler: async (c) => {
        const { examId } = c.query as { examId: string };
        const results = await Promise.all(
          SERVICES.filter((s) => s !== 'gateway').map(async (s) => {
            try {
              const r = await callJson<{ service: string; checks: Array<{ id: string; name: string; ok: boolean; detail?: unknown }> }>(serviceUrl(s), `/internal/exams/${encodeURIComponent(examId)}/invariants`, { serviceToken: token, timeoutMs: 20_000, ok: [404] });
              if (r.status === 404) return { service: s, status: 'no-endpoint' as const, checks: [] };
              if (!Array.isArray(r.body?.checks) || r.body.checks.some((check) => !check || typeof check.id !== 'string' || typeof check.ok !== 'boolean')) {
                return { service: s, status: 'unreachable' as const, error: 'Invalid check response', checks: [] };
              }
              return { service: s, status: 'ok' as const, checks: r.body.checks };
            } catch (e) {
              return { service: s, status: 'unreachable' as const, error: errMsg(e), checks: [] };
            }
          }),
        );
        const failed = results.flatMap((r) => r.checks.filter((k) => !k.ok).map((k) => ({ service: r.service, ...k })));
        return {
          examId,
          ok: failed.length === 0 && results.every((r) => r.status === 'ok' && r.checks.length > 0),
          checked: results.reduce((n, r) => n + r.checks.length, 0),
          failed,
          unreachable: results.filter((r) => r.status === 'unreachable').map((r) => r.service),
          services: results,
        };
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/ops/chaos/:target/:action',
      summary: 'Fault injection on a running component (service, worker deployment or simulator)',
      description:
        'Actions: `state`, `crash-after` {messages, where}, `crash-now` (real SIGKILL), `pause`, `resume`, `disarm`. Targets: a service name (`payments`), a worker deployment (`cards-worker`), or a simulator. With replicas the request reaches one of them.',
      tags: ['Ops'],
      auth: ['admin'],
      params: z.object({ target: z.string(), action: z.enum(['state', 'crash-after', 'crash-now', 'pause', 'resume', 'disarm']) }),
      body: z.record(z.string(), z.unknown()).default({}),
      handler: async (c) => {
        if (!ctx.cfg.chaosEnabled) throw notFound('Fault injection is disabled in this environment.', 'CHAOS_DISABLED');
        const { target, action } = c.params as { target: string; action: string };
        const base = chaosUrl(target);
        if (!base) throw notFound(`unknown target ${target}`);
        const r = await callJson(base, `/_chaos/${action}`, { method: action === 'state' ? 'GET' : 'POST', body: action === 'state' ? undefined : c.body, serviceToken: token, timeoutMs: 8000 });
        if (action !== 'state') health.invalidate('platform');
        return r.body;
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/event-versions',
      summary: 'Event catalogue with versions, dual-publish switches and the live consumers bound to each version',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      handler: async () => {
        const [dual, consumers] = await Promise.all([getDualPublish(ctx.redis), listConsumers(ctx.redis)]);
        return {
          events: registry.types().map((type) => {
            const def = registry.get(type);
            return {
              type,
              producer: def.producer,
              current: def.current,
              versions: registry.versions(type),
              dualPublish: dual[type] ?? [],
              consumers: consumers.filter((c) => c.bindings[type]).map((c) => ({ service: c.service, queue: c.queue, instance: c.instance, versions: c.bindings[type] })),
            };
          }),
        };
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/ops/event-versions/dual-publish',
      summary: 'Start/stop publishing older versions of an event next to the current one (migration window)',
      tags: ['Ops'],
      auth: ['admin'],
      body: z.object({ type: z.string(), versions: z.array(z.number().int().positive()) }),
      handler: async (c) => {
        const b = c.body as { type: string; versions: number[] };
        if (!registry.has(b.type)) throw notFound('unknown event type');
        const cur = registry.get(b.type).current;
        if (b.versions.some((v) => v >= cur || v < 1)) throw badRequest(`versions must be below the current version (${cur})`);
        await setDualPublish(ctx.redis, b.type, b.versions);
        await sleep(1200);
        return { type: b.type, dualPublish: b.versions };
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/ops/event-versions/retire',
      summary: 'Retire an old event version (stop dual publishing it) - refused while a live consumer still depends on it',
      description: 'This is the "contract" step of expand/contract: it is blocked while any running consumer is bound to that version without also understanding a newer one.',
      tags: ['Ops'],
      auth: ['admin'],
      body: z.object({ type: z.string(), version: z.number().int().positive() }),
      handler: async (c) => {
        const b = c.body as { type: string; version: number };
        if (!registry.has(b.type)) throw notFound('unknown event type');
        const blockers = blockersForRetiring(await listConsumers(ctx.redis), b.type, b.version);
        if (blockers.length) {
          throw new AppError(409, 'VERSION_STILL_IN_USE', `${b.type} v${b.version} is still consumed by ${blockers.length} live consumer(s) that cannot read a newer version`, {
            blockers: blockers.map((x) => ({ service: x.service, queue: x.queue, instance: x.instance, versions: x.bindings[b.type] })),
          });
        }
        const dual = await getDualPublish(ctx.redis);
        await setDualPublish(ctx.redis, b.type, (dual[b.type] ?? []).filter((v) => v !== b.version));
        return { type: b.type, retired: b.version };
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/demo/pay/:orderId',
      summary: 'Demo only: look up the simulated bank order the candidate is about to pay',
      description: 'Real banks host their own checkout. In the sandbox the payment gateway simulator plays the bank; this endpoint exists only when DEMO_MODE=true.',
      tags: ['Demo'],
      auth: 'public',
      params: z.object({ orderId: z.string().min(3).max(80) }),
      handler: async (c) => {
        if (!ctx.cfg.demoMode) throw notFound('demo endpoints are disabled');
        const { orderId } = c.params as { orderId: string };
        return (await callJson(serviceUrl('payment-gateway'), `/v1/orders/${encodeURIComponent(orderId)}`, { timeoutMs: 5000 })).body;
      },
    }),
    route({
      method: 'post',
      path: '/api/v1/demo/pay/:orderId',
      summary: 'Demo only: the candidate completes (or abandons) payment at the simulated bank',
      tags: ['Demo'],
      auth: 'public',
      params: z.object({ orderId: z.string().min(3).max(80) }),
      body: z.object({ outcome: z.enum(['success', 'fail']).default('success') }),
      handler: async (c) => {
        if (!ctx.cfg.demoMode) throw notFound('demo endpoints are disabled');
        const { orderId } = c.params as { orderId: string };
        return (await callJson(serviceUrl('payment-gateway'), `/v1/orders/${encodeURIComponent(orderId)}/pay`, { method: 'POST', body: c.body, timeoutMs: 8000 })).body;
      },
    }),
    route({
      method: 'get',
      path: '/api/v1/ops/overview',
      summary: 'One-call snapshot of every pipeline stage of an exam for the control room',
      tags: ['Ops'],
      auth: [...OPS_ROLES],
      query: z.object({ examId: z.string() }),
      handler: (c) => overview.read((c.query as { examId: string }).examId),
    }),
  ];
}

/**
 * The operator API is for people with a user token. The service token is the platform's internal credential: presented at the
 * public edge it must not make the caller an operator (the proxied routes already never see it, see edge.ts).
 */
export function operatorsOnly(r: RouteDef): RouteDef {
  if (r.auth === 'public') return r;
  return {
    ...r,
    handler: (c) => {
      if (c.principal?.role === 'service') throw unauthorized('this endpoint needs a user token');
      return r.handler(c);
    },
  };
}

/** Admin-only passthrough to simulator control planes: /api/v1/ops/sim/<simulator>/<any path>. */
export function mountSimProxy(app: Express, ctx: ServiceContext): void {
  app.use('/api/v1/ops/sim', express.json({ limit: '5mb' }), async (req: Request, res: Response) => {
    const p = principalFromHeader(req.header('authorization'), ctx.cfg.jwtSecret);
    if (!p) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'authentication required' } });
      return;
    }
    if (p.role !== 'admin') {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'admin only' } });
      return;
    }
    if (!ctx.cfg.demoMode) {
      res.status(404).json({ error: { code: 'DEMO_DISABLED', message: 'Simulator controls are disabled in this environment.' } });
      return;
    }
    const m = /^\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(req.url);
    const sim = m?.[1];
    const pathname = m?.[2] ?? '/';
    const legacyState = sim === 'legacy-consumer' && req.method === 'GET' && pathname === '/state';
    const knownSimulator = sim && (SIMULATORS as readonly string[]).includes(sim);
    if (!legacyState && !knownSimulator) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: `unknown simulator; one of ${SIMULATORS.join(', ')}` } });
      return;
    }
    try {
      const base = legacyState ? `http://${hostOf('legacy-consumer')}:8206` : serviceUrl(sim as SimulatorName);
      const url = `${base}${pathname}${m?.[3] ?? ''}`;
      const hasBody = !['GET', 'HEAD'].includes(req.method);
      const r = await fetch(url, {
        method: req.method,
        headers: { accept: 'application/json', 'content-type': 'application/json', [HEADERS.serviceToken]: ctx.cfg.serviceToken, [HEADERS.traceId]: String(res.getHeader(HEADERS.traceId) ?? '') },
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      const text = await r.text();
      res.status(r.status).type(r.headers.get('content-type') ?? 'application/json').send(text);
    } catch (e) {
      res.status(502).json({ error: { code: 'SIMULATOR_UNAVAILABLE', message: errMsg(e) } });
    }
  });
}

