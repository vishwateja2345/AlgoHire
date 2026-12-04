import { serviceCall } from '@ph/kernel';

export interface ScanningCoverage {
  complete: boolean;
  reasons?: string[];
  [k: string]: unknown;
}
export interface KeysLatest {
  latestVersion: number | null;
  finalVersion: number | null;
  latestIsFinal: boolean;
}

/**
 * What a FINAL normalisation asks other services before it starts. Both calls fail CLOSED: if a peer cannot be
 * reached or answers nonsense, the caller treats it as "not complete" - we never publish on an assumption.
 */
export interface Peers {
  scanningCoverage(examId: string): Promise<ScanningCoverage>;
  keysLatest(examId: string): Promise<KeysLatest>;
}

export function httpPeers(serviceToken: string): Peers {
  return {
    scanningCoverage: async (examId) => (await serviceCall<ScanningCoverage>('scanning', `/internal/exams/${encodeURIComponent(examId)}/coverage`, serviceToken, { timeoutMs: 8_000, retries: 1 })).body,
    keysLatest: async (examId) => (await serviceCall<KeysLatest>('keys', `/internal/exams/${encodeURIComponent(examId)}/keys/latest`, serviceToken, { timeoutMs: 8_000, retries: 1 })).body,
  };
}
