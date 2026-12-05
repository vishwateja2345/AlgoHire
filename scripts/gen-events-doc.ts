// Generates docs/events.md from the contracts (the code is the source of truth, the document cannot drift).
//   npm run docs:events
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ALL_QUEUES, EVENTS_EXCHANGE, JOBS_EXCHANGE, RETRY, SERVICE_PORTS, bindingKeys, eventTable, registry } from '@ph/contracts';

type J = Record<string, any>;

/** Render a JSON Schema as a compact TypeScript-like shape. */
function shape(s: J, depth = 0): string {
  const pad = '  '.repeat(depth);
  if (!s) return 'unknown';
  if (s.anyOf) {
    const parts = s.anyOf.map((x: J) => shape(x, depth));
    return parts.join(' | ');
  }
  if (s.enum) return s.enum.map((v: unknown) => JSON.stringify(v)).join(' | ');
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (Array.isArray(s.type)) return s.type.map((t: string) => shape({ ...s, type: t }, depth)).join(' | ');
  switch (s.type) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return s.type === 'integer' ? 'int' : 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array':
      return `${shape(s.items ?? {}, depth)}[]`;
    case 'object': {
      if (s.additionalProperties && typeof s.additionalProperties === 'object' && !s.properties) return `Record<string, ${shape(s.additionalProperties, depth)}>`;
      const props = Object.entries(s.properties ?? {});
      if (props.length === 0) return 'object';
      const req = new Set<string>(s.required ?? []);
      const inner = props.map(([k, v]) => `${pad}  ${k}${req.has(k) ? '' : '?'}: ${shape(v as J, depth + 1)};`).join('\n');
      return `{\n${inner}\n${pad}}`;
    }
    default:
      return 'unknown';
  }
}

const schemaOf = (t: z.ZodType): J => z.toJSONSchema(t, { unrepresentable: 'any', io: 'output' }) as J;

const consumersOf = (type: string, version: number): string[] =>
  ALL_QUEUES.filter((q) => q.kind === 'events' && bindingKeys(q).some((k) => k === '#' || k === registry.routingKey(type, version))).map((q) => `\`${q.name}\``);

const lines: string[] = [];
const out = (s = '') => lines.push(s);

