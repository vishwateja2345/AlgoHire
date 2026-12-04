import { createHash } from 'node:crypto';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import type { z } from 'zod';
import { ZodError } from 'zod';
import { HEADERS } from '@ph/contracts';
import type { Principal, Role } from '@ph/contracts';
import { principalFromHeader } from './auth';
import { chaos } from './chaos';
import type { KernelConfig } from './config';
import { newTraceId, runWithContext } from './context';
import type { Pool } from './db';
import { AppError, conflict, forbidden, unauthorized, unprocessable } from './errors';
import { safeEqual } from './ids';
import { log } from './log';
import { httpRequests, metricsRegistry } from './metrics';
import { recordSpan, traceSampled } from './spans';

export type RouteAuth = 'public' | 'any' | 'service' | Role[];

export interface Ctx<P = any, Q = any, B = any> {
  req: Request;
  res: Response;
  params: P;
  query: Q;
  body: B;
  /** raw request bytes when the route is declared with rawBody */
  raw: Buffer | undefined;
  principal: Principal | null;
  traceId: string;
}

/** Returned by handlers that want a non-200 status or custom headers. */
export class Reply {
  constructor(
    public readonly status: number,
    public readonly body?: unknown,
    public readonly headers: Record<string, string> = {},
  ) {}
}
export const created = (body: unknown, headers?: Record<string, string>) => new Reply(201, body, headers);
export const accepted = (body: unknown) => new Reply(202, body);
/** The handler already wrote the response (streaming downloads). */
export const STREAMED = Symbol('streamed');

export interface RouteDef {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head';
  /** public path exactly as clients call it, e.g. /api/v1/exams/:examId/payments/fee */
  path: string;
  summary: string;
  tags?: string[];
  auth: RouteAuth;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  /** documentation only: the success response */
  response?: z.ZodType | string;
  description?: string;
  /** require the Idempotency-Key header and replay the stored response for a repeated key */
  idempotent?: boolean;
  rawBody?: boolean;
  maxBodyBytes?: number;
  handler: (c: Ctx) => Promise<unknown> | unknown;
}

export const route = (r: RouteDef): RouteDef => r;

function checkRole(auth: RouteAuth, p: Principal | null): void {
  if (auth === 'public') return;
  if (!p) throw unauthorized();
  if (auth === 'any') return;
  if (auth === 'service') {
    if (p.role !== 'service') throw forbidden('service token required');
    return;
  }
  if (p.role === 'admin' || p.role === 'service' || auth.includes(p.role)) return;
  throw forbidden(`role ${p.role} may not call this endpoint`);
}

async function withIdempotency(pool: Pool, scope: string, key: string, reqHash: string, run: () => Promise<Reply>): Promise<Reply> {
  const ins = await pool.query(`insert into idempotency_keys (scope, key, request_hash) values ($1, $2, $3) on conflict do nothing`, [scope, key, reqHash]);
  if (ins.rowCount === 1) {
    try {
      const reply = await run();
      await pool.query(`update idempotency_keys set status = $3, response = $4 where scope = $1 and key = $2`, [scope, key, reply.status, JSON.stringify(reply.body ?? null)]);
      return reply;
    } catch (e) {
      await pool.query(`delete from idempotency_keys where scope = $1 and key = $2`, [scope, key]).catch(() => undefined);
      throw e;
    }
  }
  const { rows } = await pool.query(`select request_hash, status, response from idempotency_keys where scope = $1 and key = $2`, [scope, key]);
  const row = rows[0];
  if (!row) return withIdempotency(pool, scope, key, reqHash, run);
  if (row.request_hash !== reqHash) throw unprocessable('Idempotency-Key was already used with a different request', 'IDEMPOTENCY_KEY_REUSED');
  if (row.status === null) throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'a request with this Idempotency-Key is still running');
  return new Reply(row.status, row.response, { 'idempotent-replay': 'true' });
}

export interface HttpOptions {
  cfg: KernelConfig;
  routes: RouteDef[];
  pool: Pool | null;
  ready: () => Promise<Record<string, unknown>>;
  /** extra infra endpoints (chaos controls) mounted before the API routes */
  mountInfra: (app: Express) => void;
  /** mount API routes (false for worker-only processes) */
  serveApi: boolean;
  /** mount extra express middleware (gateway proxy, static files) after the routes, before the 404 handler */
  extend?: (app: Express) => void;
}

