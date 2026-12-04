import type { Clock } from './clock';
import { SystemClock } from './clock';
import type { Redis } from './redis';

/** Process-wide facts the kernel needs when it builds envelopes (who produced it, what time it is). */
export interface Runtime {
  service: string;
  instance: string;
  clock: Clock;
  redis?: Redis;
}

const rt: Runtime = { service: 'unknown', instance: 'unknown', clock: new SystemClock() };

export function setRuntime(patch: Partial<Runtime>): void {
  Object.assign(rt, patch);
}
export function runtime(): Runtime {
  return rt;
}
