import type { Redis } from '../redis';

/**
 * Runtime switches for event evolution, stored in Redis so they change without a deploy:
 *   dual:<type>  -> versions (besides the current one) the relay ALSO publishes, downcast
 *                   from the current shape. Turned on while old consumers still exist.
 * Consumers announce which versions they bind; the registry refuses to retire a version
 * while a live consumer would be left without it.
 */
const CONFIG = 'ph:event-config';

/**
 * AMQP header the relay puts on every dual-published copy: the version of the ORIGINAL event it was downcast from.
 * A copy has the same message id as the original, so a consumer that binds both versions would otherwise let whichever of the two reached
 * its inbox first decide, and the copy is lossy (it is converted down and then back up: fields the old shape does not have are filled
 * with defaults). Consumers that also bind the original version therefore ignore the copy; consumers pinned to the old version (and the
 * ledger, which keeps every version) still take it.
 */
export const DOWNCAST_HEADER = 'x-downcast-from';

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
/** Sorted set of live presence keys scored by expiry time: listing never has to scan the whole keyspace. */
const PRESENCE_INDEX = 'ph:consumer-index';
const PRESENCE_TTL_S = 45;

export async function announceConsumer(redis: Redis, p: ConsumerPresence): Promise<void> {
  const key = presenceKey(p.queue, p.instance);
  await redis
    .multi()
    .set(key, JSON.stringify(p), 'EX', PRESENCE_TTL_S)
    .zadd(PRESENCE_INDEX, Date.now() + PRESENCE_TTL_S * 1000, key)
    .zremrangebyscore(PRESENCE_INDEX, '-inf', Date.now())
    .exec();
}

export async function listConsumers(redis: Redis): Promise<ConsumerPresence[]> {
  await redis.zremrangebyscore(PRESENCE_INDEX, '-inf', Date.now());
  const keys = await redis.zrange(PRESENCE_INDEX, 0, -1);
  if (keys.length === 0) return [];
  const out: ConsumerPresence[] = [];
  for (const v of await redis.mget(...keys)) if (v) out.push(JSON.parse(v) as ConsumerPresence);
  return out;
}

/** A version can be retired only if every live consumer of the type also binds a higher version. */
export function blockersForRetiring(consumers: ConsumerPresence[], type: string, version: number): ConsumerPresence[] {
  return consumers.filter((c) => {
    const v = c.bindings[type];
    return v && v.includes(version) && !v.some((x) => x > version);
  });
}