export function createHttpApp(o: HttpOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // trace context + metrics for every request
  app.use((req, res, next) => {
    const traceId = (req.header(HEADERS.traceId) || '').slice(0, 64) || newTraceId();
    res.setHeader(HEADERS.traceId, traceId);
    const t0 = process.hrtime.bigint();
    res.on('finish', () => {
      const route = (req.route?.path as string | undefined) ?? 'unmatched';
      const secs = Number(process.hrtime.bigint() - t0) / 1e9;
      httpRequests.observe({ method: req.method, route, status: String(res.statusCode) }, secs);
      // faults and signed-in changes are always traced; reads, public lookups and the client's own mistakes (a wrong date of
      // birth, a rate-limit answer) are sampled by trace id: on result day those are millions of requests
      const readLike = req.method === 'GET' || res.locals.publicRoute === true;
      if (route !== 'unmatched' && (res.statusCode >= 500 || (!readLike && res.statusCode < 400) || traceSampled(traceId, 0.02))) {
        recordSpan({
          traceId,
          spanId: `${traceId}:${req.method}:${route}:${Date.now()}`,
          kind: 'http',
          name: `${req.method} ${route}`,
          startedAt: new Date(Date.now() - secs * 1000).toISOString(),
          durationMs: Math.round(secs * 1000),
          outcome: res.statusCode >= 500 ? 'error' : 'ok',
          attrs: { status: res.statusCode },
        });
      }
    });
    runWithContext({ traceId }, next);
  });

  // every response: no content sniffing; a response to a request that carried a bearer token is private and not stored by browsers or
  // proxies (a shared kiosk must not show the previous candidate's card on "back") unless the route sets its own Cache-Control
  app.use((req, res, next) => {
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.headers.authorization) res.setHeader('cache-control', 'private, no-store');
    next();
  });

  // a paused process behaves like a stopped one for every client
  app.use((req, res, next) => {
    if (chaos.paused && !req.path.startsWith('/_chaos') && req.path !== '/healthz') {
      res.setHeader('retry-after', '2');
      res.status(503).json({ error: { code: 'SERVICE_PAUSED', message: `${o.cfg.service} is stopped (chaos)`, retryable: true }, traceId: res.getHeader(HEADERS.traceId) });
      return;
    }
    next();
  });

  app.get('/healthz', (_req, res) => {
    if (chaos.paused) res.status(503).json({ status: 'paused', service: o.cfg.service });
    else res.json({ status: 'ok', service: o.cfg.service, instance: o.cfg.instance, role: o.cfg.role });
  });
  app.get('/readyz', async (_req, res) => {
    try {
      res.json({ status: 'ready', service: o.cfg.service, ...(await o.ready()) });
    } catch (e) {
      res.status(503).json({ status: 'not-ready', error: (e as Error).message });
    }
  });
  app.get('/metrics', async (_req, res) => {
    res.setHeader('content-type', metricsRegistry.contentType);
    res.end(await metricsRegistry.metrics());
  });
  o.mountInfra(app);

  if (o.serveApi) {
    for (const r of o.routes) {
      const parser = r.rawBody ? express.raw({ type: () => true, limit: r.maxBodyBytes ?? 5 * 1024 * 1024 }) : express.json({ limit: r.maxBodyBytes ?? 2 * 1024 * 1024 });
      app[r.method](r.path, parser, async (req: Request, res: Response) => {
        res.locals.publicRoute = r.auth === 'public';
        const traceId = (res.getHeader(HEADERS.traceId) as string) ?? newTraceId();
        let principal: Principal | null = null;
        if (r.auth === 'service' || req.header(HEADERS.serviceToken)) {
          const t = req.header(HEADERS.serviceToken);
          if (t && safeEqual(t, o.cfg.serviceToken)) principal = { sub: 'service', role: 'service' };
        }
        if (!principal) principal = principalFromHeader(req.header('authorization'), o.cfg.jwtSecret);
        checkRole(r.auth, principal);
        const ctx: Ctx = {
          req,
          res,
          params: r.params ? r.params.parse(req.params) : req.params,
          query: r.query ? r.query.parse(req.query) : req.query,
          body: r.body ? r.body.parse(req.body ?? {}) : r.rawBody ? undefined : req.body,
          raw: r.rawBody ? (req.body as Buffer) : undefined,
          principal,
          traceId,
        };
        runWithContext({ traceId, userId: principal?.sub, role: principal?.role, examId: (req.params as { examId?: string }).examId }, async () => {
          const exec = async (): Promise<Reply | typeof STREAMED> => {
            const out = await r.handler(ctx);
            if (out === STREAMED) return STREAMED;
            if (out instanceof Reply) return out;
            return new Reply(out === undefined ? 204 : 200, out);
          };
          let result: Reply | typeof STREAMED;
          if (r.idempotent && o.pool) {
            const key = req.header(HEADERS.idempotencyKey);
            if (!key) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required for this endpoint');
            const hash = createHash('sha256').update(JSON.stringify(req.body ?? null)).digest('hex');
            const scope = `${principal?.sub ?? 'anon'}:${r.method}:${req.path}`;
            result = await withIdempotency(o.pool, scope, key, hash, async () => {
              const x = await exec();
              if (x === STREAMED) throw new Error('idempotent routes cannot stream');
              return x;
            });
          } else {
            result = await exec();
          }
          if (result === STREAMED) return;
          for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);
          if (result.status === 204 || result.body === undefined) res.status(result.status).end();
          else res.status(result.status).json(result.body);
        }).catch((e) => handleError(e, req, res));
      });
    }
  }

  o.extend?.(app);

  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `no route ${req.method} ${req.path}` }, traceId: res.getHeader(HEADERS.traceId) });
  });
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => handleError(err, req, res));
  return app;
}

