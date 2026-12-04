import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registry } from '@ph/contracts';
import type { Envelope, Principal } from '@ph/contracts';
import { FakeClock, createHttpApp, createLogger, createTestDb, loadConfig, setRuntime, signToken, withTx } from '@ph/kernel';
import type { ConsumerSpec, RouteDef, ServiceContext, TestDb, Tx } from '@ph/kernel';
import { consumers } from '../../services/keys/handlers';
import { routes } from '../../services/keys/routes';
import { generateDemoKey, snapshotToRecord } from '../../services/keys/keysets';
import { DEFAULT_EXAM } from '../../services/keys/db';
import { publishVersion } from '../../services/keys/versions';
import type { PublishInput } from '../../services/keys/versions';
import type { Deps } from '../../services/keys/objections';

const log = createLogger('keys-test', 'test', 'silent');

export interface KeysHarness {
  db: TestDb;
  clock: FakeClock;
  deps: Deps;
  ctx: ServiceContext;
  inputs: ConsumerSpec;
  /** run an event through the real consumer (inside a transaction, like the kernel does) */
  deliver: (type: string, examId: string, payload: unknown, id?: string) => Promise<void>;
  /** the payloads of every outbox event of a type, oldest first (validated against the contract) */
  events: (type: string, examId?: string) => Promise<Array<Record<string, any>>>;
  publish: (examId: string, input?: Partial<PublishInput>) => Promise<Awaited<ReturnType<typeof publishVersion>>>;
  seat: (examId: string, candidates: Array<{ candidateId: string; rollNo: string; shift: number; assignmentVersion?: number }>) => Promise<void>;
  startHttp: () => Promise<Http>;
  stop: () => Promise<void>;
}

export interface Http {
  url: string;
  token: (p: Principal) => string;
  call: (method: string, path: string, who: Principal | null, body?: unknown) => Promise<{ status: number; body: any }>;
  close: () => Promise<void>;
}

export async function setupKeys(): Promise<KeysHarness> {
  const db = await createTestDb('keys');
  const clock = new FakeClock();
  setRuntime({ service: 'keys', clock });
  const ctx = { pool: db.pool, clock, log } as unknown as ServiceContext;
  const deps: Deps = { clock };
  const inputs = consumers(ctx)[0]!;
  const servers: Server[] = [];

  const deliver: KeysHarness['deliver'] = async (type, examId, payload, id = randomUUID()) => {
    const env: Envelope = { id, type, version: 1, examId, occurredAt: clock.iso(examId), producer: 'test', traceId: 'trace-test', payload: registry.toCurrent(type, 1, payload) };
    await withTx(db.pool, (tx: Tx) => inputs.handler(env, { db: tx, pool: db.pool, log, attempt: 0, wireVersion: 1 }));
  };

  return {
    db,
    clock,
    deps,
    ctx,
    inputs,
    deliver,
    events: async (type, examId) => {
      const { rows } = await db.pool.query(`select body from outbox where body->>'type' = $1 and ($2::text is null or body->>'examId' = $2) order by seq`, [type, examId ?? null]);
      return rows.map((r) => registry.toCurrent(type, r.body.version, r.body.payload));
    },
    publish: (examId, input = {}) =>
      withTx(db.pool, (tx: Tx) =>
        publishVersion(tx, deps, {
          examId,
          createdBy: 'expert-1',
          reason: 'test',
          shifts: input.basedOn === undefined && input.shifts === undefined && input.changes === undefined ? snapshotToRecord(generateDemoKey('seed-1', DEFAULT_EXAM)) : undefined,
          ...input,
        }),
      ),
    seat: async (examId, candidates) => {
      await deliver('seat.assigned', examId, {
        runId: 'run-1',
        kind: 'FULL',
        items: candidates.map((c) => ({
          candidateId: c.candidateId,
          rollNo: c.rollNo,
          centreId: 'C-001',
          shift: c.shift,
          seatNo: 1,
          ground: false,
          scribe: false,
          assignmentVersion: c.assignmentVersion ?? 1,
          fallback: false,
          previous: null,
        })),
      });
    },
    startHttp: async () => {
      const cfg = loadConfig('keys', 0, { database: false });
      const app = createHttpApp({ cfg, routes: routes(ctx) as RouteDef[], pool: db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true });
      const server: Server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      servers.push(server);
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const token = (p: Principal) => signToken(p, cfg.jwtSecret);
      return {
        url,
        token,
        call: async (method, path, who, body) => {
          const res = await fetch(url + path, {
            method,
            headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token(who)}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const text = await res.text();
          return { status: res.status, body: text ? JSON.parse(text) : null };
        },
        close: async () => void server.close(),
      };
    },
    stop: async () => {
      for (const s of servers) s.close();
      await db.drop();
    },
  };
}

export const expert: Principal = { sub: 'expert-1', role: 'key_expert' };
export const admin: Principal = { sub: 'admin-1', role: 'admin' };
export const candidate = (id: string): Principal => ({ sub: id, role: 'candidate' });
export const answersOf = (k: Record<string, string[]>, shift: number, q: number): string => k[String(shift)]![q - 1]!;
