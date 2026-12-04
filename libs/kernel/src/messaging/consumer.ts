import type { Channel, ConsumeMessage } from 'amqplib';
import { ZodError } from 'zod';
import { EnvelopeSchema, RETRY, UnknownEventError, UnsupportedVersionError, bindingKeys, registry } from '@ph/contracts';
import type { Envelope, QueueDef } from '@ph/contracts';
import { chaos } from '../chaos';
import { runWithContext } from '../context';
import type { Pool, Tx } from '../db';
import { withTx } from '../db';
import { PermanentError, errMsg } from '../errors';
import type { Logger } from '../log';
import { messageSeconds, messagesTotal } from '../metrics';
import { recordSpan, traceSampled } from '../spans';
import type { Redis } from '../redis';
import type { Broker } from './broker';
import { DOWNCAST_HEADER, announceConsumer } from './eventconfig';

export interface HandlerContext {
  /** Transaction client when inbox=true (state change and dedupe commit together), otherwise the pool. */
  db: Tx;
  pool: Pool;
  log: Logger;
  attempt: number;
  /** wire version the message arrived with (payload is already upcast to the current shape) */
  wireVersion: number;
}

export interface ConsumerSpec {
  queue: QueueDef;
  /** identity used for inbox de-duplication; defaults to the queue name */
  name?: string;
  handler: (env: Envelope<any>, ctx: HandlerContext) => Promise<void>;
  /** default true: wrap the handler in a transaction with an inbox row (exactly-once effects) */
  inbox?: boolean;
  /** skip schema validation / upcasting (ledger stores messages exactly as they travelled) */
  raw?: boolean;
  /** where this consumer runs; 'worker' consumers do heavy work and scale independently */
  runOn?: 'api' | 'worker' | 'any';
  prefetch?: number;
  /** fraction of handled messages recorded as trace spans (failures are always recorded); default 1 */
  spanSample?: number;
}

/**
 * Runs consumers on top of the broker:
 *   parse -> validate -> upcast -> (tx: inbox dedupe + handler) -> ack
 * On failure the message goes to a TTL "retry tier" queue (back-off) and is redelivered; after the
 * last attempt, or at once for a permanent error (bad shape, unknown version), it goes to <queue>.dlq.
 * Nothing is ever dropped silently.
 */
export class ConsumerHost {
  private inflight = 0;
  private presence: NodeJS.Timeout | null = null;
  private specs: ConsumerSpec[] = [];

  constructor(
    private readonly broker: Broker,
    private readonly pool: Pool | null,
    private readonly log: Logger,
    private readonly service: string,
    private readonly instance: string,
    private readonly redis?: Redis,
  ) {}

  inFlight(): number {
    return this.inflight;
  }

  async register(spec: ConsumerSpec): Promise<void> {
    this.specs.push(spec);
    await this.broker.consume(spec.queue.name, (msg, ch) => this.onMessage(spec, msg, ch), spec.prefetch ?? spec.queue.prefetch);
    this.log.info({ queue: spec.queue.name }, 'consumer started');
    if (this.redis && !this.presence) {
      const announce = () => {
        for (const s of this.specs) {
          const bindings: Record<string, number[]> = {};
          for (const key of bindingKeys(s.queue)) {
            const m = /^(.*)\.v(\d+)$/.exec(key);
            if (m) (bindings[m[1]!] ??= []).push(Number(m[2]));
          }
          void announceConsumer(this.redis!, { service: this.service, instance: this.instance, queue: s.queue.name, bindings, at: Date.now() }).catch(() => undefined);
        }
      };
      announce();
      this.presence = setInterval(announce, 10_000);
      this.presence.unref();
    }
  }