out('# Event & queue catalogue');
out();
out('> Generated from `libs/contracts` by `npm run docs:events` — do not edit by hand. The zod schemas in the contracts are the single source of truth: services validate every message they emit and every message they receive against them.');
out();
out('## 1. Conventions');
out();
out('**Envelope** (every message, event or job):');
out();
out('```ts');
out('{');
out('  id: string;            // uuid of the logical message; identical across dual-published versions and redeliveries');
out('  type: string;          // "card.issued" for events, queue name for jobs');
out('  version: number;       // payload schema version');
out('  examId: string;        // exam namespace (isolates scenarios, years, tests)');
out('  occurredAt: string;    // ISO time on the EXAM clock of the producer');
out('  producer: string;      // service name');
out('  traceId: string;       // one id follows a request/job/event across every service');
out('  causationId?: string;  // id of the message whose handling produced this one');
out('  key?: string;          // aggregate hint (candidate id, run id)');
out('  payload: ...;          // see catalogue');
out('}');
out('```');
out();
out(`**Exchanges.** \`${EVENTS_EXCHANGE}\` (topic, durable): domain events, routing key \`<type>.v<version>\`. \`${JOBS_EXCHANGE}\` (direct, durable): work for workers, routing key = queue name. All queues are durable, messages persistent, publishes use broker confirms.`);
out();
out('**Producing (transactional outbox).** A service never publishes from business code. State change and event are written in ONE database transaction (`outbox` table); a relay (one leader per service database, elected with a Postgres advisory lock, woken by `LISTEN/NOTIFY`) publishes rows and marks them published **after** the broker confirmed them. A crash between "state" and "event" is impossible; a crash after publishing causes a duplicate, never a loss.');
out();
out('**Consuming (inbox).** Each consumer handles a message inside a transaction that also inserts `(consumer, message id)` into its `inbox`. A redelivered or duplicated message is a no-op, so effects are exactly-once on at-least-once delivery. Handlers must additionally tolerate **late and out-of-order** messages: aggregates carry monotonic versions (`assignmentVersion`, `photo.version`, card `version`, result `revision`) and only newer ones are applied.');
out();
out('**Retry & dead letters.** A failing handler does not block the queue: the message is republished to a TTL tier queue `<queue>.retry.<n>` and returns to `<queue>` when the TTL expires.');
out();
out('| tier | wait |');
out('|---|---|');
RETRY.tiersMs.forEach((ms, i) => out(`| \`.retry.${i + 1}\` | ${ms / 1000} s |`));
out();
out(`After ${RETRY.maxAttempts} attempts — or immediately for a *permanent* error (payload fails its schema, unknown version, business rule that can never succeed) — the message is parked in \`<queue>.dlq\` with \`x-error\`, \`x-attempt\` and \`x-original-queue\` headers. Nothing is dropped. Operators inspect (\`GET /api/v1/ops/dlq/:queue\`) and redrive (\`POST /api/v1/ops/dlq/:queue/redrive\`) once the cause is fixed.`);
out();
out('**Back-pressure.** Consumers use a bounded `prefetch` (small for heavy work, so urgent messages are picked next); vendor-bound work additionally takes tokens from a Redis token bucket shared by every replica, and waits (queued, not lost) when the vendor cap is reached.');
out();
out('**Priorities.** Queues marked *priority* are classic priority queues (0–9). Re-issued admit cards are published with priority 9 and overtake bulk chunks (priority 1).');
out();
out('**Versioning (expand / contract).** Routing keys carry the schema version. A consumer binds exactly the versions it understands and **upcasts** older payloads to the current shape. For a breaking change the producer emits the new version and — during the migration window — also **dual-publishes** the older version (downcast from the new one) so services still running old code keep working side by side with upgraded ones; the same event id travels on both routing keys, and the copy carries the AMQP header `x-downcast-from: <version of the original>`. A consumer that also binds the original version **ignores the copy** (the copy is lossy and would race the original for the inbox row of the shared id); a consumer pinned to the old version, and the ledger (which keeps every version), take it. An old producer\'s genuine old-version message has no such header and is upcast and processed as usual. The older version is *retired* only when no live consumer still depends on it (`POST /api/v1/ops/event-versions/retire` answers `409 VERSION_STILL_IN_USE` with the blockers). Consumers announce the versions they bind in Redis every 10 s; `GET /api/v1/ops/event-versions` shows the matrix. A producer\'s relay reads the dual-publish setting at most once a second, so an event published in the first second after switching it (or after retiring a version) may still follow the old setting. Worked example: `card.issued` v1 (`centre: string`, `shift: number`) → v2 (structured `centre`, `shift`, accommodations), exercised by scenario 17 with a legacy consumer pinned to v1.');
out();
out('**History.** The `ledger` service consumes `#` (every type, every version) into an append-only `event_log`. Read models are rebuilt by replaying it (`GET /api/v1/history/events`, upcast to the current shape, one row per logical event), and a trace id reconstructs a whole request (`GET /api/v1/history/trace/:traceId`).');
out();
out('## 2. Queues');
out();
out('| queue | owner | kind | prefetch | priority | binds | purpose |');
out('|---|---|---|---|---|---|---|');
for (const q of ALL_QUEUES) {
  const binds = q.kind === 'events' ? bindingKeys(q).map((k) => `\`${k}\``).join(' ') : `\`${q.name}\` (direct)`;
  out(`| \`${q.name}\` | ${q.owner} | ${q.kind} | ${q.prefetch} | ${q.priority ? 'yes (0–9)' : '—'} | ${binds} | ${q.description} |`);
}
out();
out('Every queue above also has `<queue>.retry.1..' + RETRY.tiersMs.length + '` and `<queue>.dlq`. Job payloads are private to the owning service (they carry ids, not data; the data lives in the owner\'s database).');
out();
out('## 3. Event catalogue');
out();
const byProducer = new Map<string, string[]>();
for (const [type, def] of Object.entries(eventTable)) {
  const list = byProducer.get(def.producer) ?? [];
  list.push(type);
  byProducer.set(def.producer, list);
}
out('| event | current version | producer | bulk (`items[]`) | consumers |');
out('|---|---|---|---|---|');
for (const [type, def] of Object.entries(eventTable)) {
  out(`| [\`${type}\`](#${type.replace(/\./g, '')}) | v${def.current} | ${def.producer} | ${def.bulk ? 'yes' : '—'} | ${consumersOf(type, def.current).join(', ')} |`);
}
out();
for (const [type, def] of Object.entries(eventTable)) {
  out(`### ${type}`);
  out();
  out(`${def.description}`);
  out();
  out(`*Producer:* ${def.producer} · *Routing key:* \`${registry.routingKey(type, def.current)}\` · *Consumers:* ${consumersOf(type, def.current).join(', ')}`);
  out();
  out('```ts');
  out(`// v${def.current} (current)`);
  out(shape(schemaOf(def.schema)));
  out('```');
  for (let v = def.current - 1; v >= 1; v--) {
    out();
    out(`Older version v${v} — upcast to v${v + 1} by the consumer, downcast by the producer while dual-publishing; consumers bound: ${consumersOf(type, v).join(', ') || 'none'}:`);
    out();
    out('```ts');
    out(shape(schemaOf(def.schemas[v]!)));
    out('```');
  }
  out();
}
out('## 4. How a department verifies a notification');
out();
out('Departments (about 40) receive selection lists and changes as **signed webhooks**, and can always **pull** the same notifications from a feed (so a department whose server was down when a selection changed loses nothing).');
out();
out('Headers on every delivery: `x-ph-event-id` (stable across retries), `x-ph-seq` (per-department sequence, gap-free), `x-ph-timestamp` (unix seconds), `x-ph-signature: v1=<hex>`.');
out();
out('```');
out('signature = HMAC-SHA256(secret, timestamp + "." + rawBody)       // secret issued per department');
out('```');
out();
out('1. Recompute the HMAC over `timestamp + "." + <raw request body>` with your secret and compare in constant time.');
out('2. Reject if `|now − timestamp| > 5 min` (replay protection).');
out('3. De-duplicate on `x-ph-event-id`; apply in `x-ph-seq` order; if you see a gap (or were down), call `GET /api/v1/exams/{examId}/departments/{deptId}/feed?afterSeq=<last seq>` — entries carry the same body and are authenticated by your department token.');
out('4. Answer `2xx` to acknowledge. Anything else (or a timeout) is retried with back-off (5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h) for about three days; the feed stays available after that.');
out();
out('A browser-side verifier is built into the department portal (`/dept`) so the scheme can be checked by hand.');
out();
out('## 5. Internal service endpoints');
out();
out('Services expose `GET /internal/exams/:examId/invariants` (and a few read-only `coverage` queries used as fail-closed publication gates) on their own port with the internal service token; they are not routed through the gateway.');
out();
out('| service | port |');
out('|---|---|');
for (const [s, p] of Object.entries(SERVICE_PORTS)) out(`| ${s} | ${p} |`);
out();

writeFileSync(path.resolve(process.cwd(), 'docs/events.md'), lines.join('\n'));
console.log(`docs/events.md written (${lines.length} lines, ${Object.keys(eventTable).length} events, ${ALL_QUEUES.length} queues)`);
