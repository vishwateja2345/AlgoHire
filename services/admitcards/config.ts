import type { Clock, Logger, Pool } from '@ph/kernel';
import { env, envBool, envInt } from '@ph/kernel';

/** `photos` is owned by applications (key = PhotoRef.key inside it); `cards` is ours. Overridable for sandboxes. */
export const BUCKETS = { cards: env('CARDS_BUCKET', 'cards'), photos: env('PHOTOS_BUCKET', 'photos') } as const;

/** The three object-store operations this service needs (the kernel's ObjectStore satisfies it; tests use an in-memory one). */
export interface BlobStore {
  put(bucket: string, key: string, data: Buffer, contentType?: string): Promise<void>;
  get(bucket: string, key: string): Promise<Buffer>;
  exists(bucket: string, key: string): Promise<boolean>;
}

export interface Tuning {
  /** cards per render job (a "chunk") */
  chunkSize: number;
  /** candidates planned per planner transaction */
  planBatch: number;
  /** a planner message works this long, then hands over to a continuation message (keeps broker messages short-lived) */
  planBudgetMs: number;
  /** PDFs rendered concurrently inside one chunk */
  renderConcurrency: number;
  /** render failures of one card before it is parked as permanently failed (needs an operator) */
  maxFails: number;
  /**
   * ...and only once the card has been failing for at least this long: an object-store outage of a few minutes must not turn
   * thousands of healthy cards into "permanently failed" ones. (Undecodable photos are permanent at once.)
   */
  parkAfterMs: number;
  /** a QUEUED card younger than this is never swept: its job is probably still on its way */
  sweepAgeMs: number;
  /** a card attempted within this window is being worked on: do not pile on */
  attemptRecentMs: number;
  /** a QUEUED card this many ordinals behind the run's frontier has lost its job */
  frontierSlack: number;
  /** safety net independent of queue heuristics: anything still QUEUED after this long is re-enqueued */
  orphanAfterMs: number;
  /** most chunks the sweeper re-enqueues per iteration */
  sweepMaxChunks: number;
  /** a planner silent for this long is resumed by the sweeper */
  planStallMs: number;
  /** minimum spacing of cards.run_progress per run */
  progressEveryMs: number;
  /** compare the photo bytes with the sha256 announced by applications (only when it looks like a real sha256) */
  verifyPhotoSha: boolean;
  /**
   * whole-exam statements (a planner transaction, the invariants' stale-card scan) are cancelled after this long: a pathological
   * plan must fail the message, never wedge the consumer. A batch normally takes well under a second; 9 lakh cards' scan seconds.
   */
  heavyStatementMs: number;
  /** plan jobs a worker handles at once: planners of different exams must not queue behind each other (one run is guarded by its cursor) */
  planPrefetch: number;
}

export function loadTuning(): Tuning {
  return {
    chunkSize: envInt('CARDS_CHUNK_SIZE', 100),
    planBatch: envInt('CARDS_PLAN_BATCH', 1000),
    planBudgetMs: envInt('CARDS_PLAN_BUDGET_MS', 45_000),
    renderConcurrency: envInt('CARDS_RENDER_CONCURRENCY', 8),
    maxFails: envInt('CARDS_MAX_FAILS', 5),
    parkAfterMs: envInt('CARDS_PARK_AFTER_MS', 600_000),
    sweepAgeMs: envInt('CARDS_SWEEP_AGE_MS', 30_000),
    attemptRecentMs: envInt('CARDS_ATTEMPT_RECENT_MS', 60_000),
    frontierSlack: envInt('CARDS_FRONTIER_SLACK', 2_000),
    orphanAfterMs: envInt('CARDS_ORPHAN_AFTER_MS', 2 * 3_600_000),
    sweepMaxChunks: envInt('CARDS_SWEEP_MAX_CHUNKS', 50),
    planStallMs: envInt('CARDS_PLAN_STALL_MS', 60_000),
    progressEveryMs: envInt('CARDS_PROGRESS_MS', 2_000),
    verifyPhotoSha: envBool('CARDS_VERIFY_PHOTO_SHA', true),
    heavyStatementMs: envInt('CARDS_HEAVY_STATEMENT_MS', 120_000),
    planPrefetch: envInt('CARDS_PLAN_PREFETCH', 4),
  };
}

export interface BrokerSignals {
  /** ready messages and consumers of the render queue; null when unknown (broker unreachable) */
  renderQueue?: () => Promise<{ messages: number; consumers: number } | null>;
}

/** Everything the business functions need, injected so tests can use a fake clock, a fake store and a throw-away database. */
export interface Deps {
  pool: Pool;
  store: BlobStore;
  clock: Clock;
  log: Logger;
  qrSecret: string;
  publicBaseUrl: string;
  buckets: { cards: string; photos: string };
  tuning: Tuning;
  signals?: BrokerSignals;
}

export const objectKeyOf = (examId: string, candidateId: string, version: number): string => `cards/${examId}/${candidateId}/v${version}.pdf`;
