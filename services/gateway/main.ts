import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import { mountEdge } from './edge';
import { mountSimProxy, operatorsOnly, opsRoutes } from './ops';

// Stateless edge: no database, no outbox. Redis (rate limit, clock) and the broker (queue/DLQ tools) only.
void runService({
  name: 'gateway',
  port: SERVICE_PORTS.gateway,
  database: false,
  routes: (ctx) => opsRoutes(ctx).map(operatorsOnly),
  beforeRoutes: (app, ctx) => {
    mountSimProxy(app, ctx);
    mountEdge(app, ctx);
  },
});
