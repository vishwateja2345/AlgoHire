import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useExam, useExamPath } from '../../lib/exam';
import { useApi } from '../../lib/hooks';
import { Btn } from '../../ui/comp';
import { Confetti, prefersReducedMotion } from '../../ui/graphics';
import { Reveal } from './Reveal';
import { ResultScorecard } from './Scorecard';
import type { Trace } from './Scorecard';
import { normaliseStats, playedBefore, rememberPlayed } from './model';
import type { ResultDoc, ResultStats } from './model';

export interface StageProps {
  doc: ResultDoc;
  via: 'dob' | 'session';
  authenticated?: boolean;
  trace?: Trace | null;
  prefs?: string[];
  extraActions?: ReactNode;
  objectionOpen?: boolean;
  /** "Look up another result" (public hub only) */
  onBack?: () => void;
  /** shown above the scorecard, e.g. "revision 2 has just been published" */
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

/**
 * A result on screen: the opening sequence the first time this (roll number, revision) is opened in the browser session, then the
 * scorecard; confetti only for a selection and only once per (roll number, revision) per session. "Replay" runs it all again on request.
 */
export function ResultStage({ doc, via, authenticated = false, trace = null, prefs = [], extraActions, objectionOpen = false, onBack, banner }: StageProps) {
  const { examId } = useExam();
  const exam = examId ?? '';
  const reduced = prefersReducedMotion();
  const seen = playedBefore(exam, doc.rollNo, doc.revision, 'reveal');
  const [overlay, setOverlay] = useState(!(reduced || seen));
  const [shown, setShown] = useState(reduced || seen);
  const [animate, setAnimate] = useState(false);
  const [fire, setFire] = useState(false);
  const [round, setRound] = useState(0);
  const [replays, setReplays] = useState(0);
  const replaying = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const headingId = `sc-h-${doc.rollNo}-${doc.revision}`;
  const stats = useResultStats(true, doc.revision);
  const selected = !!doc.selection;

  const onReveal = () => {
    setShown(true);
    setAnimate(true);
    setRound((r) => r + 1);
    rememberPlayed(exam, doc.rollNo, doc.revision, 'reveal');
    if (selected && (replaying.current || !playedBefore(exam, doc.rollNo, doc.revision, 'confetti'))) {
      setFire(true);
      rememberPlayed(exam, doc.rollNo, doc.revision, 'confetti');
    }
    window.requestAnimationFrame(() => rootRef.current?.scrollIntoView({ block: 'start' }));
  };
  const onDone = () => {
    setOverlay(false);
    replaying.current = false;
  };
  const replay = () => {
    replaying.current = true;
    setFire(false);
    setReplays((n) => n + 1);
    setOverlay(true);
  };

  // when the overlay is gone (and the page is no longer inert) the scorecard's heading takes focus, so a screen reader starts at the result
  const wasOverlay = useRef(overlay);
  useEffect(() => {
    if (wasOverlay.current && !overlay) document.getElementById(headingId)?.focus({ preventScroll: true });
    wasOverlay.current = overlay;
  }, [overlay, headingId]);

  // a different (roll number, revision) arrived while this stage was mounted: it earns its own opening
  const key = `${doc.rollNo}:${doc.revision}`;
  const lastKey = useRef(key);
  useEffect(() => {
    if (lastKey.current === key) return;
    lastKey.current = key;
    const again = !(reduced || playedBefore(exam, doc.rollNo, doc.revision, 'reveal'));
    setShown(!again);
    setAnimate(false);
    setFire(false);
    setOverlay(again);
  }, [key, exam, doc.rollNo, doc.revision, reduced]);

  return (
    <div className="result-stage" ref={rootRef}>
      <Confetti run={fire} />
      {onBack || banner ? (
        <div className="result-stage-bar no-print">
          {onBack ? (
            <Btn variant="ghost" icon="arrow-left" onClick={onBack}>
              Look up another result
            </Btn>
          ) : null}
          {banner}
        </div>
      ) : null}
      {overlay ? <Reveal key={`${key}:${replays}`} doc={doc} via={via} onReveal={onReveal} onDone={onDone} /> : null}
      <div className="result-stage-card" aria-hidden={overlay && !shown ? true : undefined}>
        {shown ? (
          <ResultScorecard
            key={round}
            doc={doc}
            stats={stats}
            animate={animate}
            authenticated={authenticated}
            trace={trace}
            prefs={prefs}
            extraActions={extraActions}
            objectionOpen={objectionOpen}
            headingId={headingId}
            onReplay={reduced ? undefined : replay}
          />
        ) : (
          <div className="result-stage-hold" aria-hidden="true" />
        )}
      </div>
    </div>
  );
}
