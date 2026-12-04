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

const OPS_ROLES = ['admin', 'controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert', 'helpdesk'] as const;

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

async function probe(name: string, base: string, token: string): Promise<{ name: string; ok: boolean; ms: number; role?: string; instance?: string; status?: string; error?: string }> {
  const t0 = Date.now();
  try {
    const r = await callJson<{ status?: string; role?: string; instance?: string }>(base, '/healthz', { timeoutMs: 2000, serviceToken: token, ok: [503] });
    return { name, ok: r.status === 200, ms: Date.now() - t0, role: r.body?.role, instance: r.body?.instance, status: r.body?.status };
  } catch (e) {
    return { name, ok: false, ms: Date.now() - t0, error: errMsg(e) };
  }
}

interface MgmtQueue {
  name: string;
  messages?: number;
  messages_ready?: number;
  messages_unacknowledged?: number;
  consumers?: number;
  message_stats?: { publish_details?: { rate?: number }; deliver_get_details?: { rate?: number }; ack_details?: { rate?: number } };
}

async function rabbitQueues(ctx: ServiceContext): Promise<MgmtQueue[]> {
  const u = new URL(ctx.cfg.amqpUrl);
  const base = process.env.RABBITMQ_MGMT_URL ?? `http://${u.hostname}:15672`;
  const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  const res = await fetch(`${base}/api/queues/%2F`, { headers: { authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new AppError(502, 'BROKER_MGMT_UNAVAILABLE', `RabbitMQ management API answered ${res.status}`);
  return (await res.json()) as MgmtQueue[];
}

export function opsRoutes(ctx: ServiceContext): RouteDef[] {
  const token = ctx.cfg.serviceToken;
  const knownQueues = Object.values(QUEUES).map((q) => q.name);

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
      handler: async () => {
        const probes = [
          ...SERVICES.filter((s) => s !== 'gateway').map((s) => probe(s, serviceUrl(s), token).then((p) => ({ ...p, kind: 'service' as const }))),
          ...Object.entries(WORKERS).map(([n, w]) => probe(n, `http://${hostOf(n)}:${w.port}`, token).then((p) => ({ ...p, kind: 'worker' as const }))),
          ...SIMULATORS.map((s) => probe(s, serviceUrl(s), token).then((p) => ({ ...p, kind: 'simulator' as const }))),
        ];
        return { services: await Promise.all(probes) };
      },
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
      auth: [...OPS_ROLES],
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
        const b = c.body as { examId: string; setTo?: string; advanceSeconds?: number; advanceMs?: number; reset?: boolean };
        const out = await setExamClock(ctx.redis, b.examId, { setTo: b.setTo, advanceMs: b.advanceMs ?? (b.advanceSeconds !== undefined ? b.advanceSeconds * 1000 : undefined), reset: b.reset });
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
        const all = await rabbitQueues(ctx);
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
        return { queues, totals: { backlog: queues.filter((q) => q.kind === 'main').reduce((s, q) => s + q.ready + q.unacked, 0), retrying: queues.filter((q) => q.kind === 'retry').reduce((s, q) => s + q.ready, 0), deadLettered: queues.filter((q) => q.kind === 'dead-letter').reduce((s, q) => s + q.ready, 0) } };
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
        return { queue, redriven: await ctx.broker.redrive(`${queue}.dlq`, queue, (c.body as { max: number }).max) };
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
              return { service: s, status: 'ok' as const, checks: r.body.checks };
            } catch (e) {
              return { service: s, status: 'unreachable' as const, error: errMsg(e), checks: [] };
            }
          }),
        );
        const failed = results.flatMap((r) => r.checks.filter((k) => !k.ok).map((k) => ({ service: r.service, ...k })));
        return {
          examId,
          ok: failed.length === 0 && results.every((r) => r.status !== 'unreachable'),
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
        const { target, action } = c.params as { target: string; action: string };
        const base = chaosUrl(target);
        if (!base) throw notFound(`unknown target ${target}`);
        const r = await callJson(base, `/_chaos/${action}`, { method: action === 'state' ? 'GET' : 'POST', body: action === 'state' ? undefined : c.body, serviceToken: token, timeoutMs: 8000 });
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
      handler: async (c) => {
        const { examId } = c.query as { examId: string };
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
      },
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
    const m = /^\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(req.url);
    const sim = m?.[1] as SimulatorName | undefined;
    if (!sim || !(SIMULATORS as readonly string[]).includes(sim)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: `unknown simulator; one of ${SIMULATORS.join(', ')}` } });
      return;
    }
    try {
      const url = `${serviceUrl(sim)}${m![2] ?? '/'}${m![3] ?? ''}`;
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

