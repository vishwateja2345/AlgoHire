import { useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { useExamPath } from '../../lib/exam';
import { useApi } from '../../lib/hooks';
import { Btn } from '../../ui/comp';
import { ResultScorecard } from './Scorecard';
import { normaliseStats } from './model';
import type { ResultDoc, ResultStats } from './model';

export interface StageProps {
  doc: ResultDoc;
  prefs?: string[];
  extraActions?: ReactNode;
  objectionOpen?: boolean;
  /** "Look up another result" (public hub only) */
  onBack?: () => void;
  /** shown above the report, e.g. "revision 2 has just been published" */
  banner?: ReactNode;
}

/** The public statistics of the revision on screen. Optional everywhere: a 404 or an outage only hides the widgets that need them. */
export function useResultStats(enabled: boolean, revision: number): ResultStats | null {
  const ex = useExamPath();
  const q = useApi<unknown>(ex('/results/stats'), { anonymous: true, enabled });
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (enabled) void q.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);
  return useMemo(() => normaliseStats(q.data), [q.data]);
}

/** A result on screen: the report itself, straight away. When a report appears its heading takes focus, so a screen reader starts at the result. */
export function ResultStage({ doc, prefs = [], extraActions, objectionOpen = false, onBack, banner }: StageProps) {
  const headingId = `sc-h-${doc.rollNo}-${doc.revision}`;
  const stats = useResultStats(true, doc.revision);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    rootRef.current?.scrollIntoView({ block: 'start' });
    document.getElementById(headingId)?.focus({ preventScroll: true });
  }, [headingId]);

  return (
    <div className="result-stage" ref={rootRef}>
      {onBack || banner ? (
        <div className="result-stage-bar no-print">
          {onBack ? (
            <Btn variant="ghost" onClick={onBack}>
              Look up another result
            </Btn>
          ) : null}
          {banner}
        </div>
      ) : null}
      <ResultScorecard key={headingId} doc={doc} stats={stats} prefs={prefs} extraActions={extraActions} objectionOpen={objectionOpen} headingId={headingId} />
    </div>
  );
}
