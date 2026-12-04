import { z } from 'zod';
import { STREAMED, created, route } from '@ph/kernel';
import type { RouteDef } from '@ph/kernel';
import { ControlPatchSchema } from './control';
import type { GatewaySim } from './sim';

const OrderParams = z.object({ orderId: z.string().min(1) });

const checkoutPage = (orderId: string): string => `<!doctype html><meta charset="utf-8"><title>Simulated bank checkout</title>
<body style="font-family:system-ui;max-width:28rem;margin:3rem auto">
<h2>Simulated bank checkout</h2><p>Order <code>${orderId.replace(/[^\w-]/g, '')}</code></p>
<button id="ok">Pay successfully</button> <button id="no">Fail the payment</button><pre id="out"></pre>
<script>
for (const [id, outcome] of [['ok','success'],['no','fail']]) document.getElementById(id).onclick = async () => {
  const r = await fetch('/v1/orders/${orderId.replace(/[^\w-]/g, '')}/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome }) });
  document.getElementById('out').textContent = r.status + ' ' + await r.text();
};
</script></body>`;

/** Gateway-facing API (as the payments service sees it) plus the simulator's own control plane. */
export function simRoutes(sim: GatewaySim): RouteDef[] {
  return [
    route({
      method: 'post',
      path: '/v1/orders',
      summary: 'Create a payment order (idempotent on the Idempotency-Key header)',
      description:
        'The same Idempotency-Key always yields the same order, never a second one. With createTimeoutCount > 0 the order IS created but the answer arrives only after createTimeoutMs; with createFailCount > 0 the answer is 503 and nothing is created.',
      tags: ['Gateway'],
      auth: 'public',
      body: z.object({
        amountPaise: z.number().int().min(1).max(100_000_000),
        currency: z.string().default('INR'),
        receipt: z.string().min(1).max(200),
        examId: z.string().min(1).max(100),
        notifyUrl: z.string().max(2000).default(''),
      }),
      handler: async (c) => {
        const key = c.req.header('idempotency-key') ?? null;
        const { replay, order } = await sim.createOrder(c.body, key);
        const out = { orderId: order.orderId, status: order.status, checkoutUrl: order.checkoutUrl };
        return replay ? { ...out, idempotentReplay: true } : created(out);
      },
    }),
    route({
      method: 'get',
      path: '/v1/orders/:orderId',
      summary: 'Authoritative status of an order',
      description: 'status is CREATED | PENDING | CAPTURED | FAILED | EXPIRED. 404 for an unknown order. It can lag behind or disagree with callbacks according to the control switches.',
      tags: ['Gateway'],
      auth: 'public',
      params: OrderParams,
      handler: async (c) => sim.getOrder(c.params.orderId),
    }),
    route({
      method: 'post',
      path: '/v1/orders/:orderId/pay',
      summary: 'The customer pays (or fails to pay) at the bank',
      description: 'Used by the scenario runner and the demo UI. On success the order is captured (subject to the control switches) and callbacks are scheduled on the exam clock. With doubleCapture a second pay captures again under a NEW order of the same receipt.',
      tags: ['Customer'],
      auth: 'public',
      params: OrderParams,
      body: z.object({ outcome: z.enum(['success', 'fail']).default('success') }),
      handler: async (c) => sim.pay(c.params.orderId, c.body.outcome),
    }),
    route({
      method: 'post',
      path: '/v1/orders/:orderId/expire',
      summary: 'Let the order expire (the customer never paid in time)',
      tags: ['Customer'],
      auth: 'public',
      params: OrderParams,
      handler: async (c) => sim.expire(c.params.orderId),
    }),
    route({
      method: 'post',
      path: '/v1/orders/:orderId/refunds',
      summary: 'Refund part or all of a captured order (idempotent on refundRef)',
      tags: ['Gateway'],
      auth: 'public',
      params: OrderParams,
      body: z.object({ amountPaise: z.number().int().min(1), refundRef: z.string().min(1).max(200) }),
      handler: async (c) => sim.refund(c.params.orderId, c.body),
    }),
    route({
      method: 'get',
      path: '/checkout/:orderId',
      summary: 'Hosted checkout page of the simulated bank',
      tags: ['Customer'],
      auth: 'public',
      params: OrderParams,
      handler: async (c) => {
        await sim.getOrder(c.params.orderId);
        c.res.type('html').send(checkoutPage(c.params.orderId));
        return STREAMED;
      },
    }),
    route({ method: 'get', path: '/_control', summary: 'Current fault switches', tags: ['Control'], auth: 'public', handler: async () => sim.control() }),
    route({
      method: 'put',
      path: '/_control',
      summary: 'Change fault switches (partial update)',
      tags: ['Control'],
      auth: 'public',
      body: ControlPatchSchema,
      handler: async (c) => sim.setControl(c.body),
    }),
    route({
      method: 'post',
      path: '/_reset',
      summary: 'Forget every order, refund and callback and restore the default switches',
      tags: ['Control'],
      auth: 'public',
      handler: async () => {
        await sim.reset();
        return { reset: true };
      },
    }),
    route({ method: 'get', path: '/_stats', summary: 'Ground truth: what the gateway really did (captures per receipt, refunds per refundRef, callbacks)', tags: ['Control'], auth: 'public', handler: async () => sim.stats() }),
  ];
}
