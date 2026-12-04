import type { Redis } from '../redis';

/**
 * Runtime switches for event evolution, stored in Redis so they change without a deploy:
 *   dual:<type>  -> versions (besides the current one) the relay ALSO publishes, downcast
 *                   from the current shape. Turned on while old consumers still exist.
 * Consumers announce which versions they bind; the registry refuses to retire a version
 * while a live consumer would be left without it.
 */
const CONFIG = 'ph:event-config';

export async function setDualPublish(redis: Redis, type: string, versions: number[]): Promise<void> {
  if (versions.length === 0) await redis.hdel(CONFIG, `dual:${type}`);
  else await redis.hset(CONFIG, `dual:${type}`, JSON.stringify(versions));
}

export async function getDualPublish(redis: Redis): Promise<Record<string, number[]>> {
  const all = await redis.hgetall(CONFIG);
  const out: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith('dual:')) out[k.slice(5)] = JSON.parse(v) as number[];
  return out;
}

/** Cache so the relay does not hit Redis for every batch. */
export class DualPublishCache {
  private value: Record<string, number[]> = {};
  private at = 0;
  constructor(private readonly redis: Redis | undefined) {}
  async get(): Promise<Record<string, number[]>> {
    if (!this.redis) return this.value;
    if (Date.now() - this.at > 1_000) {
      this.value = await getDualPublish(this.redis).catch(() => this.value);
      this.at = Date.now();
    }
    return this.value;
  }
}

export interface ConsumerPresence {
  service: string;
  instance: string;
  queue: string;
  /** type -> versions this consumer is bound to */
  bindings: Record<string, number[]>;
  at: number;
}

const presenceKey = (queue: string, instance: string) => `ph:consumers:${queue}:${instance}`;

export async function announceConsumer(redis: Redis, p: ConsumerPresence): Promise<void> {
  await redis.set(presenceKey(p.queue, p.instance), JSON.stringify(p), 'EX', 45);
}

export async function listConsumers(redis: Redis): Promise<ConsumerPresence[]> {
  const out: ConsumerPresence[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'ph:consumers:*', 'COUNT', 200);
    cursor = next;
    if (keys.length) {
      const vals = await redis.mget(...keys);
      for (const v of vals) if (v) out.push(JSON.parse(v) as ConsumerPresence);
    }
  } while (cursor !== '0');
  return out;
}

/** A version can be retired only if every live consumer of the type also binds a higher version. */
export function blockersForRetiring(consumers: ConsumerPresence[], type: string, version: number): ConsumerPresence[] {
  return consumers.filter((c) => {
    const v = c.bindings[type];
    return v && v.includes(version) && !v.some((x) => x > version);
  });
}
