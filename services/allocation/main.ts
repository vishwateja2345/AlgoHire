import { SERVICE_PORTS } from '@ph/contracts';
import { runService, startLoop } from '@ph/kernel';
import { consumers } from './handlers';
import { routes } from './routes';
import { sweepStuckRuns } from './sweeper';

/**
 * allocation: who sits where (centres, per-shift slots, seat numbers).
 *
 *   api process     HTTP (routes.ts) + input events exam.created / application.completed / application.withdrawn (handlers.ts, ingest.ts)
 *   worker process  jobs.allocation.run: FULL / TOPUP / CANCEL_MOVE (exec.ts -> ops.ts); ROLE=all does both
 *
 * Invariants live in the database (drizzle/0001_invariants.sql + schema.ts CHECKs/uniques), not in the code above:
 *   - slots.assigned <= capacity, counters kept by triggers on `assignments`  -> no centre/shift ever over capacity, under any concurrency
 *   - PRIMARY KEY (exam, candidate) and UNIQUE (exam, centre, shift, seat_no) -> one seat per candidate, no seat twice
 *   - a ground-floor need cannot be stored with an upstairs seat; withdrawn applicants cannot hold seats; versions only go up
 *   - a cancelled centre has capacity 0 forever and cannot be cancelled while it still seats someone
 * Every operation is ONE transaction under an advisory lock per exam (lockExam), writes its events through the outbox in
 * that same transaction, and is idempotent by run state, so SIGKILL at any moment plus redelivery converge on the same result.
 * The pure algorithm is libs/domain/src/allocation.ts (deterministic: same input digest => same output digest).
 * The stuck-run sweeper only re-queues jobs that were lost (e.g. dead-lettered), never while an operation is executing.
 */
void runService({
  name: 'allocation',
  port: SERVICE_PORTS.allocation,
  routes,
  consumers,
  start: (ctx) => {
    startLoop(ctx, 'stuck-runs', 30_000, async () => void (await sweepStuckRuns(ctx)), { exclusive: true });
  },
});
