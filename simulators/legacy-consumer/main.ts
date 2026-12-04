import { QUEUES } from '@ph/contracts';
import { route, runService } from '@ph/kernel';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { legacyConsumer, legacyKeys, legacyState, memory } from './consumer';

/**
 * legacy-consumer fixture (scenario 17, port 8206): an OLD BUILD of a consumer that only understands card.issued v1
 * (see consumer.ts for the strict parser).
 *
 * Its queue (q.legacy.cards) is pinned to routing key card.issued.v1, so it only receives messages while the relay
 * dual-publishes v1 (the Redis switch). It registers through the kernel ConsumerHost like any consumer, so it shows up as
 * a live v1 consumer and the registry refuses to retire v1 while it is alive. No database: counts live in memory and in
 * Redis; GET /state shows them, POST /_reset forgets them.
 */
const keys = legacyKeys();
const consumers = (ctx: ServiceContext): ConsumerSpec[] => [legacyConsumer(ctx.redis, QUEUES.legacyCards, keys)];

function routes(ctx: ServiceContext) {
  return [
    route({
      method: 'get',
      path: '/state',
      summary: 'What the legacy (v1-only) consumer has received and rejected',
      description: 'received = items parsed with the strict v1 schema; duplicates = (candidate, version) pairs seen more than once; errors = messages it could not parse (they are dead-lettered).',
      tags: ['Simulator', 'Legacy consumer'],
      auth: 'public',
      handler: async () => legacyState(ctx.redis, QUEUES.legacyCards, keys),
    }),
    route({
      method: 'post',
      path: '/_reset',
      summary: 'Forget what the legacy consumer has seen',
      tags: ['Simulator', 'Legacy consumer'],
      auth: 'public',
      handler: async () => {
        await ctx.redis.del(keys.totals, keys.counts, keys.last, keys.errors);
        memory.received = memory.batches = memory.errors = 0;
        return { reset: true };
      },
    }),
  ];
}

void runService({ name: 'legacy-consumer', port: Number(process.env.PORT ?? 8206), database: false, consumers, routes });
