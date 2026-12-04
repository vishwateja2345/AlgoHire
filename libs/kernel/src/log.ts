import pino from 'pino';
import { getContext } from './context';

export type Logger = pino.Logger;

let root: Logger | null = null;

/** JSON logs; every line carries service, instance, traceId and examId when known. */
export function createLogger(service: string, instance?: string, level = 'info'): Logger {
  root = pino({
    level,
    base: { service, instance },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const c = getContext();
      return c ? { traceId: c.traceId, examId: c.examId } : {};
    },
  });
  return root;
}

export function log(): Logger {
  return root ?? (root = createLogger('unknown'));
}
