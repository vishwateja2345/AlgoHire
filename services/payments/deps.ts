import type { ServiceContext } from '@ph/kernel';
import { defaultConfig } from './config';
import { HttpGatewayClient } from './gateway';
import { meterGateway } from './metrics';
import type { Deps } from './types';

const cache = new WeakMap<object, Deps>();

/** Production wiring: the real pool/clock of the service and the (metered) HTTP gateway client. Memoised per service context. */
export function depsOf(ctx: ServiceContext): Deps {
  let d = cache.get(ctx);
  if (!d) {
    const cfg = defaultConfig();
    d = { pool: ctx.pool, clock: ctx.clock, gateway: meterGateway(new HttpGatewayClient(undefined, cfg.gatewayTimeoutMs)), cfg };
    cache.set(ctx, d);
  }
  return d;
}
