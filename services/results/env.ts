import { serviceCall } from '@ph/kernel';
import type { Clock, Logger, Pool } from '@ph/kernel';

export interface LedgerEvent {
  seq: number;
  id: string;
  type: string;
  examId: string;
  occurredAt: string;
  payload: any;
}

/**
 * Everything the results service asks of other services, behind one interface so tests can inject fakes and so a
 * failure of any of them is a visible, typed thing (the preflight fails CLOSED on every one of them).
 */
export interface Remotes {
  scoringCoverage(examId: string): Promise<unknown>;
  scanningCoverage(examId: string): Promise<unknown>;
  /** the ledger's replay API (history of every event, upcast to the current shape) */
  ledgerEvents(examId: string, types: string[], afterSeq: number, limit: number): Promise<{ events: LedgerEvent[]; nextAfterSeq: number }>;
}

export interface ResultsEnv {
  pool: Pool;
  clock: Clock;
  log: Logger;
  remotes: Remotes;
}

export function httpRemotes(serviceToken: string): Remotes {
  const exam = (id: string) => encodeURIComponent(id);
  return {
    scoringCoverage: async (examId) => (await serviceCall('scoring', `/internal/exams/${exam(examId)}/coverage`, serviceToken, { timeoutMs: 8_000 })).body,
    scanningCoverage: async (examId) => (await serviceCall('scanning', `/internal/exams/${exam(examId)}/coverage`, serviceToken, { timeoutMs: 8_000 })).body,
    ledgerEvents: async (examId, types, afterSeq, limit) => {
      const qs = `examId=${exam(examId)}&types=${types.join(',')}&afterSeq=${afterSeq}&limit=${limit}`;
      const body = (await serviceCall('ledger', `/api/v1/history/events?${qs}`, serviceToken, { timeoutMs: 60_000, retries: 2 })).body as {
        events: LedgerEvent[];
        nextAfterSeq: number;
      };
      return body;
    },
  };
}

/** Tunables (env), with the values used in production-like runs. */
export const TUNING = {
  /** rows per result.rows event (contract: <= 500) */
  pageRows: Math.min(500, Number(process.env.RESULTS_PAGE_ROWS ?? 500)),
  /** pages emitted per transaction while announcing a staged revision */
  pagesPerTx: Number(process.env.RESULTS_PAGES_PER_TX ?? 10),
  /** rows per INSERT ... unnest statement */
  insertChunk: Number(process.env.RESULTS_INSERT_CHUNK ?? 5_000),
  /** rows per keyset page when loading inputs */
  loadChunk: Number(process.env.RESULTS_LOAD_CHUNK ?? 50_000),
  /** ledger events per replay page during a rebuild (events can carry 500 marks each, so keep pages modest) */
  ledgerPageEvents: Number(process.env.RESULTS_LEDGER_PAGE ?? 200),
  /** wall-clock seconds without progress before a stuck staging job is re-enqueued */
  watchdogStallSec: Number(process.env.RESULTS_WATCHDOG_SEC ?? 60),
};

export const REASON_INITIAL = 'Initial publication';
