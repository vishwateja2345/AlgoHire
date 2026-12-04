import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RouteDef, ServiceContext } from '@ph/kernel';
import { routes as applicationRoutes } from '../../services/applications/routes';
import { routes as identityRoutes } from '../../services/identity/routes';

/**
 * docs/openapi.yaml is generated from the route definitions by a script that calls each service's `routes(ctx)` factory
 * (possibly with a stub context) and converts the zod schemas. Both steps must work for every route of these two services.
 */
const services: Array<[string, (ctx: ServiceContext) => RouteDef[], string[]]> = [
  ['applications', applicationRoutes, ['/api/v1/exams', '/api/v1/exams/:examId/applications/me', '/api/v1/exams/:examId/applications/seed', '/api/v1/exams/:examId/applications/export']],
  ['identity', identityRoutes, ['/api/v1/auth/register', '/api/v1/auth/login', '/api/v1/auth/mint']],
];

describe.each(services)('%s routes as documentation', (_name, factory, mustHave) => {
  it('can be built without a service context (the generator may pass nothing or a stub)', () => {
    expect(() => factory(undefined as unknown as ServiceContext)).not.toThrow();
    expect(() => factory({} as ServiceContext)).not.toThrow();
  });

  const defs = factory({} as ServiceContext);

  it('every route is documented: summary, tags, an auth rule, unique method + path', () => {
    const seen = new Set<string>();
    for (const r of defs) {
      expect(r.summary.length, r.path).toBeGreaterThan(8);
      expect(r.tags?.length, r.path).toBeGreaterThan(0);
      expect(r.auth, r.path).toBeDefined();
      const key = `${r.method} ${r.path}`;
      expect(seen.has(key), `duplicate route ${key}`).toBe(false);
      seen.add(key);
    }
    for (const p of mustHave) expect(defs.some((r) => r.path === p), p).toBe(true);
  });

  it('every params / query / body / response schema converts to JSON Schema without special options', () => {
    for (const r of defs) {
      for (const [part, schema] of [['params', r.params], ['query', r.query], ['body', r.body], ['response', typeof r.response === 'string' ? undefined : r.response]] as const) {
        if (!schema) continue;
        expect(() => z.toJSONSchema(schema as z.ZodType, { io: part === 'response' ? 'output' : 'input' }), `${r.method} ${r.path} ${part}`).not.toThrow();
      }
    }
  });

  it('paths follow the public conventions: /api/v1/... for clients, /internal/... only for service calls', () => {
    for (const r of defs) {
      if (r.path.startsWith('/internal/')) expect(r.auth, r.path).toBe('service');
      else expect(r.path.startsWith('/api/v1/'), r.path).toBe(true);
    }
  });
});

describe('route table specifics', () => {
  it('candidate routes only accept candidates; staff routes name the narrowest roles', () => {
    const find = (m: string, p: string) => applicationRoutes({} as ServiceContext).find((r) => r.method === m && r.path === p)!;
    for (const [m, p] of [['get', '/api/v1/exams/:examId/applications/me'], ['put', '/api/v1/exams/:examId/applications/me'], ['post', '/api/v1/exams/:examId/applications/me/submit']] as const) {
      expect(find(m, p).auth).toEqual(['candidate']);
    }
    expect(find('post', '/api/v1/exams/:examId/applications/:candidateId/withdraw').auth).toEqual(['controller']);
    expect(find('get', '/api/v1/exams/:examId/applications/summary').auth).toEqual(['controller', 'helpdesk', 'results_officer']);
    expect(find('get', '/api/v1/exams/:examId/applications/lookup').auth).toEqual(['helpdesk']);
    expect(find('get', '/api/v1/exams/:examId/applications/export').auth).toEqual(['admin']);
    expect(find('get', '/api/v1/exams/:examId/applications/export').summary).toMatch(/DEMO\/TEST ONLY/);
    expect(find('post', '/api/v1/exams/:examId/applications/seed').auth).toEqual(['admin']);
    expect(find('put', '/api/v1/exams/:examId/applications/me/photo').rawBody).toBe(true);
    expect(find('put', '/api/v1/exams/:examId/applications/me/photo').maxBodyBytes).toBe(1_048_576);
  });

  it('the "me" withdraw route is registered before the generic :candidateId route (otherwise "me" would be a candidate id)', () => {
    const defs = applicationRoutes({} as ServiceContext);
    const me = defs.findIndex((r) => r.path === '/api/v1/exams/:examId/applications/me/withdraw');
    const generic = defs.findIndex((r) => r.path === '/api/v1/exams/:examId/applications/:candidateId/withdraw');
    expect(me).toBeGreaterThanOrEqual(0);
    expect(me).toBeLessThan(generic);
  });
});
