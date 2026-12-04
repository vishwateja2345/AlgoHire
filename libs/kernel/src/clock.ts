import type { Redis } from './redis';

/**
 * Time is an input, not an ambient fact. Business logic asks the clock (never Date.now()), and the
 * clock can be told a different time *per exam* so the publication minute, retry horizons and
 * deadlines are testable without waiting - and one exam's time travel never disturbs another's.
 */
export interface Clock {
  nowMs(examId?: string): number;
  now(examId?: string): Date;
  iso(examId?: string): string;
}

abstract class BaseClock implements Clock {
  abstract nowMs(examId?: string): number;
  now(examId?: string): Date {
    return new Date(this.nowMs(examId));
  }
  iso(examId?: string): string {
    return this.now(examId).toISOString();
  }
}

export class SystemClock extends BaseClock {
  nowMs(): number {
    return Date.now();
  }
}

export class FakeClock extends BaseClock {
  private offsets = new Map<string, number>();
  constructor(private base = Date.parse('2026-12-05T04:30:00Z')) {
    super();
  }
  nowMs(examId?: string): number {
    return this.base + (examId ? (this.offsets.get(examId) ?? 0) : 0);
  }
  set(ms: number): void {
    this.base = ms;
  }
  advance(ms: number, examId?: string): void {
    if (examId) this.offsets.set(examId, (this.offsets.get(examId) ?? 0) + ms);
    else this.base += ms;
  }
}

const HASH = 'ph:clock';
const CHANNEL = 'ph:clock:changed';

/** Clock whose per-exam offsets live in Redis; every process polls (and is pushed) the offsets. */
export class RedisClock extends BaseClock {
  private offsets = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private sub?: Redis;

  constructor(
    private readonly redis: Redis,
    private readonly pollMs = 250,
  ) {
    super();
  }

  async start(): Promise<void> {
    await this.refresh().catch(() => undefined);
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), this.pollMs);
    this.timer.unref();
    try {
      this.sub = this.redis.duplicate();
      await this.sub.subscribe(CHANNEL);
      this.sub.on('message', () => void this.refresh().catch(() => undefined));
      this.sub.on('error', () => undefined);
    } catch {
      /* polling is the safety net */
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.sub?.disconnect();
  }

  async refresh(): Promise<void> {
    const h = await this.redis.hgetall(HASH);
    const next = new Map<string, number>();
    for (const [k, v] of Object.entries(h)) next.set(k, Number(v));
    this.offsets = next;
  }

  nowMs(examId?: string): number {
    return Date.now() + (examId ? (this.offsets.get(examId) ?? 0) : 0);
  }
}

export interface ClockOp {
  /** jump the exam clock to an absolute instant */
  setTo?: string;
  /** move the exam clock forward (or back) */
  advanceMs?: number;
  /** go back to real time */
  reset?: boolean;
}

export async function setExamClock(redis: Redis, examId: string, op: ClockOp): Promise<{ examId: string; offsetMs: number; now: string }> {
  let offset = Number((await redis.hget(HASH, examId)) ?? 0);
  if (op.reset) offset = 0;
  if (op.setTo) offset = Date.parse(op.setTo) - Date.now();
  if (op.advanceMs) offset += op.advanceMs;
  if (offset === 0) await redis.hdel(HASH, examId);
  else await redis.hset(HASH, examId, String(offset));
  await redis.publish(CHANNEL, examId);
  return { examId, offsetMs: offset, now: new Date(Date.now() + offset).toISOString() };
}

export async function getExamClock(redis: Redis, examId: string): Promise<{ examId: string; offsetMs: number; now: string }> {
  const offset = Number((await redis.hget(HASH, examId)) ?? 0);
  return { examId, offsetMs: offset, now: new Date(Date.now() + offset).toISOString() };
}
