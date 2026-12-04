/**
 * Retry schedule of a department delivery. Pure; every instant is on the EXAM clock, so a runner that advances the clock
 * by 24 hours makes the next retry due at once.
 *
 *   failed attempt #1 -> retry after 5 s,  #2 -> 30 s,  #3 -> 2 min,  #4 -> 10 min,  #5 -> 1 h,  #6 and later -> every 6 h
 *   until 72 hours after the delivery first became due; the attempt scheduled for that deadline is the last one,
 *   if it fails the delivery is DEAD (the feed stays pullable, an administrator can revive it).
 */

export const RETRY_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];
export const RETRY_REPEAT_MS = 6 * 3_600_000;
export const RETRY_HORIZON_MS = 72 * 3_600_000;

/** `failedAttempts` counts the attempt that just failed (1 = the first failure). */
export const retryDelayMs = (failedAttempts: number): number => RETRY_BACKOFF_MS[failedAttempts - 1] ?? RETRY_REPEAT_MS;

export type AfterFailure = { state: 'PENDING'; nextAttemptAtMs: number } | { state: 'DEAD' };

export function afterFailure(o: { failedAttempts: number; firstDueMs: number; nowMs: number }): AfterFailure {
  const deadline = o.firstDueMs + RETRY_HORIZON_MS;
  if (o.nowMs >= deadline) return { state: 'DEAD' };
  return { state: 'PENDING', nextAttemptAtMs: Math.min(o.nowMs + retryDelayMs(o.failedAttempts), deadline) };
}
