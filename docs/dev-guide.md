# Developer guide: how a ParikshaHub service is built

This is the contract every service follows. Read it before touching a service; the kernel
([`libs/kernel`](../libs/kernel/src)) does the hard distributed-systems parts so service code can stay about the domain.

## Layout

```
libs/contracts   event catalogue (zod, versions, up/down-casts), queue topology, roles, service ports, gateway route table
libs/kernel      config, clock, trace context, outbox/inbox, broker, consumers, http routes, redis helpers, s3, chaos, loops
libs/domain      pure domain logic with no I/O (allocation, scoring, normalisation, ranking, selection, OMR codec)
services/<svc>   main.ts  schema.ts  routes.ts  handlers.ts  (domain.ts)  drizzle/   <- one database, one role, one process type
simulators/*     fake payment gateway, SMS vendor, WhatsApp vendor, scan hub, department endpoint (+ legacy-consumer fixture)
scenarios/       the 18 brief scenarios as code + runner CLI + invariant checks + independent oracles
tests/           unit | property | integration | scenarios   (vitest projects)
```

Services import only `@ph/contracts`, `@ph/kernel`, `@ph/domain` and their own files. **Never import another service's code and never connect to another service's database**
(each service has its own Postgres role; the credentials would not open it anyway). Services cooperate through events, job queues, and
read-only internal HTTP queries (`auth: 'service'`).

## Booting a service

```ts
// services/foo/main.ts
import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import { consumers } from './handlers';
import { routes } from './routes';
void runService({ name: 'foo', port: SERVICE_PORTS.foo, routes, consumers, buckets: ['foo-bucket'], start: async (ctx) => { /* loops */ } });
```

`routes` and `consumers` may be plain arrays or factories `(ctx: ServiceContext) => ...`. `ServiceContext` gives `cfg, log, pool (pg), redis, broker, clock, store (S3), isApi, isWorker`.
`ROLE=api|worker|all`: `ConsumerSpec.runOn` places a consumer on the API process, the worker process or both (default both). Heavy consumers: `runOn: 'worker'`.
Every role runs the outbox relay (one leader per database via advisory lock), `/healthz`, `/readyz`, `/metrics` and `/_chaos/*`.
Migrations are applied at boot from `services/<svc>/drizzle`.

**No top-level `await`** anywhere (the bundle is CJS).

## Database & migrations

* Each service has its own database `<svc>` and role `svc_<svc>`. Defaults point to the local compose stack (`postgres://svc_<svc>:svc_<svc>@localhost:5432/<svc>`).
* `services/<svc>/schema.ts` defines tables with drizzle (`drizzle-orm/pg-core`) and must start with
  `export * from '../../libs/kernel/src/kernel-schema';` (outbox, inbox, idempotency_keys). Use relative imports in schema files (drizzle-kit does not read tsconfig paths).
* Generate migrations: `node scripts/db-generate.mjs <svc> --name <short_name>` (commit the SQL + meta). Constraints that carry invariants (unique, check, partial unique indexes)
  belong in the schema so the **database** enforces them.
* Use raw SQL through `ctx.pool` / the transaction client for hot paths (bulk `INSERT ... SELECT FROM unnest($1::text[], ...)`, `ON CONFLICT`, `FOR UPDATE SKIP LOCKED`).
* Every table that is exam-scoped has an `exam_id text not null` column.

Reset a dev database after schema changes (nothing is deployed yet):
`docker compose exec -T postgres psql -U ph -d postgres -c "drop database <svc> with (force)" -c "create database <svc> owner svc_<svc>"` and delete `services/<svc>/drizzle`, then regenerate.

## Events and jobs

* **Emit inside the same transaction that changes state**: `await emit(tx, { type: 'seat.assigned', examId, payload })` (payload is validated against `libs/contracts/src/events.ts`).
  Outside a transaction pass `ctx.pool`. Never publish to the broker directly from business code.
* **Jobs** (work for a worker): `await enqueue(tx, { queue: QUEUES.jobsCardsRender, examId, payload, priority: 9 })`. Priority queues exist where the contracts say so.
* Contracts are shared and fixed. If you need a field that is missing, add it as **optional** in `libs/contracts/src/events.ts` and report it. Do not rename or remove fields.
* **Consumers**: `ConsumerSpec { queue: QUEUES.x, handler(env, ctx) }`. The handler runs inside a transaction together with the inbox row, so a redelivered message is a no-op
  and `ctx.db` is the transaction client (use it for state changes and `emit`). `env.payload` is already validated and upcast to the current shape.
  * throw `PermanentError` for messages that can never succeed (goes to the DLQ at once), `TransientError`/anything else to retry with back-off.
  * Handlers must be safe when events arrive **twice, late, out of order**. Carry monotonic versions in aggregates (`assignmentVersion`, `photo.version`, `revision`) and apply only newer ones.
  * For handlers that call external systems (vendors, HTTP), pass `inbox: false` and make the effect idempotent yourself.
  * `exam.created` may arrive after other events of that exam: upsert, do not assume.
* **Bulk** pipelines use batch-shaped events (`items: [...]`, 200-500 per event). Do not emit one event per candidate for 9 lakh candidates.
* Periodic work: `startLoop(ctx, 'name', intervalMs, fn, { exclusive: true })` inside `start`.

## HTTP routes

```ts
route({ method: 'post', path: '/api/v1/exams/:examId/payments/fee', summary: '...', tags: ['Payments'], auth: ['candidate'],
        params: z.object({ examId: z.string() }), body: z.object({...}), idempotent: true,
        handler: async (c) => { ...; return created({...}); } })
```

