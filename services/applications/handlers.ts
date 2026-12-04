import { QUEUES } from '@ph/contracts';
import type { ConsumerSpec, ServiceContext } from '@ph/kernel';
import { handlePaymentEvent } from './completion';

/** Payment events complete applications. The kernel's inbox makes redelivery a no-op; the handler's conditional update covers re-emitted ones. */
export function consumers(ctx: ServiceContext): ConsumerSpec[] {
  return [
    {
      queue: QUEUES.applicationsPayments,
      handler: (env, hc) => handlePaymentEvent({ clock: ctx.clock, log: ctx.log }, env, hc),
    },
  ];
}
