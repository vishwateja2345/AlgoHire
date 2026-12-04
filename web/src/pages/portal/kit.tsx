/* Small pieces shared by the candidate-portal pages: status tags, server errors, the error summary, countdowns on the
   examination's own clock, shift times, and the candidate's photograph. Page-specific parts stay in the page files. */
import { useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { ApiError, fmtInr } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import type { Exam, ShiftInfo } from '../../lib/exam';
import { fmtDay, fmtHm, splitMs } from '../../lib/format';
import { useApi, useBlobUrl, useNow } from '../../lib/hooks';
import { Alert, Btn, CopyButton } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import './portal.css';

/* ------------------------------------------------------------------ the examination's clock */

/**
 * "Now" on the examination's own clock. Deadlines (application window, objection window, shift start) are judged by the
 * servers against that clock, which an operator can move in a rehearsal, so a countdown that used this device's clock
 * (or even the web server's wall clock) could disagree with what the servers will do. The exam answers with `now`;
 * we keep the difference to this device and tick locally. Falls back to the server-adjusted wall clock when an answer carries no `now`.
 */
export function useExamClock(tickMs = 1000): number {
  const ex = useExamPath();
  const q = useApi<{ now?: string }>(ex(''), { anonymous: true, pollMs: 60_000 });
  const wall = useNow(tickMs);
  const offset = q.data?.now && q.updatedAt ? Date.parse(q.data.now) - q.updatedAt : Number.NaN;
  return Number.isFinite(offset) ? Date.now() + offset : wall;
}

/** An IST wall-clock time on a date as an instant. */
export const istMs = (date: string, hm: string): number => Date.parse(`${date}T${hm || '00:00'}:00+05:30`);
export const shiftStartMs = (s: Pick<ShiftInfo, 'date' | 'startTime'>): number => istMs(s.date, s.startTime);
export const shiftEndMs = (s: Pick<ShiftInfo, 'date' | 'startTime' | 'endTime'>): number => istMs(s.date, s.endTime || s.startTime);

/** The exam-configuration shift that a card, objection or message refers to (by id, else by date and start time, else by label). */
export function resolveShift(exam: Exam | null, s?: { id?: number | string; label?: string; date?: string; startTime?: string } | null): ShiftInfo | undefined {
  if (!exam || !s) return undefined;
  const byId = s.id !== undefined ? exam.shifts.find((x) => String(x.id) === String(s.id)) : undefined;
  if (byId) return byId;
  const byTime = s.date && s.startTime ? exam.shifts.find((x) => x.date === s.date && x.startTime === s.startTime) : undefined;
  return byTime ?? (s.label ? exam.shifts.find((x) => x.label === s.label) : undefined);
}

export const useExamShifts = (): { exam: Exam | null; first: number | null; last: number | null } => {
  const { exam } = useExam();
  return useMemo(() => {
    const sh = (exam?.shifts ?? []).filter((s) => s.date);
    return { exam, first: sh.length ? Math.min(...sh.map(shiftStartMs)) : null, last: sh.length ? Math.max(...sh.map(shiftEndMs)) : null };
  }, [exam]);
};

/** When the helpline answers (the same line the site footer prints). */
export const HOURS = 'Monday to Saturday, 9:00 to 18:00 IST';

/* ------------------------------------------------------------------ countdown */

/** "2 d 03:14:09": tabular, one text node, announced by screen readers only as a timer (never every second). */
export function Countdown({ to, now, past = 'closed' }: { to: number; now: number; past?: string }) {
  const left = to - now;
  if (left <= 0) return <span className="pp-count">{past}</span>;
  const t = splitMs(left);
  const hms = `${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}:${String(t.s).padStart(2, '0')}`;
  const spoken = `${t.d ? `${t.d} days ` : ''}${t.h} hours ${t.m} minutes`;
  return (
    <span className="pp-count" role="timer" aria-live="off" aria-label={spoken}>
      {t.d ? `${t.d} day${t.d === 1 ? '' : 's'} ` : ''}
      {hms}
    </span>
  );
}

/** "3 days 4 hours", "2 hours 5 minutes", "12 minutes": for sentences, where a ticking clock would be noise. */
export function leftText(ms: number): string {
  const t = splitMs(ms);
  const p = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (t.d) return `${p(t.d, 'day')} ${p(t.h, 'hour')}`;
  if (t.h) return `${p(t.h, 'hour')} ${p(t.m, 'minute')}`;
  return p(Math.max(1, t.m), 'minute');
}

/* ------------------------------------------------------------------ status tags (GOV.UK task-list style) */

export type TagTone = 'done' | 'doing' | 'todo' | 'wait' | 'now' | 'warn' | 'bad';
export function StatusTag({ tone, children }: { tone: TagTone; children: ReactNode }) {
  return <strong className={`ptag ${tone}`}>{children}</strong>;
}

/** What each payment-intent status means to a candidate, in the words the page uses everywhere. */
export const INTENT_STATUS: Record<string, { label: string; tone: TagTone; plain: string }> = {
  CREATED: { label: 'Waiting at the bank', tone: 'doing', plain: 'The bank has an order for this payment. It is waiting for you to pay.' },
  PENDING: { label: 'Pending verification', tone: 'warn', plain: 'We are confirming this payment with the bank. Do not pay again.' },
  CAPTURED: { label: 'Paid', tone: 'done', plain: 'The bank confirmed the payment and it is recorded in the ledger.' },
  WAIVED: { label: 'Waived', tone: 'done', plain: 'No payment was due; the fee was waived.' },
  FAILED: { label: 'Failed', tone: 'bad', plain: 'The bank reported that this payment did not go through. Nothing was charged.' },
  EXPIRED: { label: 'Expired', tone: 'bad', plain: 'The order expired before it was paid. Nothing was charged.' },
  DISPUTED: { label: 'Under review', tone: 'warn', plain: 'The bank’s message and its status check disagree. A finance officer is looking at it. Do not pay again.' },
  DUPLICATE: { label: 'Duplicate, refunded', tone: 'todo', plain: 'The bank took a second payment after you had already paid. It was recorded and refunded automatically.' },
};
export const intentStatus = (s: string): { label: string; tone: TagTone; plain: string } => INTENT_STATUS[s] ?? { label: s, tone: 'todo', plain: '' };

/* ------------------------------------------------------------------ errors */

type Detail = { path?: string; message?: string };
function detailLines(d: unknown): string[] {
  if (!Array.isArray(d)) return [];
  return d
    .map((x: unknown) => {
      if (typeof x === 'string') return x;
      const r = x as Detail;
      return r?.message ? (r.path ? `${r.path}: ${r.message}` : r.message) : '';
    })
    .filter(Boolean);
}

/** The server's own words, untouched, with its error code and the trace id a helpdesk can look up. */
export function ServerError({ error, title = 'The request did not go through', onRetry, children }: { error: unknown; title?: string; onRetry?: () => void; children?: ReactNode }) {
  const e = error instanceof ApiError ? error : null;
  const message = e ? e.message : error instanceof Error ? error.message : String(error ?? '');
  const lines = e ? detailLines(e.details) : [];
  return (
    <Alert tone="bad" title={title}>
      <p className="pp-err-msg">{message || 'Something went wrong.'}</p>
      {lines.length ? (
        <ul className="pp-err-list">
          {lines.slice(0, 8).map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}
      {children}
      <p className="pp-err-ref">
        {e && e.status ? (
          <>
            <span>HTTP {e.status}</span>
            <span className="mono">{e.code}</span>
          </>
        ) : null}
        {e?.traceId ? (
          <span className="row" style={{ gap: 4 }}>
            Reference <span className="mono">{e.traceId}</span>
            <CopyButton text={e.traceId} label="Copy" />
          </span>
        ) : null}
      </p>
      {onRetry ? (
        <Btn size="sm" variant="outline" icon="refresh" onClick={onRetry}>
          Try again
        </Btn>
      ) : null}
    </Alert>
  );
}

export interface SummaryItem {
  key: string;
  message: string;
}
/** GOV.UK error summary: at the top, takes focus when it appears, every line jumps to the field it is about. */
export function ErrorSummary({ items, focusKey, onGo, title = 'There is a problem' }: { items: SummaryItem[]; focusKey: number; onGo: (key: string) => void; title?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (items.length && focusKey > 0) ref.current?.focus();
    // only when the page asks for it (a submit), not on every keystroke that edits the list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);
  if (!items.length) return null;
  return (
    <div className="pp-errsum" role="alert" tabIndex={-1} ref={ref} aria-labelledby="pp-errsum-title">
      <h2 id="pp-errsum-title">{title}</h2>
      <ul>
        {items.map((i) => (
          <li key={i.key}>
            <a
              href={`#${i.key}`}
              onClick={(e) => {
                e.preventDefault();
                onGo(i.key);
              }}
            >
              {i.message}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Screen-reader announcement that is rewritten only when `text` changes, so a polled page is not read out every few seconds. */
export function Live({ text }: { text: string }) {
  return (
    <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {text}
    </p>
  );
}

/* ------------------------------------------------------------------ the candidate's photograph */

/** The signed-in candidate's own photograph (an authenticated fetch, so a plain <img src> cannot do it). `version` busts the cache after an upload. */
export function useMyPhoto(version: number | null | undefined): { url: string | null; loading: boolean; error: unknown } {
  const ex = useExamPath();
  const base = ex('/applications/me/photo');
  const r = useBlobUrl(base && version ? `${base}?v=${version}` : null);
  return { url: r.url, loading: r.loading, error: r.error };
}

export function Portrait({ url, name, size = 112, loading }: { url: string | null; name?: string; size?: number; loading?: boolean }) {
  const h = Math.round(size * 1.28);
  return (
    <div className="pp-portrait" style={{ width: size, height: h }}>
      {url ? (
        <img src={url} alt={name ? `Photograph of ${name}` : 'Your photograph'} width={size} height={h} />
      ) : (
        <span className="ph" aria-hidden="true">
          {loading ? <span className="spinner" /> : <Icon name="user" size={Math.round(size * 0.42)} stroke={1.4} />}
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ small display helpers */

export const humanize = (s: string): string => s.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** ₹500, −₹100 (a real minus sign for money returned). */
export const fmtMoney = (paise: number): string => (paise < 0 ? `−${fmtInr(-paise)}` : fmtInr(paise));

/** "Fri 18 Dec 2026, 10:00 IST": the one way a deadline or an appointment is written on every portal page. */
export const fmtWhen = (x: string | number | Date | null | undefined): string => (x === null || x === undefined || x === '' ? '—' : `${fmtDay(x)}, ${fmtHm(x)} IST`);

/** The calendar date (YYYY-MM-DD) in IST of an instant. */
export const istDate = (ms: number): string => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 10);

export interface StatusRow {
  /** which status this row is: "Examination cycle" or "Your application" */
  label: string;
  tag: ReactNode;
  means: ReactNode;
  next: ReactNode;
}
/** Pair each status with an explanation and the candidate's next step. */
export function StatusTable({ rows, caption }: { rows: StatusRow[]; caption: string }) {
  return (
    <div className="pp-status">
      <table>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">What this means</th>
            <th scope="col">Next step</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <th scope="row">
                <span className="k">{r.label}</span>
                {r.tag}
              </th>
              <td data-label="What this means">{r.means}</td>
              <td data-label="Next step">{r.next}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** "214" with a thin guard against a missing value; seat numbers are plain integers. */
export const seatText = (n: number | undefined | null): string => (n === undefined || n === null ? '—' : String(n));

/** Two paragraphs of the same plain wording used for "how a payment is confirmed" on the fee page and the answer-key page. */
export const HOW_CONFIRMED =
  'The bank tells us a payment went through in two ways: it sends us a message (a callback) and we ask it directly (a status check). We act only on the status check, so a lost, late or repeated message can neither charge you twice nor leave you marked as unpaid.';