function handleError(err: unknown, req: Request, res: Response): void {
  const traceId = res.getHeader(HEADERS.traceId);
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: { code: 'VALIDATION', message: 'request validation failed', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      traceId,
    });
    return;
  }
  if (err instanceof AppError) {
    if (err.status >= 500) log().error({ err: err.message, path: req.path }, 'request failed');
    if (err.code === 'IDEMPOTENCY_IN_PROGRESS') res.setHeader('retry-after', '1');
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details }, traceId });
    return;
  }
  const bodyErr = err as { type?: string; status?: number };
  if (bodyErr?.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body too large' }, traceId });
    return;
  }
  if (bodyErr?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'BAD_JSON', message: 'request body is not valid JSON' }, traceId });
    return;
  }
  // anything else the framework itself refused as the client's mistake (an undecodable URL such as /exams/%, a bad charset, an
  // unsupported encoding) carries a 4xx status: answer with it instead of calling it an internal error
  const clientStatus = (err as { status?: number; statusCode?: number } | null)?.status ?? (err as { statusCode?: number } | null)?.statusCode;
  if (typeof clientStatus === 'number' && clientStatus >= 400 && clientStatus < 500) {
    res.status(clientStatus).json({ error: { code: 'BAD_REQUEST', message: 'the request could not be understood' }, traceId });
    return;
  }
  // a value the database refuses to store or compare (SQLSTATE class 22: a NUL byte, a malformed uuid or number, an out-of-range
  // integer) came from the request: it is a client error, not an internal one
  const sqlState = (err as { code?: unknown } | null)?.code;
  if (typeof sqlState === 'string' && /^22[0-9A-Z]{3}$/.test(sqlState)) {
    res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'a value in the request is not acceptable' }, traceId });
    return;
  }
  // a database that is overloaded, restarting or unreachable is a reason to come back in a moment (back-pressure), not an internal
  // error: 503 with Retry-After, the same envelope as every other transient refusal, and nothing about the connection in the body
  if (isDatabaseUnavailable(err)) {
    log().warn({ err: (err as Error)?.message, path: req.path }, 'database unavailable');
    res.setHeader('retry-after', '2');
    res.status(503).json({ error: { code: 'BUSY', message: 'the service is busy, retry in a moment', retryable: true }, traceId });
    return;
  }
  // a component this one calls over HTTP that is gone, restarting, paused or too slow (the operator API and the staging of a result
  // call others): the caller can come back in a moment, and nothing about the callee's address or error is in the body
  if (isUpstreamUnavailable(err)) {
    log().warn({ err: (err as Error)?.message, path: req.path }, 'upstream unavailable');
    res.setHeader('retry-after', '2');
    res.status(503).json({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'a component this request depends on did not answer, retry in a moment', retryable: true }, traceId });
    return;
  }
  log().error({ err: (err as Error)?.stack ?? String(err), path: req.path }, 'unhandled request error');
  res.status(500).json({ error: { code: 'INTERNAL', message: 'internal error' }, traceId });
}

/** pool exhausted / connect timeout, a connection cut by a restart, Postgres starting up, shutting down or out of connections, or not listening at all */
export function isDatabaseUnavailable(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; syscall?: unknown } | null;
  if (!e) return false;
  const code = typeof e.code === 'string' ? e.code : '';
  if (/^(57P0[123]|53300|08[0-9A-Z]{3})$/.test(code)) return true;
  if ((code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT') && e.syscall === 'connect') return true;
  return typeof e.message === 'string' && /^(Connection terminated (due to connection timeout|unexpectedly)|timeout exceeded when trying to connect|Client has encountered a connection error and is not queryable)/.test(e.message);
}

/**
 * A call to another component that got no answer (refused, reset, timed out: undici's "fetch failed", a TimeoutError, the client's open
 * circuit breaker) or was told "unavailable" (502 / 503 / 504: a paused or restarting component). Matched by name so that this file
 * does not import the HTTP client.
 */
export function isUpstreamUnavailable(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown; status?: unknown } | null;
  if (!e) return false;
  if (e.name === 'TransientError' || e.name === 'TimeoutError') return true;
  if (e.name === 'HttpError') return e.status === 502 || e.status === 503 || e.status === 504;
  return e.name === 'TypeError' && e.message === 'fetch failed';
}

export { conflict };
