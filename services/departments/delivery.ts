import { randomUUID } from 'node:crypto';
import { errMsg, startLoop, stableStringify } from '@ph/kernel';
import type { Clock, Logger, Pool, ServiceContext } from '@ph/kernel';
import { afterFailure } from './schedule';
import { HEADER_EVENT_ID, HEADER_SEQ, HEADER_SIGNATURE, HEADER_TIMESTAMP, signature } from './signing';

/**
 * Delivery of notifications to department webhooks.
 *
 *  - exclusive loop (every 1 s) on the EXAM clock; additionally every delivery is claimed with a wall-clock lease and a
 *    fencing token, so even if the loop lock expires mid-tick and two replicas run, a delivery is POSTed by one at a time
 *    and its outcome is recorded only by the holder of the lease;
 *  - per department strictly in seq order: delivery N+1 is not attempted while N is PENDING (DEAD does not block);
 *    a department that is down never delays another department;
 *  - at-least-once: if a worker dies after the POST succeeded but before it recorded DELIVERED, the lease expires and the
 *    notification is POSTed again with the SAME event id (receivers de-duplicate on x-ph-event-id);
 *  - failures follow schedule.ts (5 s, 30 s, 2 min, 10 min, 1 h, then 6 h ... up to 72 h, then DEAD) on the exam clock.
 */

export interface DeliveryEnv {
  pool: Pool;
  clock: Clock;
  log: Logger;
  /** per-request timeout (wall clock) */
  timeoutMs?: number;
  /** how many deliveries to claim per exam per tick */
  batch?: number;
  /** concurrent POSTs per tick */
  concurrency?: number;
  fetchImpl?: typeof fetch;
}

export interface DeliveryReport {
  attempted: number;
  delivered: number;
  failed: number;
  dead: number;
  lost: number;
}

interface Claim {
  exam_id: string;
  dept_id: string;
  seq: number;
  attempts: number;
  first_due_at: Date;
  lease_token: string;
}

const LEASE_SECONDS = 30;

export async function deliverDue(env: DeliveryEnv, only?: { examId?: string }): Promise<DeliveryReport> {
  const report: DeliveryReport = { attempted: 0, delivered: 0, failed: 0, dead: 0, lost: 0 };
  const exams = only?.examId ? [only.examId] : (await env.pool.query(`select distinct exam_id from deliveries where state = 'PENDING'`)).rows.map((r) => r.exam_id as string);
  for (const examId of exams) {
    const claims = await claimDue(env, examId);
    const limit = env.concurrency ?? 16;
    for (let i = 0; i < claims.length; i += limit) {
      const outcomes = await Promise.all(claims.slice(i, i + limit).map((c) => attempt(env, c)));
      for (const o of outcomes) {
        report.attempted++;
        report[o === 'delivered' ? 'delivered' : o === 'dead' ? 'dead' : o === 'lost' ? 'lost' : 'failed']++;
      }
    }
  }
  return report;
}

/** Atomically picks due deliveries (lowest pending seq per department only) and leases them to this worker. */
async function claimDue(env: DeliveryEnv, examId: string): Promise<Claim[]> {
  const now = env.clock.now(examId);
  const { rows } = await env.pool.query<Claim>(
    `with due as (
       select d.exam_id, d.dept_id, d.seq from deliveries d
        where d.exam_id = $1 and d.state = 'PENDING' and d.next_attempt_at <= $2
          and (d.lease_until is null or d.lease_until < now())
          and not exists (select 1 from deliveries p where p.exam_id = d.exam_id and p.dept_id = d.dept_id and p.seq < d.seq and p.state = 'PENDING')
        order by d.next_attempt_at, d.dept_id, d.seq
        limit $3
        for update skip locked
     )
     update deliveries x set lease_token = $4, lease_until = now() + ($5 || ' seconds')::interval
       from due where x.exam_id = due.exam_id and x.dept_id = due.dept_id and x.seq = due.seq
     returning x.exam_id, x.dept_id, x.seq, x.attempts, x.first_due_at, x.lease_token`,
    [examId, now, env.batch ?? 200, randomUUID(), String(LEASE_SECONDS)],
  );
  return rows;
}

async function attempt(env: DeliveryEnv, c: Claim): Promise<'delivered' | 'retry' | 'dead' | 'lost'> {
  const row = (
    await env.pool.query(
      `select f.body, f.event_id, d.webhook_url, d.secret
         from feed f left join departments d on d.exam_id = f.exam_id and d.dept_id = f.dept_id
        where f.exam_id = $1 and f.dept_id = $2 and f.seq = $3`,
      [c.exam_id, c.dept_id, c.seq],
    )
  ).rows[0] as { body: unknown; event_id: string; webhook_url: string | null; secret: string | null } | undefined;

  let status: number | null = null;
  let error: string | null = null;
  if (!row || !row.webhook_url || !row.secret) {
    error = 'NO_WEBHOOK_URL';
  } else {
    const rawBody = stableStringify(row.body);
    const timestamp = Math.floor(env.clock.nowMs(c.exam_id) / 1000);
    try {
      const res = await (env.fetchImpl ?? fetch)(row.webhook_url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(env.timeoutMs ?? 5_000),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'parikshahub-departments/1',
          [HEADER_EVENT_ID]: row.event_id,
          [HEADER_SEQ]: String(c.seq),
          [HEADER_TIMESTAMP]: String(timestamp),
          [HEADER_SIGNATURE]: signature(row.secret, timestamp, rawBody),
        },
        body: rawBody,
      });
      status = res.status;
      await res.body?.cancel().catch(() => undefined);
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e) {
      error = errMsg(e).slice(0, 300);
    }
  }

  const now = env.clock.now(c.exam_id);
  if (error === null) {
    const upd = await env.pool.query(
      `update deliveries set state = 'DELIVERED', attempts = attempts + 1, delivered_at = $4, last_status = $5, last_error = null, lease_token = null, lease_until = null
        where exam_id = $1 and dept_id = $2 and seq = $3 and state = 'PENDING' and lease_token = $6`,
      [c.exam_id, c.dept_id, c.seq, now, status, c.lease_token],
    );
    return upd.rowCount === 1 ? 'delivered' : 'lost';
  }
  const next = afterFailure({ failedAttempts: c.attempts + 1, firstDueMs: c.first_due_at.getTime(), nowMs: now.getTime() });
  const upd = await env.pool.query(
    `update deliveries set attempts = attempts + 1, state = $4, next_attempt_at = coalesce($5::timestamptz, next_attempt_at), last_status = $6, last_error = $7, lease_token = null, lease_until = null
      where exam_id = $1 and dept_id = $2 and seq = $3 and state = 'PENDING' and lease_token = $8`,
    [c.exam_id, c.dept_id, c.seq, next.state, next.state === 'PENDING' ? new Date(next.nextAttemptAtMs) : null, status, error, c.lease_token],
  );
  if (upd.rowCount !== 1) return 'lost';
  if (next.state === 'DEAD') env.log.warn({ examId: c.exam_id, deptId: c.dept_id, seq: c.seq, error }, 'department delivery is DEAD (feed stays pullable)');
  return next.state === 'DEAD' ? 'dead' : 'retry';
}

export function startDelivery(ctx: ServiceContext, env: DeliveryEnv): { stop: () => void } {
  return startLoop(
    ctx,
    'dept-delivery',
    1_000,
    async () => {
      try {
        await deliverDue(env);
      } catch (e) {
        ctx.log.warn({ err: errMsg(e) }, 'delivery tick failed');
      }
    },
    { exclusive: true },
  );
}
