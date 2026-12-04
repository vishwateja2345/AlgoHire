import { randomUUID } from 'node:crypto';
import { JOBS_EXCHANGE } from '@ph/contracts';
import type { QueueDef } from '@ph/contracts';
import { getContext, newTraceId, runtime } from '@ph/kernel';
import type { Queryable } from '@ph/kernel';

export interface BulkJob {
  /** deterministic ids make "enqueue the same logical job twice" a no-op while the outbox row exists */
  id?: string;
  payload: unknown;
  priority?: number;
  key?: string;
}

/**
 * Set-based version of the kernel's enqueue(): ONE statement for thousands of jobs (a 9-lakh campaign is ~450 chunks of
 * 2,000, not 18 lakh round trips). Same outbox table, same envelope shape, same relay: the rows commit with the caller's
 * transaction, so "state changed" and "job exists" can never disagree.
 */
export async function enqueueMany(db: Queryable, queue: QueueDef, examId: string, jobs: BulkJob[], defaultPriority = 0): Promise<number> {
  if (jobs.length === 0) return 0;
  const rt = runtime();
  const ctx = getContext();
  const occurredAt = rt.clock.iso(examId);
  const traceId = ctx?.traceId ?? newTraceId();
  const ids: string[] = [];
  const priorities: number[] = [];
  const bodies: string[] = [];
  for (const j of jobs) {
    const id = j.id ?? randomUUID();
    ids.push(id);
    priorities.push(j.priority ?? defaultPriority);
    bodies.push(
      JSON.stringify({ id, type: queue.name, version: 1, examId, occurredAt, producer: rt.service, traceId, causationId: ctx?.causationId ?? null, key: j.key ?? null, payload: j.payload }),
    );
  }
  const r = await db.query(
    `insert into outbox (id, exchange, routing_key, priority, body)
     select u.id, $1, $2, u.priority, u.body::jsonb from unnest($3::uuid[], $4::smallint[], $5::text[]) as u(id, priority, body)
     on conflict (id) do nothing`,
    [JOBS_EXCHANGE, queue.name, ids, priorities, bodies],
  );
  await db.query(`select pg_notify('ph_outbox', '')`);
  return r.rowCount ?? 0;
}
