import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { opsRoutes } from '../../services/gateway/ops';
import type { ServiceContext } from '@ph/kernel';

/**
 * The control room's queue view reads the broker's management API. When that API is slow or unreachable the operator must get a clean
 * 503 BROKER_MGMT_UNAVAILABLE (retry later), never the generic 500 INTERNAL a thrown fetch error used to become.
 */
const ctx = (amqpUrl: string): ServiceContext => ({ cfg: { serviceToken: 'x', amqpUrl, demoMode: false, chaosEnabled: false, publicBaseUrl: 'http://x' } }) as unknown as ServiceContext;
const queuesRoute = (c: ServiceContext) => opsRoutes(c).find((r) => r.path === '/api/v1/ops/queues' && r.method === 'get')!;

describe('GET /api/v1/ops/queues when the broker management API misbehaves', () => {
  const saved = process.env.RABBITMQ_MGMT_URL;
  let server: http.Server | undefined;
  afterEach(() => {
    if (saved === undefined) delete process.env.RABBITMQ_MGMT_URL;
    else process.env.RABBITMQ_MGMT_URL = saved;
    server?.close();
    server = undefined;
  });

  it('answers 503 BROKER_MGMT_UNAVAILABLE when nothing listens', async () => {
    process.env.RABBITMQ_MGMT_URL = 'http://127.0.0.1:1';
    await expect(queuesRoute(ctx('amqp://ph:ph@127.0.0.1:5672')).handler({} as never)).rejects.toMatchObject({ status: 503, code: 'BROKER_MGMT_UNAVAILABLE' });
  });

  it('answers 502 BROKER_MGMT_UNAVAILABLE when the API answers an error', async () => {
    server = http.createServer((_req, res) => res.writeHead(401).end('no'));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    process.env.RABBITMQ_MGMT_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await expect(queuesRoute(ctx('amqp://ph:ph@127.0.0.1:5672')).handler({} as never)).rejects.toMatchObject({ status: 502, code: 'BROKER_MGMT_UNAVAILABLE' });
  });

  it('uses the configured virtual host and includes in-flight work in every total', async () => {
    let requestPath: string | undefined;
    server = http.createServer((req, res) => {
      requestPath = req.url;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([
        { name: 'jobs.cards.render', messages_ready: 5, messages_unacknowledged: 1 },
        { name: 'jobs.cards.render.retry.1', messages_ready: 4, messages_unacknowledged: 1 },
        { name: 'jobs.cards.render.dlq', messages_ready: 3, messages_unacknowledged: 1 },
      ]));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    process.env.RABBITMQ_MGMT_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const result = await queuesRoute(ctx('amqp://ph:ph@127.0.0.1:5672/operations%2Findia')).handler({} as never);
    expect(requestPath).toBe('/api/queues/operations%2Findia');
    expect(result).toMatchObject({ totals: { backlog: 6, retrying: 5, deadLettered: 4 } });
  });
});
