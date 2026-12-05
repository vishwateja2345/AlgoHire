import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { Client } from 'minio';
import { EVENTS_EXCHANGE, registry } from '@ph/contracts';
import { Broker, ObjectStore, createLogger, createTestDb, loadConfig, signToken, sleep } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { SHIFTS, candidateRecord, cid, photoBytes, photoKey, range, roll, seatItem, sha256 } from './admitcards-helpers';
import type { Harness } from './admitcards-helpers';

/**
 * The real thing: two OS processes of the real service (an API replica and a render worker) on a throw-away database
 * and a throw-away RabbitMQ vhost (other services share the default one), real S3. The worker is SIGKILLed by the chaos
 * endpoint in the middle of a run (effects committed, message not acked) and replaced; the run must still finish with
 * no gap and no duplicate. Run twice: from source (tsx) and from the esbuild CommonJS bundle that docker would run.
 *
 * Needs the stack from compose (postgres, rabbitmq with its management API, redis, seaweedfs).
 */

const ROOT = path.resolve(__dirname, '../..');
const brokerUrl = new URL(process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672');
const managementBase = (process.env.RABBITMQ_MGMT_URL ?? `http://${brokerUrl.hostname}:15672`).replace(/\/$/, '');
const MGMT = process.env.RABBIT_MGMT_URL ?? `${managementBase}/api`;
const brokerUser = decodeURIComponent(brokerUrl.username);
const credentials = `${brokerUser}:${decodeURIComponent(brokerUrl.password)}`;
const MGMT_AUTH = `Basic ${Buffer.from(process.env.RABBIT_MGMT_AUTH ?? credentials).toString('base64')}`;
const cfg = loadConfig('admitcards', 0, { database: false });

async function mgmt(method: 'PUT' | 'DELETE', p: string, body?: unknown): Promise<void> {
  const r = await fetch(`${MGMT}${p}`, { method, headers: { authorization: MGMT_AUTH, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  if (!r.ok && !(method === 'DELETE' && r.status === 404)) throw new Error(`RabbitMQ management ${method} ${p} -> ${r.status}`);
}

interface Proc {
  child: ChildProcess;
  exited: Promise<number | null>;
  stop: () => void;
  out: string[];
}

async function until<T>(what: string, fn: () => Promise<T | false | undefined | null>, ms = 60_000, step = 200): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v as T;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await sleep(step);
  }
}

function defineE2E(label: string, o: { bundle: boolean; apiPort: number; workerPort: number; n: number }): void {
  describe(`end to end with real processes (${label}): kill -9 a render worker mid-run`, () => {
    const N = o.n;
    const examId = `e2e-${randomUUID().slice(0, 8)}`;
    const vhost = `e2e-admitcards-${randomUUID().slice(0, 8)}`;
    const testBroker = new URL(brokerUrl);
    testBroker.pathname = `/${encodeURIComponent(vhost)}`;
    const amqp = testBroker.toString();
    let bundleDir: string | undefined;
    let bundlePath: string;

    let db: TestDb;
    let broker: Broker;
    let api: Proc;
    const workers: Proc[] = [];
    const store = new ObjectStore(cfg.s3);
    const admin = new Client({ endPoint: cfg.s3.endPoint, port: cfg.s3.port, useSSL: cfg.s3.useSSL, accessKey: cfg.s3.accessKey, secretKey: cfg.s3.secretKey, region: cfg.s3.region, pathStyle: true });
    const fake = { examId } as Harness;
    const controller = signToken({ sub: 'controller-e2e', role: 'controller' }, cfg.jwtSecret);
    const candidate = (n: number) => signToken({ sub: cid(n), role: 'candidate' }, cfg.jwtSecret);

    function startService(role: 'api' | 'worker', port: number): Proc {
      const args = o.bundle ? [bundlePath] : ['--import', 'tsx', 'services/admitcards/main.ts'];
      const child = spawn(process.execPath, args, {
        cwd: ROOT,
        env: { ...process.env, DEMO_MODE: 'true', ROLE: role, PORT: String(port), DATABASE_URL: db.url, AMQP_URL: amqp, LOG_LEVEL: 'warn', CHAOS_ENABLED: 'true', CARDS_CHUNK_SIZE: '20', CARDS_PLAN_BATCH: '50', CARDS_RENDER_CONCURRENCY: '4', CARDS_SWEEP_AGE_MS: '4000', CARDS_ATTEMPT_RECENT_MS: '4000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out: string[] = [];
      child.stdout!.on('data', (d) => out.push(String(d)));
      child.stderr!.on('data', (d) => out.push(String(d)));
      const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
      return { child, exited, out, stop: () => void child.kill('SIGKILL') };
    }

    const http = (port: number, p: string, init: RequestInit & { token?: string } = {}) =>
      fetch(`http://127.0.0.1:${port}${p}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : { 'x-service-token': cfg.serviceToken }), ...(init.headers ?? {}) },
      });

    async function publish(type: string, payload: unknown): Promise<void> {
      const def = registry.get(type);
      await broker.publish({
        exchange: EVENTS_EXCHANGE,
        routingKey: registry.routingKey(type, def.current),
        body: { id: randomUUID(), type, version: def.current, examId, occurredAt: new Date().toISOString(), producer: 'e2e', traceId: `e2e-${type}`, payload: def.schema.parse(payload) },
        options: { headers: { 'x-trace-id': `e2e-${type}` } },
      });
    }
    const sql = async (q: string, params: unknown[] = []) => (await db.pool.query(q, params)).rows;

    beforeAll(async () => {
      if (o.bundle) {
        const tmp = path.join(ROOT, 'tmp');
        mkdirSync(tmp, { recursive: true });
        bundleDir = mkdtempSync(path.join(tmp, 'admitcards-e2e-'));
        bundlePath = path.join(bundleDir, 'admitcards.cjs');
        await build({
          entryPoints: [path.join(ROOT, 'services/admitcards/main.ts')],
          outfile: bundlePath,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          target: 'node20',
          packages: 'external',
          tsconfig: path.join(ROOT, 'tsconfig.json'),
          logLevel: 'warning',
        });
      }
      await mgmt('PUT', `/vhosts/${encodeURIComponent(vhost)}`);
      await mgmt('PUT', `/permissions/${encodeURIComponent(vhost)}/${encodeURIComponent(brokerUser)}`, { configure: '.*', write: '.*', read: '.*' });
      db = await createTestDb('admitcards');
      broker = new Broker(amqp, createLogger('e2e', 'e2e', 'silent'));
      await broker.start();
      await store.ensureBucket('photos');
      await store.ensureBucket('cards');
      api = startService('api', o.apiPort);
      workers.push(startService('worker', o.workerPort));
      for (const port of [o.apiPort, o.workerPort]) {
        await until(`service on ${port} ready`, async () => (await fetch(`http://127.0.0.1:${port}/readyz`)).ok).catch((e) => {
          throw new Error(`${e.message}\n${[...api.out, ...workers.flatMap((w) => w.out)].join('')}`);
        });
      }

      // the world, as the other services would announce it
      for (const n of range(1, N)) await store.put('photos', photoKey(examId, n, 1), photoBytes(n, 1));
      await publish('exam.created', {
        name: 'Combined Recruitment Examination', shortName: 'CRE', year: 2026, shifts: SHIFTS, applicationOpensAt: '2026-10-01T00:00:00Z', applicationClosesAt: '2026-11-01T00:00:00Z',
        feePaise: 50_000, objectionFeePaise: 10_000, questionsPerShift: 150, options: ['A', 'B', 'C', 'D'], marking: { correct: 100, wrong: -25, blank: 0 },
      });
      await publish('centre.upserted', {
        items: [1, 2, 3].map((i) => ({ centreId: `C-00${i}`, name: `Government College ${i}`, district: `D0${i}`, address: `${i}, College Road`, seatsPerShift: 500, groundSeats: 10, scribeSlots: 5, status: 'ACTIVE' as const })),
      });
      await publish('application.completed', { items: range(1, N).map((n) => candidateRecord(fake, n)) });
      await publish('seat.assigned', { runId: 'alloc-e2e', kind: 'FULL', items: range(1, N).map((n) => seatItem({ n })) });
      await until('inputs consumed', async () => {
        const r = (await sql(`select (select count(*)::int from candidates where exam_id = $1) as c, (select count(*)::int from seats where exam_id = $1) as s, (select count(*)::int from centres where exam_id = $1) as ce, (select count(*)::int from exam_config where exam_id = $1) as e`, [examId]))[0];
        return r.c === N && r.s === N && r.ce === 3 && r.e === 1;
      });
    }, 120_000);

    afterAll(async () => {
      api?.stop();
      for (const w of workers) w.stop();
      await sleep(300);
      await broker?.close().catch(() => undefined);
      await mgmt('DELETE', `/vhosts/${encodeURIComponent(vhost)}`).catch(() => undefined);
      await db?.drop().catch(() => undefined);
      for (const bucket of ['photos', 'cards']) {
        try {
          const names: string[] = [];
          for await (const x of admin.listObjects(bucket, `${bucket}/${examId}/`, true)) if (x.name) names.push(x.name);
          if (names.length) await admin.removeObjects(bucket, names);
        } catch {
          /* best effort */
        }
      }
      if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
    }, 60_000);

    it('release -> the worker is SIGKILLed after committing its 2nd message (before the ack) -> a replacement finishes: no gap, no duplicate', async () => {
      // arm: die right after the 2nd handled message (the plan job, then the first render chunk) - effects committed, message un-acked
      const armed = await http(o.workerPort, '/_chaos/crash-after', { method: 'POST', body: JSON.stringify({ messages: 2, where: 'after-handler' }) });
      expect(armed.status).toBe(200);

      const rel = await http(o.apiPort, `/api/v1/exams/${examId}/cards/release`, { method: 'POST', token: controller, body: '{}' });
      expect(rel.status).toBe(202);
      const { runId } = (await rel.json()) as { runId: string };

      const code = await Promise.race([workers[0]!.exited, sleep(30_000).then(() => 'timeout' as const)]);
      expect(code === 'timeout' ? code : 'killed').toBe('killed'); // the process really died (SIGKILL)
      const mid = (await sql(`select count(*) filter (where status = 'ISSUED')::int as issued from cards where exam_id = $1`, [examId]))[0];
      expect(mid.issued).toBeLessThan(N); // the run was NOT finished when the worker died

      // a fresh worker (docker would restart it)
      workers.push(startService('worker', o.workerPort + 1));
      await until('replacement worker ready', async () => (await fetch(`http://127.0.0.1:${o.workerPort + 1}/readyz`)).ok);

      const done = await until(
        'run completed',
        async () => {
          const r = await http(o.apiPort, `/api/v1/exams/${examId}/cards/runs/${runId}`, { token: controller });
          const body = (await r.json()) as any;
          return body.state === 'COMPLETED' ? body : false;
        },
        90_000,
        500,
      ).catch((e) => {
        throw new Error(`${e.message}\n${workers.flatMap((w) => w.out).join('')}`);
      });
      expect(done).toMatchObject({ total: N, done: N, failed: 0, pending: 0, percent: 100 });

      // no gap, no duplicate
      expect((await sql(`select count(*)::int as n, count(distinct candidate_id)::int as d from cards where exam_id = $1 and status = 'ISSUED'`, [examId]))[0]).toEqual({ n: N, d: N });
      expect((await sql(`select count(*)::int as n from cards where exam_id = $1`, [examId]))[0].n).toBe(N);
      const issued = (await sql(`select body->'payload'->'items' as items from outbox where body->>'type' = 'card.issued' and body->>'examId' = $1`, [examId])).flatMap((r) => r.items as Array<{ candidateId: string }>);
      expect(issued).toHaveLength(N); // one card.issued item per candidate across the whole run, kill included
      expect(new Set(issued.map((i) => i.candidateId)).size).toBe(N);
      expect((await sql(`select count(*)::int as n from outbox where body->>'type' = 'cards.run_completed' and body->>'examId' = $1`, [examId]))[0].n).toBe(1);

      const inv = (await (await http(o.apiPort, `/internal/exams/${examId}/invariants`)).json()) as { checks: Array<{ id: string; ok: boolean; detail: unknown }> };
      expect(inv.checks.filter((c) => !c.ok)).toEqual([]);
    }, 180_000);

    it('a candidate downloads their card over HTTP; a photo update replaces it via a priority job while the old one is invalid at once', async () => {
      const dl = await http(o.apiPort, `/api/v1/exams/${examId}/cards/me/download`, { token: candidate(7) });
      expect(dl.status).toBe(200);
      expect(dl.headers.get('content-type')).toBe('application/pdf');
      const pdf = Buffer.from(await dl.arrayBuffer());
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      const oldToken = (await sql(`select token from cards where exam_id = $1 and candidate_id = $2 and status = 'ISSUED'`, [examId, cid(7)]))[0].token as string;
      expect(dl.headers.get('etag')).toBe(`"${oldToken}"`);

      const bytes = photoBytes(7, 2);
      await store.put('photos', photoKey(examId, 7, 2), bytes);
      await publish('application.photo_updated', { candidateId: cid(7), rollNo: roll(7), photo: { key: photoKey(examId, 7, 2), version: 2, sha256: sha256(bytes) }, updatedAt: new Date().toISOString() });

      await until('old card invalidated', async () => (await sql(`select status from cards where token = $1 and exam_id = $2`, [oldToken, examId]))[0]?.status === 'SUPERSEDED');
      const fresh = await until('replacement issued', async () => (await sql(`select token, version, urgent from cards where exam_id = $1 and candidate_id = $2 and status = 'ISSUED'`, [examId, cid(7)]))[0], 30_000);
      expect(fresh).toMatchObject({ version: 2, urgent: true });
      expect((await sql(`select count(*)::int as n from cards where exam_id = $1 and status = 'ISSUED' and version = 1`, [examId]))[0].n).toBe(N - 1); // nobody else was touched
      const again = await http(o.apiPort, `/api/v1/exams/${examId}/cards/me/download`, { token: candidate(7), headers: { 'if-none-match': `"${oldToken}"` } });
      expect(again.status).toBe(200);
      expect(again.headers.get('etag')).toBe(`"${fresh.token}"`);
    }, 120_000);
  });
}

defineE2E('tsx source', { bundle: false, apiPort: 18105, workerPort: 18106, n: 120 });
defineE2E('esbuild cjs bundle', { bundle: true, apiPort: 18205, workerPort: 18206, n: 60 });