  async drain(timeoutMs = 15_000): Promise<void> {
    const t0 = Date.now();
    while (this.inflight > 0 && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    if (this.presence) clearInterval(this.presence);
  }

  private parse(spec: ConsumerSpec, msg: ConsumeMessage): { env: Envelope; wireVersion: number } {
    let json: unknown;
    try {
      json = JSON.parse(msg.content.toString());
    } catch {
      throw new PermanentError('message body is not JSON');
    }
    const env = EnvelopeSchema.parse(json) as Envelope;
    const wireVersion = env.version;
    if (spec.queue.kind === 'events' && !spec.raw) {
      env.payload = registry.toCurrent(env.type, env.version, env.payload);
      env.version = registry.get(env.type).current;
    }
    return { env, wireVersion };
  }

  private readonly bound = new WeakMap<QueueDef, Set<string>>();

  /**
   * A dual-published copy (see DOWNCAST_HEADER) of an event this queue also receives in its original version. The original is always
   * published, so ignoring the copy loses nothing and keeps a lossy conversion from winning the inbox race.
   */
  private isRedundantCopy(spec: ConsumerSpec, msg: ConsumeMessage, type: string, wireVersion: number): boolean {
    if (spec.raw || spec.queue.kind !== 'events') return false;
    const from = Number((msg.properties.headers ?? {})[DOWNCAST_HEADER] ?? 0);
    if (!(from > wireVersion)) return false;
    let keys = this.bound.get(spec.queue);
    if (!keys) this.bound.set(spec.queue, (keys = new Set(bindingKeys(spec.queue))));
    return keys.has(registry.routingKey(type, from));
  }

  private async onMessage(spec: ConsumerSpec, msg: ConsumeMessage, ch: Channel): Promise<void> {
    this.inflight++;
    const t0 = process.hrtime.bigint();
    const queue = spec.queue.name;
    const attempt = Number((msg.properties.headers ?? {})['x-attempt'] ?? 0);
    let env: Envelope | undefined;
    try {
      const parsed = this.parse(spec, msg);
      env = parsed.env;
      if (this.isRedundantCopy(spec, msg, parsed.env.type, parsed.wireVersion)) {
        ch.ack(msg);
        messagesTotal.inc({ queue, outcome: 'skipped_downcast_copy' });
        return;
      }
      const e = env;
      let dup = false;
      await runWithContext({ traceId: e.traceId, causationId: e.id, examId: e.examId }, async () => {
        chaos.tick('before-handler');
        const hc = { pool: this.pool!, log: this.log, attempt, wireVersion: parsed.wireVersion };
        if (spec.inbox !== false && this.pool) {
          await withTx(this.pool, async (tx) => {
            const ins = await tx.query(`insert into inbox (consumer, message_id) values ($1, $2) on conflict do nothing`, [spec.name ?? queue, e.id]);
            if (ins.rowCount === 0) {
              dup = true;
              return;
            }
            await spec.handler(e, { ...hc, db: tx });
          });
        } else {
          await spec.handler(e, { ...hc, db: this.pool as unknown as Tx });
        }
        chaos.tick('after-handler');
      });
      ch.ack(msg);
      messagesTotal.inc({ queue, outcome: dup ? 'duplicate' : 'ok' });
      if (traceSampled(env.traceId, spec.spanSample ?? 1)) this.span(spec, env, attempt, t0, dup ? 'duplicate' : 'ok');
    } catch (err) {
      await this.fail(spec, msg, ch, err, env, attempt, t0);
    } finally {
      this.inflight--;
      messageSeconds.observe({ queue }, Number(process.hrtime.bigint() - t0) / 1e9);
    }
  }

  private span(spec: ConsumerSpec, env: Envelope, attempt: number, t0: bigint, outcome: 'ok' | 'error' | 'retry' | 'dead' | 'duplicate', error?: string): void {
    recordSpan({
      traceId: env.traceId,
      spanId: env.id,
      parentId: env.causationId,
      kind: spec.queue.kind === 'jobs' ? 'job' : 'event',
      name: spec.queue.kind === 'jobs' ? spec.queue.name : `${env.type} -> ${spec.queue.name}`,
      startedAt: new Date(Date.now() - Number(process.hrtime.bigint() - t0) / 1e6).toISOString(),
      durationMs: Math.round(Number(process.hrtime.bigint() - t0) / 1e6),
      outcome,
      attempt,
      attrs: error ? { error } : undefined,
    });
  }

  private async fail(spec: ConsumerSpec, msg: ConsumeMessage, ch: Channel, err: unknown, env: Envelope | undefined, attempt: number, t0: bigint): Promise<void> {
    const queue = spec.queue.name;
    const permanent =
      err instanceof PermanentError || err instanceof ZodError || err instanceof UnknownEventError || err instanceof UnsupportedVersionError;
    const exhausted = attempt + 1 >= RETRY.maxAttempts;
    const headers = { ...(msg.properties.headers ?? {}), 'x-attempt': attempt + 1, 'x-error': errMsg(err).slice(0, 500), 'x-original-queue': queue };
    try {
      if (permanent || exhausted) {
        this.log.error({ queue, type: env?.type, id: env?.id, attempt, err: errMsg(err), permanent }, 'message dead-lettered');
        await this.broker.publish({ exchange: '', routingKey: `${queue}.dlq`, body: JSON.parse(msg.content.toString()), options: { priority: msg.properties.priority, headers } });
        messagesTotal.inc({ queue, outcome: 'dead' });
        if (env) this.span(spec, env, attempt, t0, 'dead', errMsg(err));
      } else {
        const tier = Math.min(attempt, RETRY.tiersMs.length - 1) + 1;
        this.log.warn({ queue, type: env?.type, id: env?.id, attempt, err: errMsg(err), retryTier: tier }, 'message failed; scheduled for retry');
        await this.broker.publish({ exchange: '', routingKey: `${queue}.retry.${tier}`, body: JSON.parse(msg.content.toString()), options: { priority: msg.properties.priority, messageId: msg.properties.messageId, headers } });
        messagesTotal.inc({ queue, outcome: 'retry' });
        if (env) this.span(spec, env, attempt, t0, 'retry', errMsg(err));
      }
      ch.ack(msg);
    } catch (publishErr) {
      // cannot even park it (broker trouble): hand it back immediately, it will be redelivered
      this.log.error({ queue, err: errMsg(publishErr) }, 'could not park failed message; requeueing');
      try {
        ch.nack(msg, false, true);
      } catch {
        /* channel closed: broker redelivers */
      }
    }
  }
}
