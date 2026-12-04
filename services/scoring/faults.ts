/**
 * Fault-injection seams used ONLY by tests to simulate a worker dying between two steps ("kill a chunk
 * handler halfway"). Always empty in production; every seam is a no-op when unset.
 */
export const faults: {
  /** inside a chunk transaction, after the scores were written and before the chunk is marked done */
  midChunk?: () => void | Promise<void>;
  /** inside the normalisation snapshot transaction, after the first page of marks was inserted */
  midCompute?: () => void | Promise<void>;
  /** after normalisation phase 1 committed (marks stored), before the first marks.published batch */
  afterCompute?: () => void | Promise<void>;
  /** before emitting batch n (0-based) of marks.published */
  beforeBatch?: (batchNo: number) => void | Promise<void>;
} = {};
