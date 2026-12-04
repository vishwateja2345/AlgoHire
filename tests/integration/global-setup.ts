/**
 * The kernel tests declare broker queues named `test.*` (jobs, events, retry tiers, dead letters). They must not outlive
 * the run: leftovers hold messages that nobody consumes and would inflate the control room's queue totals. Every
 * integration run therefore starts and ends by deleting the idle ones through the broker's management API. A queue
 * that has a consumer, or was used a moment ago, belongs to a test that is still running (another run on the same
 * broker, for instance) and is left alone.
 */
const amqp = process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672';

async function removeIdleTestQueues(idleMs: number): Promise<void> {
  const u = new URL(amqp);
  const base = process.env.RABBITMQ_MGMT_URL ?? `http://${u.hostname}:15672`;
  const vhost = encodeURIComponent(decodeURIComponent(u.pathname.slice(1)) || '/');
  const headers = { authorization: `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}` };
  try {
    const res = await fetch(`${base}/api/queues/${vhost}?columns=name,consumers,idle_since`, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return;
    const now = Date.now();
    const idle = ((await res.json()) as Array<{ name: string; consumers?: number; idle_since?: string }>).filter((q) => {
      if (!q.name.startsWith('test.') || (q.consumers ?? 0) > 0) return false;
      const since = q.idle_since ? Date.parse(`${q.idle_since.replace(' ', 'T')}Z`) : 0;
      return Number.isNaN(since) || now - since > idleMs;
    });
    await Promise.all(idle.map((q) => fetch(`${base}/api/queues/${vhost}/${encodeURIComponent(q.name)}`, { method: 'DELETE', headers, signal: AbortSignal.timeout(20_000) }).catch(() => undefined)));
  } catch {
    // no management API reachable (a minimal broker): nothing to clean
  }
}

// at the start only long-idle queues (leftovers of earlier runs) go; at the end this run's own queues, which nobody consumes any more
export const setup = () => removeIdleTestQueues(60_000);
export const teardown = () => removeIdleTestQueues(5_000);
