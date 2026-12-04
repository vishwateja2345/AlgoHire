/* The plain building blocks of the Scanning, Answer keys and Results desks: a note, a summary list, a checklist written in words, a disclosure.
   Calm on purpose: navy and grey, one thin border, no tinted boxes, no coloured stripes, no charts, no badges, no decorative icons. Red or amber appear only for a real problem or a deadline. */
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { fmtDur } from '../../../lib/format';
import { useNow, useQuery } from '../../../lib/hooks';
import { Icon } from '../../../ui/Icon';
import { PanelError, TraceLine } from '../kit';
import './calm.css';

/** A state written as a plain word. Neutral unless it is a real problem (`bad`) or needs attention before a deadline (`warn`). No outline, no icon. */
export function Tag({ tone, children, title }: { tone?: 'warn' | 'bad'; children: ReactNode; title?: string }) {
  return (
    <span className={`cm-tag ${tone ?? ''}`} title={title}>
      {children}
    </span>
  );
}

export type Phase = 'running' | 'done' | 'failed';

/** A long job followed until it settles: what it is called, a state word, how long it has taken, and what it says now. It never shows an identifier. */
export function Tracker<T>({
  title,
  fetcher,
  deps,
  phase,
  body,
  pollMs = 1500,
  startedAt,
  onSettled,
  onDismiss,
  stateWord,
}: {
  title: ReactNode;
  fetcher: (signal: AbortSignal) => Promise<T>;
  /** what makes this a different job (re-fetch from scratch when it changes) */
  deps: readonly unknown[];
  phase: (d: T) => Phase;
  body: (d: T | undefined, phase: Phase) => ReactNode;
  pollMs?: number;
  startedAt?: number;
  onSettled?: (d: T) => void;
  onDismiss?: () => void;
  stateWord?: (d: T | undefined, phase: Phase) => string;
}) {
  const q = useQuery<T>(fetcher, deps, { pollMs: (d) => (d && phase(d) !== 'running' ? null : pollMs) });
  const ph: Phase = q.data !== undefined ? phase(q.data) : 'running';
  const settled = ph !== 'running';
  const t0 = useRef(startedAt ?? Date.now());
  const now = useNow(settled ? 60_000 : 1000);
  const fired = useRef(false);
  useEffect(() => {
    if (q.data !== undefined && settled && !fired.current) {
      fired.current = true;
      onSettled?.(q.data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data, settled]);
  const word = stateWord?.(q.data, ph) ?? (ph === 'running' ? 'Running' : ph === 'done' ? 'Finished' : 'Failed');
  return (
    <section className="cm-track" aria-label={typeof title === 'string' ? title : 'Progress'}>
      <header>
        <Tag tone={ph === 'failed' ? 'bad' : undefined}>{word}</Tag>
        <b>{title}</b>
        <span className="grow" />
        {!settled ? <span className="muted small">running for {fmtDur(Math.max(0, now - t0.current) / 1000)}</span> : null}
        {onDismiss && settled ? (
          <button type="button" className="linkbtn small" onClick={onDismiss}>
            Dismiss
          </button>
        ) : null}
      </header>
      <div className="cm-track-body" role="status" aria-live="polite">
        {q.data === undefined && q.error ? <PanelError error={q.error} onRetry={() => void q.reload()} title="We could not read the progress" /> : body(q.data, ph)}
        {q.data !== undefined && q.error ? <p className="muted small">Reconnecting; showing the last state we read.</p> : null}
      </div>
    </section>
  );
}

/** One sentence of explanation or a rule the desk works by. A `title` makes it a short statement with detail under it. A warning or an error gets a small sign; nothing else is decorated. */
export function Note({ children, tone, title }: { children?: ReactNode; tone?: 'warn' | 'bad'; title?: ReactNode }) {
  return (
    <div className={`cm-note ${tone ?? ''}`} role={tone === 'bad' ? 'alert' : undefined}>
      {tone ? <Icon name={tone === 'bad' ? 'alert-circle' : 'alert'} size={16} /> : null}
      <span>
        {title ? <b className="cm-note-t">{title}</b> : null}
        {children}
      </span>
    </div>
  );
}

/** The same call as the shared Alert (tone, title, children), drawn as a calm note: a thin border, no coloured stripe, no tinted fill, no icon. Amber and red only for `warn` and `bad`. */
export function Callout({ tone, title, children }: { tone?: 'info' | 'ok' | 'warn' | 'bad'; title?: ReactNode; children?: ReactNode; className?: string; role?: string }) {
  return (
    <Note tone={tone === 'warn' || tone === 'bad' ? tone : undefined} title={title}>
      {children}
    </Note>
  );
}

/** What an action answered, as a calm note: a short statement, the detail under it, the trace reference when something failed, and a dismiss link. */
export function Outcome({ tone, title, children, traceId, onClose }: { tone?: 'ok' | 'warn' | 'bad' | 'info'; title: ReactNode; children?: ReactNode; traceId?: string | null; onClose?: () => void }) {
  return (
    <div role="status">
      <Note tone={tone === 'warn' || tone === 'bad' ? tone : undefined} title={title}>
        {children}
        <TraceLine traceId={traceId} />
        {onClose ? (
          <span className="cm-dismiss">
            <button type="button" className="linkbtn small" onClick={onClose}>
              Dismiss
            </button>
          </span>
        ) : null}
      </Note>
    </div>
  );
}

export interface SummaryItem {
  key?: string;
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
}
/** Figures as a plain list: label on the left, the number on the right, a hairline between. Never tiles. */
export function Summary({ items, label }: { items: SummaryItem[]; label: string }) {
  return (
    <dl className="cm-sum" aria-label={label}>
      {items.map((it, i) => (
        <div key={it.key ?? i}>
          <dt>{it.label}</dt>
          <dd>
            {it.value}
            {it.hint ? <small>{it.hint}</small> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface GateItem {
  key: string;
  ok: boolean | null;
  title: ReactNode;
  evidence?: ReactNode;
  action?: ReactNode;
}
/** A checklist in words: "Passed" or "Blocked" (never a coloured mark), what was checked, the exact evidence, and what to do. */
export function GateList({ items, label }: { items: GateItem[]; label: string }) {
  return (
    <ol className="cm-gate" aria-label={label}>
      {items.map((it) => (
        <li key={it.key} className={it.ok === null ? 'na' : it.ok ? 'ok' : 'bad'} id={`gate-${it.key}`}>
          <span className="cm-state">{it.ok === null ? 'Not checked' : it.ok ? 'Passed' : 'Blocked'}</span>
          <div className="cm-gate-body">
            <div className="cm-gate-title">{it.title}</div>
            {it.evidence ? <div className="cm-gate-ev">{it.evidence}</div> : null}
          </div>
          {it.action ? <div className="cm-gate-act">{it.action}</div> : null}
        </li>
      ))}
    </ol>
  );
}

/** Secondary detail behind a plain disclosure, closed until asked for. */
export function More({ summary, children, open }: { summary: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details className="cm-more" open={open}>
      <summary>{summary}</summary>
      <div className="cm-more-in">{children}</div>
    </details>
  );
}

/** A short heading inside a panel (one idea per section). */
export function H({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h4 className="cm-h" id={id}>
      {children}
    </h4>
  );
}
