import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeClock } from '@ph/kernel';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { routes as keysRoutes } from '../../services/keys/routes';
import { buildRoutes as scoringRoutes } from '../../services/scoring/routes';

/** docs/openapi.yaml is generated from the route definitions: every one must be documented and convertible. */
describe('keys + scoring: every route is documented by its zod schemas', () => {
  const ctx = { pool: null, clock: new FakeClock(), cfg: { serviceToken: 'x' } } as unknown as ServiceContext;
  const all: Array<[string, RouteDef[]]> = [
    ['keys', keysRoutes(ctx)],
    ['scoring', scoringRoutes(ctx, { scanningCoverage: async () => ({ complete: true }), keysLatest: async () => ({ latestVersion: 1, finalVersion: 1, latestIsFinal: true }) })],
  ];
  for (const [name, routes] of all) {
    it(`${name}: ${routes.length} routes have summary, tags, public paths, and convertible schemas`, () => {
      expect(routes.length).toBeGreaterThan(8);
      const seen = new Set<string>();
      for (const r of routes) {
        const id = `${r.method.toUpperCase()} ${r.path}`;
        expect(seen.has(id), `duplicate route ${id}`).toBe(false);
        seen.add(id);
        expect(r.summary.length, id).toBeGreaterThan(10);
        expect(r.tags?.length, id).toBeGreaterThan(0);
        expect(r.path.startsWith('/api/v1/exams/:examId/') || r.path.startsWith('/internal/exams/:examId/'), id).toBe(true);
        if (r.path.startsWith('/internal/')) expect(r.auth, id).toBe('service');
        for (const schema of [r.params, r.query, r.body]) if (schema) expect(() => z.toJSONSchema(schema as z.ZodType, { io: 'input' }), id).not.toThrow();
        if (r.method === 'post' || r.method === 'put') expect(r.description || r.summary, id).toBeTruthy();
      }
    });
  }
  it('no route is reachable with the wrong role by construction: staff-only paths never list "candidate" and candidate paths never list staff roles', () => {
    for (const [, routes] of all) {
      for (const r of routes) {
        if (!Array.isArray(r.auth)) continue;
        const candidateRoute = r.auth.includes('candidate');
        if (candidateRoute) expect(r.auth, `${r.method} ${r.path}`).toEqual(['candidate']);
      }
    }
  });
});
