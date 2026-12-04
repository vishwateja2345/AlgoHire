import type { Redis } from './redis';
import { runtime } from './runtime';

/**
 * One "span" per HTTP request / handled message, appended to a Redis list keyed by trace id
 * (6 h TTL by default, capped). Together with the ledger's events, a single trace id reconstructs what
 * every service did for a request, job or event. High-volume paths are sampled and failures are not.
 *
 * Tracing must never cost more than the work it describes, so it is bounded twice: sampling is decided from the trace id
 * (every service keeps or drops the same traces, so a kept trace is whole), and each process writes at most
 * SPAN_MAX_PER_SEC spans a second however busy it is (the excess is counted, not stored).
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

/** Same answer in every process for the same trace id: 0 keeps nothing, 1 keeps everything. */
export function traceSampled(traceId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let h = 0x811c9dc5;
  for (let i = 0; i < traceId.length; i++) h = Math.imul(h ^ traceId.charCodeAt(i), 0x01000193);
  return (h >>> 0) % 10_000 < Math.round(rate * 10_000);
}

/** Token bucket: `perSec` writes a second on average, a burst of one second's worth. */
export function createSpanLimiter(perSec: number): (now?: number) => boolean {
  let tokens = perSec;
  let last: number | undefined;
  return (now = Date.now()) => {
    tokens = Math.min(perSec, tokens + (last === undefined ? 0 : ((now - last) / 1000) * perSec));
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

const allowSpan = createSpanLimiter(Number(process.env.SPAN_MAX_PER_SEC ?? 20));
const SPAN_TTL_SEC = Number(process.env.SPAN_TTL_SEC ?? 6 * 3600);
let dropped = 0;
/** Spans not stored because the process was over its budget (for the metrics page and for tests). */
export const droppedSpans = (): number => dropped;

export function recordSpan(span: Omit<Span, 'service' | 'instance'>): void {
  const rt = runtime();
  if (!rt.redis) return;
  if (!allowSpan()) {
    dropped++;
    return;
  }
  const key = `span:${span.traceId}`;
  const body = JSON.stringify({ ...span, service: rt.service, instance: rt.instance });
  rt.redis
    .multi()
    .rpush(key, body)
    .ltrim(key, -3000, -1)
    .expire(key, SPAN_TTL_SEC)
    .exec()
    .catch(() => undefined);
}

export async function readSpans(redis: Redis, traceId: string): Promise<Span[]> {
  const raw = await redis.lrange(`span:${traceId}`, 0, -1);
  return raw.map((r) => JSON.parse(r) as Span);
}
