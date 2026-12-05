import { hitWindow } from '@ph/kernel';
import { LocalWindow, RedisGuard, hitWindowOnce } from './cache';

export interface RateConfig {
  /** every public request of one client address counts, per minute */
  ipPerMin: number;
  /** exam-day check-in: requests of one signed-in desk per minute (a desk scans a card every second or two at most) */
  checkinPerMin: number;
  /** wrong identity proofs (unknown roll or wrong DOB) tolerated per roll number within `failWindowSec` */
  failLimit: number;
  failWindowSec: number;
}

// Per-IP is only a coarse flood guard (offices and mobile carriers share addresses); brute-forcing a date of birth is stopped by the
// per-roll failure lock below, which does not depend on how many addresses an attacker has.
export const DEFAULT_RATES: RateConfig = { ipPerMin: 6000, checkinPerMin: 600, failLimit: 10, failWindowSec: 300 };

/**
 * Edge protection for the public lookups.
 *  - per IP: all requests, fixed window (hitWindow, shared by all replicas through Redis);
 *  - per roll number: only FAILED identity proofs count. Brute-forcing a date of birth needs failures, so that is what is
 *    limited, and a legitimate candidate refreshing the page (correct DOB) is never throttled. Once a roll number is over its
 *    limit it is refused BEFORE the DOB is even evaluated, so a lucky guess cannot slip through; each replica learns about the lock
 *    at its next failure for that roll, so across N replicas at most limit + N guesses are evaluated per window.
 * Redis down: the same counters run in-process (per replica), degraded but never off.
 */
export class RateLimiter {
  private locks = new Map<string, number>();
  private local = new LocalWindow();

  constructor(
    private readonly guard: RedisGuard,
    private readonly cfg: RateConfig = DEFAULT_RATES,
  ) {}

  async allowIp(ip: string): Promise<boolean> {
    const key = `lk:ip:${ip}`;
    const n = (await this.guard.run((r) => hitWindowOnce(r, key, 60))) ?? this.local.hit(key, 60);
    return n <= this.cfg.ipPerMin;
  }

  /** The check-in desk of one signed-in account: counted per account, not per address (a gate may share one connection between desks). */
  async allowCheckin(principal: string): Promise<boolean> {
    const key = `lk:checkin:${principal}`;
    const n = (await this.guard.run((r) => hitWindowOnce(r, key, 60))) ?? this.local.hit(key, 60);
    return n <= this.cfg.checkinPerMin;
  }

  isLocked(examId: string, rollNo: string, now = Date.now()): boolean {
    const key = `${examId}:${rollNo}`;
    const until = this.locks.get(key);
    if (until === undefined) return false;
    if (until <= now) {
      this.locks.delete(key);
      return false;
    }
    return true;
  }

  async recordFailure(examId: string, rollNo: string, now = Date.now()): Promise<void> {
    const key = `${examId}:${rollNo}`;
    const n = (await this.guard.run((r) => hitWindow(r, `lk:fail:${key}`, this.cfg.failWindowSec))) ?? this.local.hit(`lk:fail:${key}`, this.cfg.failWindowSec);
    if (n >= this.cfg.failLimit) {
      if (this.locks.size > 100_000) this.locks.clear();
      this.locks.set(key, now + this.cfg.failWindowSec * 1000);
    }
  }
}
