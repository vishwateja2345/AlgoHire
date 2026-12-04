import express from 'express';
import type { Express, Request, RequestHandler, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { GATEWAY_ROUTES, HEADERS, serviceUrl } from '@ph/contracts';
import type { ServiceName } from '@ph/contracts';
import { hitWindow } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';

/**
 * Edge: one public origin for the SPA and every API. The route table lives in the contracts so what
 * a service documents is exactly what clients call (no path rewriting). The gateway is stateless:
 * it adds trace ids, a coarse per-IP rate limit and nothing else - authorisation is enforced by the
 * services themselves (defence in depth), never trusted to the edge alone.
 */
export function mountEdge(app: Express, ctx: ServiceContext): void {
  const limit = Number(process.env.RATE_LIMIT_PER_MIN ?? 6000);
  const proxies = new Map<ServiceName, RequestHandler>();

  const proxyFor = (service: ServiceName): RequestHandler => {
    let p = proxies.get(service);
    if (!p) {
      p = createProxyMiddleware({
        target: serviceUrl(service),
        changeOrigin: true,
        xfwd: true,
        proxyTimeout: 60_000,
        timeout: 60_000,
        on: {
          proxyReq: (proxyReq, _req, res) => {
            const tid = (res as Response).getHeader?.(HEADERS.traceId);
            if (tid) proxyReq.setHeader(HEADERS.traceId, String(tid));
          },
          error: (err, _req, res) => {
            const r = res as Response;
            if (!r.headersSent && typeof r.status === 'function') {
              r.status(502).json({ error: { code: 'UPSTREAM_UNAVAILABLE', message: `${service} is not reachable`, details: (err as Error).message } });
            }
          },
        },
      }) as unknown as RequestHandler;
      proxies.set(service, p);
    }
    return p;
  };

  app.use(async (req: Request, res: Response, next) => {
    if (!req.path.startsWith('/api/v1/')) return next();
    const hit = GATEWAY_ROUTES.find((r) => r.match.test(req.originalUrl.split('?')[0]!));
    if (!hit) return next();
    try {
      const n = await hitWindow(ctx.redis, `ip:${req.ip}`, 60);
      if (n > limit) {
        res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'too many requests from this address' } });
        return;
      }
    } catch {
      /* redis trouble must not take the edge down */
    }
    proxyFor(hit.service)(req, res, next);
  });

  // single-page app (built by `npm run build:web`), history-API fallback for client routes
  const dist = process.env.WEB_DIST ?? path.resolve(process.cwd(), 'web', 'dist');
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: (res, file) => file.endsWith('.html') && res.setHeader('cache-control', 'no-cache') }));
    app.get(/^\/(?!api\/|healthz|readyz|metrics|_chaos).*/, (_req, res) => {
      res.setHeader('cache-control', 'no-cache');
      res.sendFile(path.join(dist, 'index.html'));
    });
    ctx.log.info({ dist }, 'serving web app');
  } else {
    ctx.log.warn({ dist }, 'web app not built; gateway serves the API only');
  }
}
