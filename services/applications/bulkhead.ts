export class BulkheadFullError extends Error {
  constructor() {
    super('bulkhead queue is full');
    this.name = 'BulkheadFullError';
  }
}

/**
 * Bounded concurrency with load shedding, used where a request holds a database connection while it waits for a slow
 * dependency (a photo upload writes to the object store inside its transaction). If the object store hangs, at most
 * `limit` connections are tied up - the rest of the service keeps its share of the pool - and requests beyond
 * `limit + maxQueue` are refused at once instead of piling up behind the hung ones.
 * A slot is handed straight to the next waiter, so the active count never drifts.
 */
export class Bulkhead {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly limit: number,
    private readonly maxQueue: number,
  ) {}

  stats(): { active: number; queued: number } {
    return { active: this.active, queued: this.waiters.length };
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiters.length >= this.maxQueue) throw new BulkheadFullError();
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}
