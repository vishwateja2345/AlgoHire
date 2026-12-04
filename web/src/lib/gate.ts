import { useMemo } from 'react';
import { serverNow } from './api';
import { useExamPath } from './exam';
import { useApi, useNow } from './hooks';
import type { Query } from './hooks';

export interface Gate {
  state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE';
  publishAt?: string;
  revision?: number;
  publishedAt?: string;
}

/**
 * The public results gate, polled gently. Close to the announced minute (or once our countdown has run out
 * but the server has not flipped yet) it polls every second, so the page turns over within a second of the real thing.
 */
export function useResultsGate(): { gate: Gate | undefined; q: Query<Gate>; now: number; publishMs: number | null } {
  const ex = useExamPath();
  const now = useNow(1000);
  const path = ex('/results/status');
  const q = useApi<Gate>(path, {
    pollMs: (d) => {
      if (d?.state === 'LIVE') return 30_000;
      if (d?.state === 'ANNOUNCED' && d.publishAt) {
        const left = Date.parse(d.publishAt) - serverNow();
        if (left < 90_000) return 1000;
        return 5000;
      }
      return 8000;
    },
  });
  const publishMs = useMemo(() => (q.data?.publishAt ? Date.parse(q.data.publishAt) : null), [q.data?.publishAt]);
  return { gate: q.data, q, now, publishMs };
}
