import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import { consumers } from './handlers';
import { depsOf } from './deps';
import { routes } from './routes';
import { sweepAll } from './sweep';

/*
 * payments: exam fee, objection fee, refunds and the ledger. Any number of replicas (ROLE=api|worker|all) may run, and any of
 * them may be SIGKILLed at any moment: all state is in Postgres, every transition is one transaction, every external effect is
 * idempotent, and the reconcile loop re-queues whatever a dead process left half-way.
 */
void runService({
  name: 'payments',
  port: SERVICE_PORTS.payments,
  routes,
  consumers,
  start: (ctx) => {
    // every 3 s: verify intents/callbacks/refunds that are waiting for the gateway and have no verification in flight
    startLoop(ctx, 'reconcile', 3_000, async () => void (await sweepAll(depsOf(ctx))), { exclusive: true });
  },
});
