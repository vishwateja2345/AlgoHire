// Generates docs/openapi.yaml from the route declarations of every service (the zod schemas ARE the spec).
//   npm run docs:openapi
// Each service main.ts is imported with PH_DUMP_SERVICE_DEF=1, which makes runService() record its
// definition instead of booting; routes factories are evaluated with a stub context.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { GATEWAY_ROUTES, SERVICE_PORTS } from '@ph/contracts';
import type { RouteDef, ServiceDef } from '@ph/kernel';

process.env.PH_DUMP_SERVICE_DEF = '1';

const root = process.cwd();
const stub: any = new Proxy(function noop() {}, {
  get: (_t, p) => (p === 'then' ? undefined : p === Symbol.toPrimitive ? () => 'stub' : stub),
  apply: () => stub,
});

const json = (s: z.ZodType | undefined): Record<string, unknown> | undefined => {
  if (!s) return undefined;
  try {
    const { $schema, ...rest } = z.toJSONSchema(s, { unrepresentable: 'any', io: 'input' }) as Record<string, unknown>;
    void $schema;
    return rest;
  } catch {
    return { type: 'object' };
  }
};

const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

interface Collected {
  service: string;
  route: RouteDef;
}

async function collect(): Promise<Collected[]> {
  const out: Collected[] = [];
  const groups = ['services', 'simulators'];
  for (const g of groups) {
    for (const name of readdirSync(path.join(root, g)).sort()) {
      const main = path.join(root, g, name, 'main.ts');
      if (!existsSync(main)) continue;
      (globalThis as { __phServiceDefs?: ServiceDef[] }).__phServiceDefs = [];
      try {
        await import(main);
      } catch (e) {
        console.warn(`! skipped ${g}/${name}: ${(e as Error).message.split('\n')[0]}`);
        continue;
      }
      const defs = (globalThis as { __phServiceDefs?: ServiceDef[] }).__phServiceDefs ?? [];
      for (const d of defs) {
        const routes = typeof d.routes === 'function' ? d.routes(stub) : (d.routes ?? []);
        for (const r of routes) out.push({ service: g === 'services' ? name : `sim:${name}`, route: r });
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const all = await collect();
  const paths: Record<string, Record<string, unknown>> = {};
  const tagDescriptions = new Map<string, string>();
  let count = 0;
  for (const { service, route: r } of all) {
    if (r.path.startsWith('/internal/') || service.startsWith('sim:')) continue; // internal + simulator control planes are documented elsewhere
    const gatewayTarget = GATEWAY_ROUTES.find(({ match }) => match.test(r.path))?.service;
    if (service !== 'gateway' && gatewayTarget !== service) continue;
    const params = [...r.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]!);
    const pschema = json(r.params) as { properties?: Record<string, unknown> } | undefined;
    const parameters: unknown[] = params.map((n) => ({ name: n, in: 'path', required: true, schema: (pschema?.properties?.[n] as object) ?? { type: 'string' } }));
    const qschema = json(r.query) as { properties?: Record<string, unknown>; required?: string[] } | undefined;
    for (const [n, sch] of Object.entries(qschema?.properties ?? {})) parameters.push({ name: n, in: 'query', required: (qschema?.required ?? []).includes(n), schema: sch });
    if (r.idempotent) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' }, description: 'Repeating the key replays the stored response; the same key with a different body is rejected (422).' });
    const roles = r.auth === 'public' ? 'public' : r.auth === 'any' ? 'any authenticated user' : r.auth === 'service' ? 'internal' : r.auth.join(', ') + ' (admin always)';
    const op: Record<string, unknown> = {
      operationId: `${r.method}_${r.path.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
      summary: r.summary,
      description: [r.description, `**Roles:** ${roles}.`, `Served by \`${service}\`.`].filter(Boolean).join('\n\n'),
      tags: r.tags?.length ? r.tags : [service],
      parameters,
      responses: {
        '200': { description: typeof r.response === 'string' ? r.response : 'OK', ...(r.response && typeof r.response !== 'string' ? { content: { 'application/json': { schema: json(r.response) } } } : {}) },
        '400': { $ref: '#/components/responses/Error' },
        ...(r.auth !== 'public' ? { '401': { $ref: '#/components/responses/Error' }, '403': { $ref: '#/components/responses/Error' } } : {}),
      },
      'x-roles': r.auth === 'public' ? [] : r.auth,
    };
    if (r.auth !== 'public') op.security = [{ bearerAuth: [] }];
    if (r.rawBody) op.requestBody = { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
    else if (r.body) op.requestBody = { required: true, content: { 'application/json': { schema: json(r.body) } } };
    const key = toOpenApiPath(r.path);
    if (paths[key]?.[r.method]) throw new Error(`Duplicate gateway operation ${r.method.toUpperCase()} ${key}`);
    (paths[key] ??= {})[r.method] = op;
    for (const t of (op.tags as string[])) if (!tagDescriptions.has(t)) tagDescriptions.set(t, '');
    count++;
  }
  const doc = {
    openapi: '3.1.0',
    info: {
      title: 'ParikshaHub API',
      version: '1.0.0',
      description:
        'Every public and department endpoint of the platform, served on one origin by the gateway. Generated from the route declarations (zod schemas) of each service — `npm run docs:openapi`.\n\n' +
        '**Authentication:** `Authorization: Bearer <JWT>` from `POST /api/v1/auth/login`. Roles are listed per operation (`x-roles`); `admin` passes every role check. Candidates can only reach their own records (other people\'s resources answer 404).\n\n' +
        '**Errors:** `{ "error": { "code", "message", "details"? }, "traceId" }`. The `x-trace-id` response header identifies the request across every service (`GET /api/v1/history/trace/{traceId}`).\n\n' +
        '**Idempotency:** mutating endpoints marked with an `Idempotency-Key` header replay the stored response for a repeated key.\n\n' +
        '**Department notifications** are *pushed* to the department\'s webhook (signed; see events.md §4) and can be *pulled* from `GET /api/v1/exams/{examId}/departments/{deptId}/feed`.',
    },
    servers: [{ url: 'http://localhost:8080', description: 'Local compose stack' }],
    tags: [...tagDescriptions.keys()].sort().map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      responses: { Error: { description: 'Error', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} }, required: ['code', 'message'] }, traceId: { type: 'string' } } } } } } },
    },
    'x-service-ports': SERVICE_PORTS,
  };
  writeFileSync(path.join(root, 'docs/openapi.yaml'), YAML.stringify(doc, { lineWidth: 0 }));
  console.log(`docs/openapi.yaml written: ${Object.keys(paths).length} paths, ${count} operations from ${new Set(all.map((a) => a.service)).size} components`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