* Paths are the **public** paths (the gateway forwards without rewriting; see `GATEWAY_ROUTES` in contracts). `/internal/...` routes use `auth: 'service'` and are never exposed through the gateway.
* `auth`: `'public' | 'any' | 'service' | Role[]`. `admin` passes every role check. The handler is responsible for **ownership**: a candidate may only touch their own records
  (`c.principal!.sub` is the candidate id). Return 404 (not 403) for other people's resources so existence is not leaked.
* Return a plain object (200), `created(...)` (201), `accepted(...)` (202), `new Reply(status, body, headers)`, or `STREAMED` after writing to `c.res`.
  `idempotent: true` makes `Idempotency-Key` mandatory and replays the stored response.
* Throw `AppError` helpers (`badRequest`, `notFound`, `conflict`, `forbidden`, `unprocessable`, `tooEarly`...). Validation errors become 400 automatically.
* The zod schemas in `route(...)` are the documentation: `docs/openapi.yaml` is generated from them.

## Time

Never call `Date.now()`/`new Date()` for business decisions. Use `ctx.clock.now(examId)` / `clock.iso(examId)`; the clock can be moved per exam through `POST /api/v1/ops/clock`
so publication minutes, retry horizons and deadlines are testable without waiting. (`Date.now()` is fine for measuring durations.)

## Money, marks, ids

* Money is integer **paise**. Marks are integer **hundredths** (`+100`, `-25`) so sums are exact.
* Candidate id: uuid. Roll number: `SG26` + 6 digits (assigned by applications). Centres `C-001`.., districts `D01`.., departments `dept-01`.., posts `dept-01-P1`.. (see seeding).
* Object storage buckets: `photos` (applications), `cards` (admitcards), `sheets` (scanning). Keep object keys in the database, never the bytes.

## Observability

Every request/message carries a trace id (`x-trace-id` header, `traceId` in the envelope) propagated automatically by the kernel; logs are JSON with `traceId`.
`GET /api/v1/history/trace/:traceId` (ledger) shows events and handler spans across services for one trace.

## Fault injection

`POST /_chaos/crash-after {messages, where}` on any process SIGKILLs it after N handled messages (`where: 'after-handler'` = effects committed, message not acked yet).
`POST /_chaos/pause|resume` makes it behave like a stopped service. Needs the `x-service-token` header. Workers answer on the same port as their service.

## Invariants endpoint

Each DB-owning service exposes `GET /internal/exams/:examId/invariants` returning
`{ service, checks: [{ id, name, ok, detail }] }` computed from its own database. The scenario runner and the gateway aggregate these.

## Tests

* `tests/unit/*.test.ts`: pure logic. `tests/property/*.test.ts`: fast-check generated sequences. `tests/integration/*.test.ts`: real Postgres via `createTestDb('<svc>')`
  (applies the service's real migrations to a throw-away database) and optionally Redis/RabbitMQ on localhost.
* `npx vitest run --project unit` etc. Infra: `docker compose up -d postgres redis rabbitmq seaweedfs`.
* Type-check: `npx tsc --noEmit -p tsconfig.json`.

## Running one service locally

`npx tsx services/<svc>/main.ts` (env defaults point at localhost infra; override `PORT`, `ROLE`, `DATABASE_URL`...). Bundle everything: `node scripts/build.mjs` -> `dist/`.

## Running the whole platform without rebuilding images

Faster than `docker compose up --build` while developing: keep only the data stores in containers and run the bundled services as local processes.

```bash
docker compose up -d postgres redis rabbitmq seaweedfs   # data stores + broker + object store
node scripts/build.mjs                                   # esbuild: services, simulators, scenario runner, load test (~0.5 s)
node scripts/dev-stack.mjs up                            # every service and simulator, logs in /tmp/ph-dev/<name>.log
node scripts/dev-stack.mjs status                        # pid + /healthz of each component
node scripts/dev-stack.mjs restart payments              # after rebuilding one component
node scripts/dev-stack.mjs down                          # stop everything
npm run dev -w web                                       # the SPA on :5173 (proxies /api to the gateway on :8080); add ?mock=1 for canned data
```

The scenario runner works the same against either way of running the stack: `node dist/scenarios/cli.js run 4 --seed 7 --scale small` (`--base` or `BASE_URL` to point elsewhere).

Scenarios 19-22 go beyond the brief; 19, 20 and 21 are meant to be run on a stack nobody else is using, because two of them disturb it on purpose (**22**, the exam-day check-in at a centre door, disturbs nothing: it provisions its own exam, issues its cards, checks them at the door as a centre account would, replaces and withdraws a card, lets a second, offline device send its attendance late and out of order against a last-write-wins model, closes the shift, and ends with the authorisation and privacy checks): **19** the privacy and authorisation matrix (every route of every service against every kind of principal, found by reading the route tables; hostile requests only, nothing is stopped), **20** rolling outages and back-pressure (every component is stopped for a few seconds in turn, the consumers of a queue are paused, the SMS vendor is switched off and then throttled; `HARDENING_GATEWAY_OUTAGE=0` skips the restart of the gateway, `HARDENING_INFRA=rabbitmq,redis` adds a restart of the broker / cache container) and **21** a seeded chaos soak (a random schedule of applicant actions interleaved with random faults, then the independent oracles; it prints the schedule, `--seed N` replays it, `SOAK_PREFIX=k` runs its first k steps, and on a failure it bisects to the shortest failing prefix; see the header of `scenarios/scenarios/21-chaos-soak.ts` for every `SOAK_*` knob). All three wait for background work with generous timeouts that scale with `HARDENING_PATIENCE` (default 3) and stop components with the supervisor (`SCENARIO_PROCESS_CONTROL=compose` uses `docker compose stop`, `none` falls back to the chaos API's pause).
