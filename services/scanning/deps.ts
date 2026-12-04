import type { Readable } from 'node:stream';
import type { Clock, Logger, Pool, Redis } from '@ph/kernel';

/** The slice of the object store this service uses (tests substitute an in-memory one). */
export interface BlobStore {
  put(bucket: string, key: string, data: Buffer, contentType?: string): Promise<void>;
  get(bucket: string, key: string): Promise<Buffer>;
  exists(bucket: string, key: string): Promise<boolean>;
  size(bucket: string, key: string): Promise<number | null>;
  remove(bucket: string, key: string): Promise<void>;
  stream(bucket: string, key: string): Promise<Readable>;
}

/** Everything the scanning logic needs from the process: no broker, so it runs identically in tests. */
export interface ScanDeps {
  pool: Pool;
  redis: Redis;
  store: BlobStore;
  clock: Clock;
  log: Logger;
}

/** Rejects (so the caller's transaction rolls back) instead of hanging a connection and a lock on a stuck backend. */
export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Bounds how many of something run at once in this process (FIFO). */
export class Semaphore {
  private readonly waiters: Array<() => void> = [];
  constructor(private permits: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.permits > 0) this.permits--;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.permits++;
    }
  }
}
