import { errMsg } from './errors';
import { sleep } from './ids';
import { withLock } from './redis';
import type { ServiceContext } from './service';

export interface LoopOptions {
  /** run on one replica at a time (Redis lock) - for sweepers/schedulers that must not overlap */
  exclusive?: boolean;
  /** run immediately at start instead of after the first interval */
  immediate?: boolean;
}

/**
 * Background loop with error isolation. Used for schedulers and sweepers: result publication timers,
 * payment reconciliation, notification receipt reconciliation, delivery retries, stuck-run watchdogs.
 * Business time inside `fn` must come from ctx.clock, never from Date.now().
 */
export function startLoop(ctx: ServiceContext, name: string, intervalMs: number, fn: () => Promise<void>, opts: LoopOptions = {}): { stop: () => void } {
  let stopped = false;
  const tick = async () => {
    try {
      if (opts.exclusive) {
        await withLock(ctx.redis, `loop:${ctx.cfg.service}:${name}`, Math.max(intervalMs * 4, 10_000), fn);
      } else {
        await fn();
      }
    } catch (e) {
      ctx.log.warn({ loop: name, err: errMsg(e) }, 'loop iteration failed');
    }
  };
  void (async () => {
    if (!opts.immediate) await sleep(intervalMs);
    while (!stopped) {
      await tick();
      await sleep(intervalMs);
    }
  })();
  return { stop: () => (stopped = true) };
}
