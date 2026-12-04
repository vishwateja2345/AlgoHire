/* Small helpers shared by the Scanning, Answer keys and Results desks. The heavy lifting (tables, KPI rows, panels,
   confirmations, operation trackers) lives in ../kit.tsx; this file adds what those desks need on top:
   an exam-clock-aware "now", relative+absolute stamps against it, a tab that lives in the URL, a render-error boundary
   per panel and a pass/fail row. */
import { Component, useCallback, useEffect } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, serverNow } from '../../../lib/api';
import { fmtStamp } from '../../../lib/format';
import { useNow } from '../../../lib/hooks';
import { Alert } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import type { IconName } from '../../../ui/Icon';
import { relTime } from '../kit';
import './deskkit.css';

/* ------------------------------------------------------------------ the exam clock
   Every timestamp the services send is on the exam clock (which the control room can move). Ages and countdowns have to be
   measured against that clock, not the browser's, so pages feed in whatever authoritative "now" they receive. */
let skewMs = 0;

/** The exam clock as of this instant (ms). */
export const examNowMs = (): number => serverNow() + skewMs;

/** Remember an authoritative exam-clock instant (an `asOf`/`now` field, an ops-clock answer). */
export function noteExamNow(at: string | number | null | undefined): void {
  const t = typeof at === 'number' ? at : at ? Date.parse(at) : NaN;
  if (Number.isFinite(t)) skewMs = t - serverNow();
}

/** Exam-clock "now" that re-renders every `ms`. */
export function useExamNow(ms = 1000): number {
  return useNow(ms) + skewMs;
}

/** Ask the ops API for the exam clock once and then every 30 s. Roles without access (reviewer) and mock mode without it just stay on the browser clock. */
export function useExamClockSync(examId: string | null): void {
  useEffect(() => {
    if (!examId) return;
    let dead = false;
    const read = () =>
      api<{ now?: string }>(`/api/v1/ops/clock?examId=${encodeURIComponent(examId)}`)
        .then((r) => {
          if (!dead) noteExamNow(r?.now);
        })
        .catch(() => undefined);
    void read();
    const id = window.setInterval(() => {
      if (!document.hidden) void read();
    }, 30_000);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [examId]);
}

/** "4 min ago" over "4 Dec 2026, 21:20 IST", both measured on the exam clock. */
export function Stamp({ at, seconds, inline, empty = '—' }: { at: string | number | Date | null | undefined; seconds?: boolean; inline?: boolean; empty?: string }) {
  useExamNow(15_000);
  const now = examNowMs();
  const ms = at === null || at === undefined || at === '' ? NaN : new Date(at).getTime();
  if (Number.isNaN(ms)) return <span className="muted">{empty}</span>;
  return (
    <span className={`kit-when ${inline ? 'inline' : ''}`}>
      <span className="rel">{relTime(ms, now)}</span>
      <time className="abs" dateTime={new Date(ms).toISOString()}>
        {fmtStamp(ms, seconds)}
      </time>
    </span>
  );
}

/* ------------------------------------------------------------------ small hooks */

/** The active tab is kept in `?tab=` so a desk can be linked to, reloaded and screenshotted in a given state. */
export function useTabParam<T extends string>(ids: readonly T[], fallback: T): [T, (t: T) => void] {
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('tab');
  const tab = (ids as readonly string[]).includes(raw ?? '') ? (raw as T) : fallback;
  const set = useCallback(
    (t: T) =>
      setSp(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('tab', t);
          return next;
        },
        { replace: true },
      ),
    [setSp],
  );
  return [tab, set];
}

/* ------------------------------------------------------------------ one panel failing to render never takes the page with it */
interface BoundaryProps {
  what: string;
  children: ReactNode;
}
export class PanelBoundary extends Component<BoundaryProps, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error(`panel "${this.props.what}" failed to render`, error, info.componentStack);
  }
  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <Alert tone="bad" title={`${this.props.what} could not be drawn`}>
        {this.state.error.message || 'Unexpected data from the service.'} The rest of the desk keeps working.{' '}
        <button type="button" className="linkbtn" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </Alert>
    );
  }
}

/* ------------------------------------------------------------------ rows and lines */

/** One line of a checklist: a pass/fail mark, what is being checked, the exact evidence, and an optional action. */
export function CheckRow({ ok, title, children, action, id }: { ok: boolean | null; title: ReactNode; children?: ReactNode; action?: ReactNode; id?: string }) {
  return (
    <li className={`dk-check ${ok === null ? 'na' : ok ? 'ok' : 'bad'}`} id={id}>
      <span className="dk-mark" aria-hidden="true">
        <Icon name={ok === null ? 'minus' : ok ? 'check' : 'x'} size={15} stroke={2.6} />
      </span>
      <div className="dk-check-body">
        <div className="dk-check-title">
          <span className="sr-only">{ok === null ? 'Not checked: ' : ok ? 'Passed: ' : 'Blocked: '}</span>
          {title}
        </div>
        {children ? <div className="dk-check-ev">{children}</div> : null}
      </div>
      {action ? <div className="dk-check-act">{action}</div> : null}
    </li>
  );
}

/** A rule the desk works by, stated plainly (the thing an official should never have to guess). */
export function RuleLine({ children, icon = 'info', tone }: { children: ReactNode; icon?: IconName; tone?: 'warn' }) {
  return (
    <p className={`dk-rule ${tone ?? ''}`}>
      <Icon name={icon} size={16} />
      <span>{children}</span>
    </p>
  );
}

/** A number in a sentence: tabular, never wraps. */
export function N({ children }: { children: ReactNode }) {
  return <b className="num nowrap">{children}</b>;
}
