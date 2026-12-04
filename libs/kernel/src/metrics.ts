import client from 'prom-client';

export const metricsRegistry = new client.Registry();
client.collectDefaultMetrics({ register: metricsRegistry });

export const messagesTotal = new client.Counter({
  name: 'ph_messages_total',
  help: 'Messages handled by consumers',
  labelNames: ['queue', 'outcome'] as const,
  registers: [metricsRegistry],
});
export const messageSeconds = new client.Histogram({
  name: 'ph_message_seconds',
  help: 'Handler duration',
  labelNames: ['queue'] as const,
  buckets: [0.005, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60],
  registers: [metricsRegistry],
});
export const outboxPublished = new client.Counter({
  name: 'ph_outbox_published_total',
  help: 'Rows published by the outbox relay',
  registers: [metricsRegistry],
});
export const httpRequests = new client.Histogram({
  name: 'ph_http_request_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});
export const gauge = (name: string, help: string) => new client.Gauge({ name, help, registers: [metricsRegistry] });
export const counter = (name: string, help: string, labelNames: string[] = []) =>
  new client.Counter({ name, help, labelNames, registers: [metricsRegistry] });
