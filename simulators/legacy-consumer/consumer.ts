import { z } from 'zod';
import type { QueueDef } from '@ph/contracts';
import type { ConsumerSpec, Redis } from '@ph/kernel';

/**
 * The legacy consumer's brain: an OLD BUILD that only understands card.issued v1.
 *
 * It deliberately has NO upcasting (`raw: true` hands it the message exactly as it travelled) and parses with a STRICT v1
 * schema: centre is a string, shift is a number, and any unknown field is an error. Anything else throws a ZodError, which
 * the kernel dead-letters at once - that is what makes scenario 17 honest: this consumer really cannot read v2.
 */
export const CardIssuedItemV1 = z.strictObject({
  candidateId: z.string(),
  rollNo: z.string(),
  version: z.number().int(),
  token: z.string(),
  objectKey: z.string(),
  centre: z.string(),
  shift: z.number().int().min(1).max(9),
  seatNo: z.number().int(),
  issuedAt: z.string(),
});
export const CardIssuedV1 = z.strictObject({ items: z.array(CardIssuedItemV1) });

export interface LegacyKeys {
  counts: string;
  last: string;
  errors: string;
  totals: string;
}
export const legacyKeys = (prefix = 'legacy:v1'): LegacyKeys => ({ counts: `${prefix}:counts`, last: `${prefix}:last`, errors: `${prefix}:errors`, totals: `${prefix}:totals` });

export const memory = { received: 0, batches: 0, errors: 0 };

export function legacyConsumer(redis: Redis, queue: QueueDef, keys: LegacyKeys = legacyKeys()): ConsumerSpec {
  return {
    queue,
    inbox: false, // no database in this fixture
    raw: true, // no schema validation and no upcasting by the kernel: the old build parses the wire format itself
    handler: async (env) => {
      let parsed: z.infer<typeof CardIssuedV1>;
      try {
        parsed = CardIssuedV1.parse(env.payload);
      } catch (e) {
        memory.errors++;
        const entry = JSON.stringify({ id: env.id, wireVersion: env.version, error: (e as Error).message.slice(0, 300), at: new Date().toISOString() });
        await redis.multi().hincrby(keys.totals, 'errors', 1).lpush(keys.errors, entry).ltrim(keys.errors, 0, 49).exec().catch(() => undefined);
        throw e; // not swallowed: the kernel dead-letters a message that cannot be parsed
      }
      memory.batches++;
      memory.received += parsed.items.length;
      const pipe = redis.multi().hincrby(keys.totals, 'received', parsed.items.length).hincrby(keys.totals, 'batches', 1);
      for (const i of parsed.items) pipe.hincrby(keys.counts, `${i.candidateId}|v${i.version}`, 1);
      for (const i of parsed.items.slice(-5)) pipe.lpush(keys.last, JSON.stringify({ candidateId: i.candidateId, version: i.version, centre: i.centre, shift: i.shift, seatNo: i.seatNo, wireVersion: env.version }));
      pipe.ltrim(keys.last, 0, 49);
      await pipe.exec();
    },
  };
}

export async function legacyState(redis: Redis, queue: QueueDef, keys: LegacyKeys = legacyKeys()) {
  const [totals, counts, last, errs] = await Promise.all([redis.hgetall(keys.totals), redis.hgetall(keys.counts), redis.lrange(keys.last, 0, 19), redis.lrange(keys.errors, 0, 19)]);
  const values = Object.values(counts).map(Number);
  return {
    queue: queue.name,
    boundVersions: { 'card.issued': [1] },
    received: Number(totals.received ?? 0),
    batches: Number(totals.batches ?? 0),
    errors: Number(totals.errors ?? 0),
    distinctCandidateVersions: values.length,
    duplicates: values.filter((n) => n > 1).length,
    lastItems: last.map((x) => JSON.parse(x)),
    lastErrors: errs.map((x) => JSON.parse(x)),
    process: { ...memory },
  };
}
