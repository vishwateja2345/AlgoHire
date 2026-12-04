import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../ui/Icon';
import { SealedCover } from '../../ui/graphics';
import { fmtWhen, revisionTitle } from './model';
import type { ResultDoc } from './model';
import './reveal.css';

interface RevealProps {
  doc: ResultDoc;
  /** how the record was reached: by date of birth (public lookup) or by the signed-in session */
  via: 'dob' | 'session';
  /** the cover has opened: the scorecard may mount underneath while this overlay fades out */
  onReveal: () => void;
  /** the overlay is gone */
  onDone: () => void;
}

const STEP_MS = 300;
const FIRST_STEP_MS = 350;
const COVER_MS = 1950;

/**
 * The opening sequence, ~3.5 s: four steps that state what the response actually contained, the sealed cover opening, then a crossfade
 * into the scorecard. A full-screen dialog with a visible Skip (also Escape). The page behind it is inert while it is up.
 */
export function Reveal({ doc, via, onReveal, onDone }: RevealProps) {
  const [done, setDone] = useState(0);
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const timers = useRef<number[]>([]);
  const finished = useRef(false);
  const skipRef = useRef<HTMLButtonElement>(null);
  const cb = useRef({ onReveal, onDone });
  cb.current = { onReveal, onDone };

  const steps: Array<{ key: string; title: string; detail?: string }> = [
    { key: 'record', title: 'Record found', detail: `Roll number ${doc.rollNo}` },
    via === 'dob' ? { key: 'id', title: 'Date of birth matched', detail: 'Checked against the Board’s record' } : { key: 'id', title: 'Signed in as you', detail: 'No date of birth is needed' },
    { key: 'rev', title: `Result revision ${doc.revision} found`, detail: `${revisionTitle(doc.revision, doc.kind)}, published ${fmtWhen(doc.publishedAt)}` },
    { key: 'marks', title: `Marked against answer key version ${doc.keyVersion}`, detail: `Normalisation version ${doc.specVersion}, shift ${doc.marks.shift}` },
  ];

  const finish = useCallback((fast: boolean) => {
    if (finished.current) return;
    finished.current = true;
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
    cb.current.onReveal();
    setOpen(true);
    setLeaving(true);
    timers.current.push(window.setTimeout(() => cb.current.onDone(), fast ? 200 : 480));
  }, []);

  useEffect(() => {
    const at = (ms: number, f: () => void) => timers.current.push(window.setTimeout(f, ms));
    for (let i = 0; i < 4; i++) at(FIRST_STEP_MS + i * STEP_MS, () => setDone(i + 1));
    const cover = FIRST_STEP_MS + 4 * STEP_MS + 150;
    at(cover, () => setOpen(true));
    at(cover + COVER_MS, () => finish(false));
    return () => timers.current.forEach((t) => window.clearTimeout(t));
  }, [finish]);

  useEffect(() => {
    const root = document.getElementById('root');
    const before = document.activeElement as HTMLElement | null;
    root?.setAttribute('inert', '');
    const html = document.documentElement;
    const overflow = html.style.overflow;
    html.style.overflow = 'hidden';
    skipRef.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish(true);
      // the only control is Skip: keep focus on it
      if (e.key === 'Tab') {
        e.preventDefault();
        skipRef.current?.focus();
      }
    };
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('keydown', key);
      root?.removeAttribute('inert');
      html.style.overflow = overflow;
      before?.focus?.({ preventScroll: true });
    };
  }, [finish]);

  const spoken = done === 0 ? 'Opening your record.' : `${steps[done - 1]!.title}. ${steps[done - 1]!.detail ?? ''}`;

  return createPortal(
    <div className="reveal" data-leaving={leaving ? 'true' : 'false'} role="dialog" aria-modal="true" aria-label="Opening your result">
      <button ref={skipRef} type="button" className="reveal-skip" onClick={() => finish(true)}>
        Skip <Icon name="arrow-right" size={16} />
      </button>
      <div className="reveal-in">
        <div className="reveal-head">
          <h2>Opening your record</h2>
          <p className="mono">{doc.rollNo}</p>
        </div>
        <div className="reveal-cover">
          <SealedCover state={open ? 'open' : 'sealed'} caption="Sealed" headline="RESULT" />
        </div>
        <ol className="reveal-steps" aria-hidden="true">
          {steps.map((s, i) => (
            <li key={s.key} data-s={i < done ? 'done' : i === done ? 'doing' : 'todo'}>
              <span className="mark">{i < done ? <Icon name="check" size={13} stroke={3} /> : i === done ? <span className="rv-spin" /> : null}</span>
              <span className="txt">
                <b>{s.title}</b>
                {i < done && s.detail ? <small>{s.detail}</small> : null}
              </span>
            </li>
          ))}
        </ol>
        <p className="sr-only" role="status" aria-live="polite">
          {spoken}
        </p>
      </div>
    </div>,
    document.body,
  );
}
