import { connect } from 'amqplib';
import type { Channel, ChannelModel, ConfirmChannel, ConsumeMessage, GetMessage } from 'amqplib';
import { ALL_QUEUES, EVENTS_EXCHANGE, JOBS_EXCHANGE, RETRY, bindingKeys } from '@ph/contracts';
import type { QueueDef } from '@ph/contracts';
import { sleep } from '../ids';
import type { Logger } from '../log';

export interface PublishOptions {
  priority?: number;
  messageId?: string;
  headers?: Record<string, unknown>;
  mandatory?: boolean;
}
export interface PublishMsg {
  exchange: string;
  routingKey: string;
  body: unknown;
  options?: PublishOptions;
}
export type RawHandler = (msg: ConsumeMessage, ch: Channel) => Promise<void>;

interface ConsumerReg {
  queue: string;
  handler: RawHandler;
  prefetch: number;
  ch?: Channel;
  tag?: string;
}

/**
 * Thin, reconnecting wrapper around amqplib.
 *  - publisher confirms: publish() resolves only once the broker has the message on disk
 *  - topology (exchanges, queues, retry tiers, DLQs, bindings) is declared from the contracts
 *  - after a broker restart it reconnects, redeclares topology and re-attaches every consumer
 */
export class Broker {
  private conn: ChannelModel | null = null;
  private pub: ConfirmChannel | null = null;
  private consumers: ConsumerReg[] = [];
  private ready: Promise<void>;
  private markReady!: () => void;
  private connecting = false;
  private closing = false;
  private consumersPaused = false;

  constructor(
    private readonly url: string,
    private readonly log: Logger,
    private readonly queues: QueueDef[] = ALL_QUEUES,
  ) {
    this.ready = new Promise<void>((r) => (this.markReady = r));
  }

  async start(): Promise<void> {
    await this.connectLoop();
  }

  isConnected(): boolean {
    return this.conn !== null && this.pub !== null;
  }

  private armReady(): void {
    this.ready = new Promise<void>((r) => (this.markReady = r));
  }

  private async connectLoop(): Promise<void> {
    if (this.connecting) return this.ready;
    this.connecting = true;
    let attempt = 0;
    while (!this.closing) {
      try {
        const conn = await connect(this.url.includes('?') ? this.url : `${this.url}?heartbeat=20`);
        conn.on('error', (e: Error) => this.log.warn({ err: e.message }, 'amqp connection error'));
        conn.on('close', () => {
          if (this.closing || this.conn !== conn) return;
          this.log.warn('amqp connection lost; reconnecting');
          this.conn = null;
          this.pub = null;
          for (const c of this.consumers) {
            c.ch = undefined;
            c.tag = undefined;
          }
          this.armReady();
          this.connecting = false;
          void this.connectLoop();
        });
        const pub = await conn.createConfirmChannel();
        pub.on('error', (e: Error) => this.log.warn({ err: e.message }, 'amqp publisher channel error'));
        pub.on('return', (m) => this.log.error({ routingKey: m.fields.routingKey }, 'unroutable message returned by broker'));
        this.conn = conn;
        this.pub = pub;
        await this.declareTopology();
        if (!this.consumersPaused) for (const c of this.consumers) await this.attach(c);
        this.connecting = false;
        this.markReady();
        this.log.info('amqp connected');
        return;
      } catch (e) {
        attempt++;
        if (attempt === 1 || attempt % 10 === 0) this.log.warn({ err: (e as Error).message, attempt }, 'waiting for rabbitmq');
        await sleep(Math.min(500 * attempt, 5_000));
      }
    }
  }

  private async waitReady(timeoutMs: number): Promise<void> {
    await Promise.race([this.ready, sleep(timeoutMs).then(() => Promise.reject(new Error('broker not available')))]);
  }

