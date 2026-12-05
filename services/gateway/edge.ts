import express from 'express';
import type { Express, Request, RequestHandler, Response } from 'express';
import fs from 'node:fs';
import { globalAgent as httpAgent } from 'node:http';
import { globalAgent as httpsAgent } from 'node:https';
import path from 'node:path';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { GATEWAY_ROUTES, HEADERS, serviceUrl } from '@ph/contracts';
import type { ServiceName } from '@ph/contracts';
import { hitWindow, principalFromHeader } from '@ph/kernel';
import type { ServiceContext } from '@ph/kernel';

/**
 * Edge: one public origin for the SPA and every API. The route table lives in the contracts so what
 * a service documents is exactly what clients call (no path rewriting). The gateway is stateless:
 * it adds trace ids, a coarse rate limit and nothing else - authorisation is enforced by the
 * services themselves (defence in depth), never trusted to the edge alone.
 *
 * The rate limit is per ADDRESS for a caller that is not signed in (login, registration, public lookups: nothing else identifies them)
 * and per ACCOUNT for a caller whose token verifies. A college lab or an office is one address with hundreds of people in it, and the
 * scan hubs of one agency may share an uplink: one budget per address would make them throttle each other. A token that does not
 * verify is treated as no token, so it can never buy a bigger budget than an anonymous caller.
 */
/**
 * What the single-page app needs and nothing more: its own scripts, styles (React writes inline style attributes), fonts and
 * requests; images from itself, data: and blob: (the verifier's QR, photo previews); no plugins, no other site's framing, no
 * base-tag or form hijacking. Sent with the HTML document only: a strict policy on a PDF response can stop the browser's own viewer.
 */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function mountEdge(app: Express, ctx: ServiceContext): void {
  // requests a minute: one address that is not signed in | one signed-in account | one scan hub or service account
  const limit = Number(process.env.RATE_LIMIT_PER_MIN ?? 6000);
  const accountLimit = Number(process.env.RATE_LIMIT_ACCOUNT_PER_MIN ?? 6000);
  const machineLimit = Number(process.env.RATE_LIMIT_MACHINE_PER_MIN ?? 60_000);
  const proxies = new Map<ServiceName, RequestHandler>();
  // How many reverse proxies (load balancer, Caddy) sit in front of this gateway and append to X-Forwarded-For. 0 = the TCP peer
  // IS the client. Whatever the client itself put in the header is never believed: it would let anyone pick their own address and
  // so walk around every per-address limit (login, registration, public lookups).
  const trustedHops = Math.max(0, Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? '0', 10) || 0);

  app.use((req: Request, _res: Response, next) => {
    const peer = req.socket.remoteAddress ?? 'unknown';
    const chain = [...String(req.headers['x-forwarded-for'] ?? '').split(','), peer].map((h) => h.trim()).filter(Boolean);
    req.headers['x-forwarded-for'] = chain[Math.max(0, chain.length - 1 - trustedHops)]!;
    delete req.headers['x-real-ip'];
    next();
  });

  // baseline browser protections on every response (the web app and the API): no framing by other sites, no referrer leaking
  // paths to other origins, and only this site may use the camera (the admit-card verifier scans a QR code with it)
  app.use((_req: Request, res: Response, next) => {
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('permissions-policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    next();
  });

  const proxyFor = (service: ServiceName): RequestHandler => {
    let p = proxies.get(service);
    if (!p) {
      const target = serviceUrl(service);
      p = createProxyMiddleware({
        target,
        agent: new URL(target).protocol === 'https:' ? httpsAgent : httpAgent,
        changeOrigin: true,
        xfwd: true,
        proxyTimeout: 60_000,
        timeout: 60_000,
        on: {
          proxyReq: (proxyReq, _req, res) => {
            const tid = (res as Response).getHeader?.(HEADERS.traceId);
            if (tid) proxyReq.setHeader(HEADERS.traceId, String(tid));
            // the service token is an internal credential: it is never honoured when it arrives from outside
            proxyReq.removeHeader(HEADERS.serviceToken);
          },
          error: (err, _req, res) => {
            const r = res as Response;
            if (!r.headersSent && typeof r.status === 'function') {
              ctx.log.warn({ service, err: (err as Error).message }, 'upstream not reachable');
              r.setHeader('retry-after', '2');
              // same envelope as every other error; the cause (an internal address and port) stays in our log
              r.status(502).json({ error: { code: 'UPSTREAM_UNAVAILABLE', message: `${service} is not reachable right now; retry shortly`, retryable: true }, traceId: r.getHeader(HEADERS.traceId) });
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
    if (!ctx.cfg.demoMode && /^\/api\/v1\/auth\/(?:demo-accounts|mint)\/?$/i.test(req.path)) {
      res.status(404).json({ error: { code: 'DEMO_DISABLED', message: 'Test accounts are disabled in this environment.' }, traceId: res.getHeader(HEADERS.traceId) });
      return;
    }
    const hit = GATEWAY_ROUTES.find((r) => r.match.test(req.originalUrl.split('?')[0]!));
    if (!hit) return next();
    try {
      const who = principalFromHeader(req.headers.authorization, ctx.cfg.jwtSecret);
      const key = who ? `acct:${who.sub}` : `ip:${req.ip}`;
      const max = !who ? limit : who.role === 'hub' || who.role === 'service' ? machineLimit : accountLimit;
      const n = await hitWindow(ctx.redis, key, 60);
      if (n > max) {
        // the counter is a fixed one-minute window: the caller may try again when the next one starts
        res.setHeader('retry-after', String(60 - (Math.floor(Date.now() / 1000) % 60)));
        res.status(429).json({ error: { code: 'RATE_LIMITED', message: who ? 'too many requests from this account' : 'too many requests from this address', retryable: true }, traceId: res.getHeader(HEADERS.traceId) });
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
    app.get(/^\/(?!api\/|internal\/|healthz|readyz|metrics|_chaos).*/, (_req, res) => {
      res.setHeader('cache-control', 'no-cache');
      res.setHeader('content-security-policy', APP_CSP);
      res.sendFile(path.join(dist, 'index.html'));
    });
    ctx.log.info({ dist }, 'serving web app');
  } else {
    ctx.log.warn({ dist }, 'web app not built; gateway serves the API only');
  }
}
