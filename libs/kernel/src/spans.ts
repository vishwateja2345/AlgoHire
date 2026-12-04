import type { Redis } from './redis';
import { runtime } from './runtime';

/**
 * One "span" per HTTP request / handled message, appended to a Redis list keyed by trace id
 * (24h TTL, capped). Together with the ledger's events, a single trace id reconstructs what
 * every service did for a request, job or event. High-volume queues are sampled; failures never are.
 */
export interface Span {
  traceId: string;
  spanId: string;
  parentId?: string | null;
  service: string;
  instance: string;
  kind: 'http' | 'event' | 'job';
  name: string;
  startedAt: string;
  durationMs: number;
  outcome: 'ok' | 'error' | 'retry' | 'dead' | 'duplicate';
  attempt?: number;
  attrs?: Record<string, unknown>;
}

export function recordSpan(span: Omit<Span, 'service' | 'instance'>): void {
  const rt = runtime();
  if (!rt.redis) return;
  const key = `span:${span.traceId}`;
  const body = JSON.stringify({ ...span, service: rt.service, instance: rt.instance });
  rt.redis
    .multi()
    .rpush(key, body)
    .ltrim(key, -3000, -1)
    .expire(key, 86_400)
    .exec()
    .catch(() => undefined);
}

export async function readSpans(redis: Redis, traceId: string): Promise<Span[]> {
  const raw = await redis.lrange(`span:${traceId}`, 0, -1);
  return raw.map((r) => JSON.parse(r) as Span);
}
