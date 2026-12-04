import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/**
 * Trace context carried implicitly through HTTP requests, message handlers and the
 * events they emit. One traceId follows a candidate action across every service.
 */
export interface TraceContext {
  traceId: string;
  /** id of the message / request that caused the work (becomes causationId on emitted events) */
  causationId?: string;
  examId?: string;
  userId?: string;
  role?: string;
}

const als = new AsyncLocalStorage<TraceContext>();

export const newTraceId = (): string => randomBytes(8).toString('hex');

export function runWithContext<T>(ctx: TraceContext, fn: () => T): T {
  return als.run(ctx, fn);
}
export function getContext(): TraceContext | undefined {
  return als.getStore();
}
export function currentTraceId(): string | undefined {
  return als.getStore()?.traceId;
}