  /** Idempotent: declares everything in the contracts so a queue exists before anyone publishes to it. */
  async declareTopology(): Promise<void> {
    const ch = await this.conn!.createChannel();
    try {
      await ch.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
      await ch.assertExchange(JOBS_EXCHANGE, 'direct', { durable: true });
      for (const q of this.queues) {
        const args: Record<string, unknown> = { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': `${q.name}.dlq` };
        if (q.priority) args['x-max-priority'] = 9;
        await ch.assertQueue(q.name, { durable: true, arguments: args });
        await ch.assertQueue(`${q.name}.dlq`, { durable: true });
        for (let i = 0; i < RETRY.tiersMs.length; i++) {
          await ch.assertQueue(`${q.name}.retry.${i + 1}`, {
            durable: true,
            arguments: { 'x-message-ttl': RETRY.tiersMs[i], 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': q.name },
          });
        }
        if (q.kind === 'events') for (const key of bindingKeys(q)) await ch.bindQueue(q.name, EVENTS_EXCHANGE, key);
        else await ch.bindQueue(q.name, JOBS_EXCHANGE, q.name);
      }
    } finally {
      await ch.close().catch(() => undefined);
    }
  }

  async publish(msg: PublishMsg, timeoutMs = 30_000): Promise<void> {
    return this.publishMany([msg], timeoutMs);
  }

  /** Publishes all messages, then waits until the broker confirmed every one. */
  async publishMany(msgs: PublishMsg[], timeoutMs = 30_000): Promise<void> {
    await this.waitReady(timeoutMs);
    const ch = this.pub;
    if (!ch) throw new Error('broker not available');
    const confirms: Array<Promise<void>> = [];
    for (const m of msgs) {
      const content = Buffer.from(JSON.stringify(m.body));
      confirms.push(
        new Promise<void>((resolve, reject) => {
          const flowing = ch.publish(
            m.exchange,
            m.routingKey,
            content,
            {
              persistent: true,
              contentType: 'application/json',
              priority: m.options?.priority,
              messageId: m.options?.messageId,
              headers: m.options?.headers,
              mandatory: m.options?.mandatory ?? m.exchange === JOBS_EXCHANGE,
            },
            (err) => (err ? reject(err) : resolve()),
          );
          void flowing;
        }),
      );
      // simple flow control: do not let the socket buffer grow without bound
      if (confirms.length % 200 === 0) await new Promise((r) => setImmediate(r));
    }
    await Promise.all(confirms);
  }

  /** Registers a consumer; it is re-attached automatically after a reconnect. */
  async consume(queue: string, handler: RawHandler, prefetch: number): Promise<void> {
    const reg: ConsumerReg = { queue, handler, prefetch };
    this.consumers.push(reg);
    if (this.conn && !this.consumersPaused) await this.attach(reg);
  }

  private async attach(reg: ConsumerReg): Promise<void> {
    if (!this.conn) return;
    const ch = await this.conn.createChannel();
    ch.on('error', (e: Error) => this.log.warn({ err: e.message, queue: reg.queue }, 'consumer channel error'));
    await ch.prefetch(reg.prefetch);
    const { consumerTag } = await ch.consume(
      reg.queue,
      (msg) => {
        if (msg) void reg.handler(msg, ch);
      },
      { noAck: false },
    );
    reg.ch = ch;
    reg.tag = consumerTag;
  }

  /** Stop receiving new messages (in-flight ones finish). Used by pause chaos and graceful shutdown. */
  async pauseConsuming(): Promise<void> {
    this.consumersPaused = true;
    for (const c of this.consumers) {
      if (c.ch && c.tag) await c.ch.cancel(c.tag).catch(() => undefined);
      c.tag = undefined;
    }
  }

  async resumeConsuming(): Promise<void> {
    this.consumersPaused = false;
    for (const c of this.consumers) {
      if (!c.tag) {
        await c.ch?.close().catch(() => undefined);
        await this.attach(c);
      }
    }
  }

  async queueDepth(queue: string): Promise<{ messages: number; consumers: number }> {
    const ch = await this.conn!.createChannel();
    try {
      const r = await ch.checkQueue(queue);
      return { messages: r.messageCount, consumers: r.consumerCount };
    } finally {
      await ch.close().catch(() => undefined);
    }
  }

  /** Peeks at messages of a queue (DLQ inspection). Messages are requeued, not consumed. */
  async peek(queue: string, max = 20): Promise<Array<{ body: unknown; headers: Record<string, unknown> }>> {
    const ch = await this.conn!.createChannel();
    const out: Array<{ body: unknown; headers: Record<string, unknown> }> = [];
    try {
      const got: GetMessage[] = [];
      for (let i = 0; i < max; i++) {
        const m = await ch.get(queue, { noAck: false });
        if (!m) break;
        got.push(m);
        let body: unknown = m.content.toString();
        try {
          body = JSON.parse(m.content.toString());
        } catch {
          /* keep raw text */
        }
        out.push({ body, headers: (m.properties.headers ?? {}) as Record<string, unknown> });
      }
      for (const m of got) ch.nack(m, false, true);
    } finally {
      await ch.close().catch(() => undefined);
    }
    return out;
  }

  /** Moves up to `max` messages from a DLQ back to the live queue (operator redrive). */
  async redrive(dlq: string, target: string, max = 1000): Promise<number> {
    const ch = await this.conn!.createChannel();
    let n = 0;
    try {
      for (; n < max; n++) {
        const m = await ch.get(dlq, { noAck: false });
        if (!m) break;
        const headers = { ...(m.properties.headers ?? {}) } as Record<string, unknown>;
        delete headers['x-attempt'];
        await this.publish({ exchange: '', routingKey: target, body: JSON.parse(m.content.toString()), options: { priority: m.properties.priority, headers } });
        ch.ack(m);
      }
    } finally {
      await ch.close().catch(() => undefined);
    }
    return n;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.pauseConsuming().catch(() => undefined);
    await this.conn?.close().catch(() => undefined);
    this.conn = null;
    this.pub = null;
  }
}
