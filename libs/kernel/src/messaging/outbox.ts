import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { EVENTS_EXCHANGE, JOBS_EXCHANGE, registry } from '@ph/contracts';
import type { Envelope, EventType, PayloadInput, QueueDef } from '@ph/contracts';
import { chaos } from '../chaos';
import { getContext, newTraceId } from '../context';
import { AppError } from '../errors';
import { sleep } from '../ids';
import type { Logger } from '../log';
import { outboxPublished } from '../metrics';
import type { Pool, Queryable } from '../db';
import { runtime } from '../runtime';
import type { Redis } from '../redis';
import type { Broker, PublishMsg } from './broker';
import { DOWNCAST_HEADER, DualPublishCache } from './eventconfig';

export interface EmitArgs<T extends EventType> {
  type: T;
  examId: string;
  payload: PayloadInput<T>;
  /** aggregate key, informational (partition / ordering hint) */
  key?: string;
  traceId?: string;
}

function baseEnvelope(type: string, version: number, examId: string, payload: unknown, key?: string, traceId?: string): Envelope {
  const rt = runtime();
  const ctx = getContext();
  return {
    id: randomUUID(),
    type,
    version,
    examId,
    occurredAt: rt.clock.iso(examId),
    producer: rt.service,
    traceId: traceId ?? ctx?.traceId ?? newTraceId(),
    causationId: ctx?.causationId ?? null,
    key: key ?? null,
    payload,
  };
}

/**
 * Announce a domain event. MUST be called with the same transaction client that changed the state:
 * the event row commits with the state or not at all (transactional outbox).
 */
export async function emit<T extends EventType>(db: Queryable, a: EmitArgs<T>): Promise<string> {
  const def = registry.get(a.type);
  const parsed = def.schema.safeParse(a.payload);
  if (!parsed.success) throw new AppError(500, 'INVALID_EVENT', `invalid ${a.type} payload: ${parsed.error.message.slice(0, 400)}`);
  const env = baseEnvelope(a.type, def.current, a.examId, parsed.data, a.key, a.traceId);
  await db.query(`insert into outbox (id, exchange, routing_key, priority, body) values ($1, $2, $3, 0, $4)`, [
    env.id,
    EVENTS_EXCHANGE,
    registry.routingKey(a.type, def.current),
    JSON.stringify(env),
  ]);
  await db.query(`select pg_notify('ph_outbox', '')`);
  return env.id;
}

export interface EnqueueArgs {
  queue: QueueDef;
  examId: string;
  payload: unknown;
  /** 0-9; only meaningful on priority queues. Reissues use 9, bulk uses 1. */
  priority?: number;
  key?: string;
  /** supply to make the job id deterministic (the same logical job enqueued twice is deduplicated by the inbox) */
  id?: string;
}

/** Queue a unit of work in the same transaction as the state it belongs to. */
export async function enqueue(db: Queryable, a: EnqueueArgs): Promise<string> {
  const env = baseEnvelope(a.queue.name, 1, a.examId, a.payload, a.key);
  if (a.id) env.id = a.id;
  await db.query(
    `insert into outbox (id, exchange, routing_key, priority, body) values ($1, $2, $3, $4, $5) on conflict (id) do nothing`,
    [env.id, JOBS_EXCHANGE, a.queue.name, a.priority ?? 0, JSON.stringify(env)],
  );
  await db.query(`select pg_notify('ph_outbox', '')`);
  return env.id;
}

interface OutboxRow {
  seq: number;
  id: string;
  exchange: string;
  routingKey: string;
  priority: number;
  body: Envelope;
}

const RELAY_LOCK = 727_275;

/**
 * Publishes outbox rows to the broker. Exactly one replica per service holds a Postgres advisory lock
 * and relays (so events keep their order); the others stand by and take over within seconds if the
 * leader dies. Rows are marked published only after the broker confirmed them, so a crash can cause a
 * duplicate (consumers dedupe by message id) but never a loss.
 */
export class OutboxRelay {
  private stopped = false;
  private wake: (() => void) | null = null;
  private leader = false;
  private lastCleanup = 0;
  private readonly dual: DualPublishCache;

  constructor(
    private readonly pool: Pool,
    private readonly databaseUrl: string,
    private readonly broker: Broker,
    private readonly log: Logger,
    redis?: Redis,
    private readonly batchSize = 500,
    private readonly retentionHours = 24,
  ) {
    this.dual = new DualPublishCache(redis);
  }

  isLeader(): boolean {
    return this.leader;
  }

  start(): void {
    void this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const lock = new pg.Client({ connectionString: this.databaseUrl });
      lock.on('error', () => undefined);
      let alive = true;
      try {
        await lock.connect();
        const got = (await lock.query('select pg_try_advisory_lock($1) as ok', [RELAY_LOCK])).rows[0].ok as boolean;
        if (!got) {
          await lock.end().catch(() => undefined);
          await sleep(1_500 + Math.random() * 1_000);
          continue;
        }
        await lock.query('LISTEN ph_outbox');
        lock.on('notification', () => this.wake?.());
        lock.on('error', () => (alive = false));
        lock.on('end', () => (alive = false));
        this.leader = true;
        this.log.info('outbox relay: became leader');
        while (!this.stopped && alive) {
          let n = 0;
          try {
            n = await this.flushOnce();
          } catch (e) {
            this.log.warn({ err: (e as Error).message }, 'outbox flush failed; will retry');
            await sleep(1_000);
          }
          if (n === 0) {
            await this.maybeCleanup();
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 400);
              this.wake = () => {
                clearTimeout(t);
                resolve();
              };
            });
            this.wake = null;
          }
        }
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, 'outbox relay error');
        await sleep(1_000);
      } finally {
        this.leader = false;
        await lock.end().catch(() => undefined);
      }
    }
  }

  /** Public so tests can drive the relay deterministically. */
  async flushOnce(): Promise<number> {
    if (chaos.paused) return 0;
    const { rows } = await this.pool.query<OutboxRow>(
      `select seq, id, exchange, routing_key as "routingKey", priority, body from outbox where published_at is null order by seq limit $1`,
      [this.batchSize],
    );
    if (rows.length === 0) return 0;
    const dual = await this.dual.get();
    const msgs: PublishMsg[] = [];
    for (const r of rows) {
      const headers = { 'x-trace-id': r.body.traceId };
      msgs.push({ exchange: r.exchange, routingKey: r.routingKey, body: r.body, options: { priority: r.priority, messageId: r.id, headers } });
      if (r.exchange === EVENTS_EXCHANGE && dual[r.body.type]) {
        for (const v of dual[r.body.type]!) {
          if (v === r.body.version) continue;
          const payload = registry.toVersion(r.body.type, v, r.body.payload);
          msgs.push({
            exchange: EVENTS_EXCHANGE,
            routingKey: registry.routingKey(r.body.type, v),
            body: { ...r.body, version: v, payload },
            options: { messageId: r.id, headers: { ...headers, [DOWNCAST_HEADER]: r.body.version } },
          });
        }
      }
    }
    await this.broker.publishMany(msgs);
    await this.pool.query(`update outbox set published_at = now() where seq = any($1::bigint[])`, [rows.map((r) => r.seq)]);
    outboxPublished.inc(rows.length);
    return rows.length;
  }

  private async maybeCleanup(): Promise<void> {
    if (Date.now() - this.lastCleanup < 600_000) return;
    this.lastCleanup = Date.now();
    await this.pool
      .query(`delete from outbox where published_at is not null and published_at < now() - ($1 || ' hours')::interval`, [String(this.retentionHours)])
      .catch(() => undefined);
  }
}
