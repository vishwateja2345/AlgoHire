/* Shared building blocks of the officials' console desks (Allocation, Admit cards, Finance, Helpdesk, Campaigns, and any
   other desk that wants them). The API is deliberately small and stable: add to it, do not rename or retype.

   Data:        DataTable, useCursorList, KpiRow, SegBar
   Panels:      QPanel (loading / error / reconnecting for one query), PanelError, errorInfo
   Filters:     FilterBar, FilterField, SearchBox
   Atoms:       StatusTag, When, Age, ShortId, Digest, Money (+ rupees, relTime, fmtLong), JsonPeek, ResultNote, Consequences
   Explaining:  TableLegend (what the tags and columns mean, under a table), StatusGuide (status / what it means / what to do next), AuditDrawer
   Operations:  ConfirmAction, useConfirmed, OpState (a long-running operation with polling)
   Helpers:     useCan, toCsv, downloadCsv, copyText */
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, fmtInr, serverNow } from '../../lib/api';
import { saveBlob } from '../../lib/download';
import { useExam } from '../../lib/exam';
import { fmtCount, fmtDay, fmtDur, fmtHm, fmtHms, fmtStamp, shortId } from '../../lib/format';
import { useNow, useQuery } from '../../lib/hooks';
import type { Query } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { useToast } from '../../lib/toast';
import { Alert, Badge, Btn, Empty, KV, Panel, Skeleton, Stat } from '../../ui/comp';
import { Drawer, useAsk } from '../../ui/dialog';
import type { AskOptions } from '../../ui/dialog';
import { Icon } from '../../ui/Icon';
import type { IconName } from '../../ui/Icon';
import './kit.css';

/* ================================================================== small helpers */

/** Every desk is about one examination: until one is chosen (or if there is none yet) say so, instead of a screen of empty panels. */
export function ExamGate({ children }: { children: ReactNode }) {
  const { examId, loading, error } = useExam();
  if (examId) return <>{children}</>;
  if (loading) return <Skeleton lines={5} h={20} />;
  if (error) return <PanelError error={error} service="Examinations" />;
  return (
    <Empty icon="clipboard" title="No examination has been created yet">
      Every desk works on one examination. An administrator creates it from the control room; it then appears in the selector at the top of the page.
    </Empty>
  );
}

/** true when the signed-in role may use a desk action (`admin` passes everything, as on the server) */
export function useCan(...roles: string[]): boolean {
  const { session } = useSession();
  return !!session && (session.role === 'admin' || roles.includes(session.role));
}

export type Tone = 'ok' | 'bad' | 'warn' | 'info' | 'solid' | 'sun' | undefined;

/** `₹1,234` / `−₹100` (true minus sign); `signed` also puts `+` in front of credits. */
export function rupees(paise: number | null | undefined, o: { signed?: boolean } = {}): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—';
  const abs = fmtInr(Math.abs(paise));
  if (paise < 0) return `−${abs}`;
  return o.signed && paise > 0 ? `+${abs}` : abs;
}
/** "₹4.30 crore" / "₹8.46 lakh" for a big-number tile; the exact amount belongs in a title or a sub line */
export function rupeesShort(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—';
  const r = Math.abs(paise) / 100;
  const sign = paise < 0 ? '−' : '';
  if (r >= 1e7) return `${sign}₹${(r / 1e7).toFixed(2)} crore`;
  if (r >= 1e5) return `${sign}₹${(r / 1e5).toFixed(2)} lakh`;
  return rupees(paise);
}
export function Money({ paise, signed }: { paise: number | null | undefined; signed?: boolean }) {
  return <span className="num">{rupees(paise, { signed })}</span>;
}

/** "4 min ago" / "in 2 h" against the server clock. */
export function relTime(t: string | number | Date | null | undefined, now: number = serverNow()): string {
  if (t === null || t === undefined || t === '') return '—';
  const ms = new Date(t).getTime();
  if (Number.isNaN(ms)) return '—';
  const d = now - ms;
  if (Math.abs(d) < 5000) return 'just now';
  const s = Math.round(Math.abs(d) / 1000);
  const txt = s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
  return d > 0 ? `${txt} ago` : `in ${txt}`;
}

/* one shared timer re-renders every relative time on the page, instead of one interval per cell */
const tickListeners = new Set<() => void>();
let tickTimer: number | undefined;
let tickCount = 0;
function tickSubscribe(cb: () => void): () => void {
  tickListeners.add(cb);
  if (tickTimer === undefined) {
    tickTimer = window.setInterval(() => {
      tickCount++;
      tickListeners.forEach((l) => l());
    }, 20_000);
  }
  return () => {
    tickListeners.delete(cb);
    if (tickListeners.size === 0 && tickTimer !== undefined) {
      window.clearInterval(tickTimer);
      tickTimer = undefined;
    }
  };
}
const tickSnapshot = (): number => tickCount;
export const useTick = (): number => useSyncExternalStore(tickSubscribe, tickSnapshot, tickSnapshot);

/** "Fri 4 Dec 2026, 21:20 IST" */
export function fmtLong(t: string | number | Date | null | undefined, seconds = false): string {
  const ms = t === null || t === undefined || t === '' ? NaN : new Date(t).getTime();
  if (Number.isNaN(ms)) return '—';
  return `${fmtDay(ms)}, ${seconds ? fmtHms(ms) : fmtHm(ms)} IST`;
}

/** Relative and absolute time, both in IST: "4 min ago" over "4 Dec 2026, 21:20 IST" (`long`: with the weekday). */
export function When({ at, inline, seconds, long }: { at: string | number | Date | null | undefined; inline?: boolean; seconds?: boolean; long?: boolean }) {
  useTick();
  const ms = at === null || at === undefined || at === '' ? NaN : new Date(at).getTime();
  if (Number.isNaN(ms)) return <span className="muted">—</span>;
  return (
    <span className={`kit-when ${inline ? 'inline' : ''}`}>
      <span className="rel">{relTime(ms)}</span>
      <time className="abs" dateTime={new Date(ms).toISOString()}>
        {long ? fmtLong(ms, seconds) : fmtStamp(ms, seconds)}
      </time>
    </span>
  );
}

/** How long something has been waiting: "open for 3 h 12 min" (ticks by itself; the absolute time is on hover). */
export function Age({ since, prefix = 'open for' }: { since: string | number | Date | null | undefined; prefix?: string }) {
  useTick();
  const ms = since === null || since === undefined || since === '' ? NaN : new Date(since).getTime();
  if (Number.isNaN(ms)) return <span className="muted">—</span>;
  return (
    <span className="num nowrap" title={`since ${fmtLong(ms)}`}>
      {prefix} {fmtDur(Math.max(0, (serverNow() - ms) / 1000))}
    </span>
  );
}

/** Copy text to the clipboard (with a fallback for non-secure origins). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the textarea route */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function CopyIcon({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="kit-copy"
      data-done={done ? 'true' : undefined}
      aria-label={done ? 'Copied' : `Copy ${label}`}
      title={done ? 'Copied' : `Copy ${label}`}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(text).then((ok) => {
          if (!ok) return;
          setDone(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setDone(false), 1600);
        });
      }}
    >
      <Icon name={done ? 'check' : 'copy'} size={13} />
    </button>
  );
}

/** A truncated identifier with the full value on hover and a copy button. */
export function ShortId({ id, n = 8, label = 'id' }: { id: string | null | undefined; n?: number; label?: string }) {
  if (!id) return <span className="muted">—</span>;
  return (
    <span className="kit-id">
      <code title={id}>{shortId(id, n)}</code>
      <CopyIcon text={id} label={label} />
    </span>
  );
}

/** A hash: first `head` and last `tail` characters, full value on hover, copyable. */
export function Digest({ value, head = 10, tail = 6 }: { value: string | null | undefined; head?: number; tail?: number }) {
  if (!value) return <span className="muted">—</span>;
  const text = value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
  return (
    <span className="kit-id">
      <code className="kit-digest" title={value}>
        {text}
      </code>
      <CopyIcon text={value} label="digest" />
    </span>
  );
}

const TONES: Record<string, Tone> = {
  // good
  ACTIVE: 'ok', VALID: 'ok', ISSUED: 'ok', READY: 'ok', CAPTURED: 'ok', PROCESSED: 'ok', DELIVERED: 'ok', REACHED: 'ok', COMPLETED: 'ok',
  COMPLETE: 'ok', APPLIED: 'ok', PAID: 'ok', OK: 'ok', CHARGE: 'ok', IDENTICAL: 'ok', MATCH: 'ok', RESOLVED: 'ok', ACKED: 'ok', PASS: 'ok',
  // in progress or waiting
  PENDING: 'warn', RUNNING: 'warn', QUEUED: 'warn', GENERATING: 'warn', PLANNING: 'warn', SENT: 'warn', RESERVED: 'warn', UNKNOWN: 'warn',
  NO_RECEIPT: 'warn', REFUND: 'warn', OPEN: 'warn', COLLECTING: 'warn', SENDING: 'warn', WARNING: 'warn', CREATED: 'warn', REPLACED: 'warn',
  // neutral facts
  UNCHANGED: 'info', WAIVER: 'info', WAIVED: 'info', INFO: 'info', RELEASE: 'info', HEAL: 'info', FULL: 'info', TOPUP: 'info', CANCEL_MOVE: 'info',
  // bad
  CANCELLED: 'bad', FAILED: 'bad', REJECTED: 'bad', SUPERSEDED: 'bad', WITHDRAWN: 'bad', EXPIRED: 'bad', DUPLICATE: 'bad', DISPUTED: 'bad',
  CRITICAL: 'bad', ERROR: 'bad', MISMATCH: 'bad',
};
export const statusTone = (status: string): Tone => TONES[status.toUpperCase().replace(/[\s-]+/g, '_')];

/** The one status tag of every desk: same word, same colour, everywhere. `tone`/`label` override the shared table. */
export function StatusTag({ status, tone, label, title, icon }: { status: string | null | undefined; tone?: Tone; label?: ReactNode; title?: string; icon?: IconName }) {
  if (!status) return <span className="muted">—</span>;
  const t = tone ?? statusTone(status);
  return (
    <span title={title}>
      <Badge tone={t} icon={icon}>
        {label ?? status.replace(/_/g, ' ')}
      </Badge>
    </span>
  );
}

/* ================================================================== errors and panels */

export interface ErrInfo {
  kind: 'unavailable' | 'forbidden' | 'missing' | 'conflict' | 'other';
  status: number;
  code?: string;
  message: string;
  traceId?: string;
  details?: unknown;
}
export function errorInfo(e: unknown): ErrInfo {
  if (e instanceof ApiError) {
    const kind: ErrInfo['kind'] =
      e.status === 0 || e.status === 502 || e.status === 503 || e.status === 504 ? 'unavailable' : e.status === 401 || e.status === 403 ? 'forbidden' : e.status === 404 ? 'missing' : e.status === 409 ? 'conflict' : 'other';
    return { kind, status: e.status, code: e.code, message: e.message, traceId: e.traceId, details: e.details };
  }
  return { kind: 'other', status: -1, message: e instanceof Error ? e.message : String(e ?? 'Something went wrong') };
}

export function TraceLine({ traceId }: { traceId?: string | null }) {
  if (!traceId) return null;
  return (
    <span className="kit-trace">
      <span>Trace</span>
      <ShortId id={traceId} n={18} label="trace id" />
      <Link to={`/console?trace=${encodeURIComponent(traceId)}#trace`}>open in the trace explorer</Link>
    </span>
  );
}

/** One panel's failure, in words. A service that is down is called "unavailable" (the rest of the page keeps working). */
export function PanelError({ error, onRetry, service, title, missing }: { error: unknown; onRetry?: () => void; service?: string; title?: string; missing?: string }) {
  const i = errorInfo(error);
  const retry = onRetry ? (
    <div style={{ marginTop: 8 }}>
      <Btn size="sm" variant="outline" icon="refresh" onClick={onRetry}>
        Try again
      </Btn>
    </div>
  ) : null;
  if (i.kind === 'unavailable') {
    return (
      <Alert tone="warn" icon="server" title={`${service ? `${service} service` : 'Service'} unavailable`}>
        {i.status === 0 ? 'The server could not be reached. ' : 'The service did not answer. '}
        Nothing was lost; the other panels on this page keep working.
        <TraceLine traceId={i.traceId} />
        {retry}
      </Alert>
    );
  }
  if (i.kind === 'forbidden') {
    return (
      <Alert tone="info" icon="lock" title="Not available to your role">
        {i.message || 'Your role may not read this.'}
        <TraceLine traceId={i.traceId} />
      </Alert>
    );
  }
  if (i.kind === 'missing' && missing) {
    return (
      <Alert tone="info" title={missing}>
        <TraceLine traceId={i.traceId} />
      </Alert>
    );
  }
  return (
    <Alert tone="bad" title={title ?? 'We could not load this'}>
      {i.message || 'Something went wrong.'}
      <TraceLine traceId={i.traceId} />
      {retry}
    </Alert>
  );
}

const Reconnecting = () => (
  <Alert tone="warn" icon="wifi" className="reconnect">
    Showing the last good data; we are reconnecting.
  </Alert>
);

/** A console panel fed by one query: skeleton, per-panel error, last-good-data banner, manual refresh. */
export function QPanel<T>({
  title,
  icon,
  q,
  service,
  children,
  actions,
  dense,
  className,
  skeleton,
  foot,
  updated,
  missing,
}: {
  title: ReactNode;
  icon?: IconName;
  q: Query<T>;
  service?: string;
  children: (data: T) => ReactNode;
  actions?: ReactNode;
  dense?: boolean;
  className?: string;
  skeleton?: ReactNode;
  foot?: ReactNode;
  /** show "updated 21:20:05" next to the refresh button */
  updated?: boolean;
  missing?: string;
}) {
  const refresh = (
    <button type="button" className="kit-iconbtn" onClick={() => void q.reload()} disabled={q.refreshing} aria-label="Refresh this panel" title="Refresh">
      {q.refreshing ? <span className="spinner" style={{ width: 15, height: 15, borderWidth: 2 }} /> : <Icon name="refresh" size={16} />}
    </button>
  );
  return (
    <Panel
      title={title}
      icon={icon}
      dense={dense}
      className={className}
      foot={foot}
      actions={
        <>
          {updated && q.updatedAt ? <span className="kit-updated">updated {new Date(q.updatedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })}</span> : null}
          {actions}
          {refresh}
        </>
      }
    >
      {q.data === undefined ? (
        q.error ? (
          <PanelError error={q.error} onRetry={() => void q.reload()} service={service} missing={missing} />
        ) : (
          (skeleton ?? (
            <div className="stack-sm" aria-hidden="true">
              <div className="skel" style={{ height: 16 }} />
              <div className="skel" style={{ height: 16, width: '82%' }} />
              <div className="skel" style={{ height: 16, width: '64%' }} />
            </div>
          ))
        )
      ) : (
        <>
          {q.error ? <Reconnecting /> : null}
          {children(q.data)}
        </>
      )}
    </Panel>
  );
}

/** What an operation answered, in plain words, with the trace id staff can look up. */
export function ResultNote({ tone = 'ok', title, children, traceId, onClose }: { tone?: 'ok' | 'warn' | 'bad' | 'info'; title: ReactNode; children?: ReactNode; traceId?: string | null; onClose?: () => void }) {
  return (
    <Alert tone={tone} title={title} role="status">
      {children}
      <TraceLine traceId={traceId} />
      {onClose ? (
        <div style={{ marginTop: 6 }}>
          <button type="button" className="linkbtn small" onClick={onClose}>
            Dismiss
          </button>
        </div>
      ) : null}
    </Alert>
  );
}

/** The bullet list of a confirmation dialog: what will happen, concretely. */
export function Consequences({ items, lead }: { items: ReactNode[]; lead?: ReactNode }) {
  return (
    <>
      {lead ? <div>{lead}</div> : null}
      <ul className="kit-cons">
        {items.map((it, i) => (
          <li key={i}>{it}</li>
        ))}
      </ul>
    </>
  );
}

/** Collapsible raw JSON (digests, stats, error details): for the person who needs to read exactly what the API said. */
export function JsonPeek({ data, label = 'Raw response', open }: { data: unknown; label?: string; open?: boolean }) {
  const text = useMemo(() => {
    try {
      const s = JSON.stringify(data, null, 2) ?? '';
      return s.length > 20_000 ? `${s.slice(0, 20_000)}\n… (${fmtCount(s.length - 20_000)} more characters)` : s;
    } catch {
      return String(data);
    }
  }, [data]);
  return (
    <details className="kit-peek" open={open}>
      <summary>{label}</summary>
      <div className="kit-peek-in">
        <span className="kit-peek-copy">
          <CopyIcon text={text} label="JSON" />
        </span>
        <pre>{text}</pre>
      </div>
    </details>
  );
}

/* ================================================================== explaining what is on screen */

/** The key under a table (what each tag and column means), as registries do under their result tables. */
export function TableLegend({ items, title = 'Key' }: { items: Array<{ term: ReactNode; means: ReactNode }>; title?: string }) {
  return (
    <dl className="kit-key" aria-label={title}>
      {items.map((it, i) => (
        <div key={i}>
          <dt>{it.term}</dt>
          <dd>{it.means}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface GuideRow {
  status: string;
  tone?: Tone;
  label?: ReactNode;
  means: ReactNode;
  next: ReactNode;
  current?: boolean;
}
/** "Status / what this means / what to do next": no bare status without a next step. The row that applies now is highlighted. */
export function StatusGuide({ rows, label }: { rows: GuideRow[]; label: string }) {
  return (
    <div className="table-wrap">
      <table className="dt dense kit-guide">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">What this means</th>
            <th scope="col">What to do next</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.status} className={r.current ? 'hl' : undefined} aria-current={r.current ? 'true' : undefined}>
              <td className="nw">
                <StatusTag status={r.status} tone={r.tone} label={r.label} />
                {r.current ? <span className="sr-only"> (this candidate)</span> : null}
              </td>
              <td>{r.means}</td>
              <td>{r.next}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The audit view of one row: the facts, the raw record and the trace id, in a drawer so the table stays where it was. */
export function AuditDrawer({
  open,
  onClose,
  title,
  lede,
  facts,
  data,
  dataLabel = 'Raw record',
  traceId,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  lede?: ReactNode;
  facts?: Array<[ReactNode, ReactNode]>;
  data?: unknown;
  dataLabel?: string;
  traceId?: string | null;
  children?: ReactNode;
}) {
  return (
    <Drawer open={open} onClose={onClose} title={title}>
      <div className="stack">
        {lede ? <div className="muted">{lede}</div> : null}
        {facts ? <KV items={facts} table /> : null}
        {children}
        {data !== undefined ? <JsonPeek data={data} label={dataLabel} /> : null}
        <TraceLine traceId={traceId} />
      </div>
    </Drawer>
  );
}

/* ================================================================== key figures and segments */

export interface KpiItem {
  key?: string;
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  tone?: 'sun' | 'ok' | 'bad';
  title?: string;
}
export function KpiRow({ items, loading }: { items: KpiItem[]; loading?: boolean }) {
  return (
    <div className="kit-kpis" role="list" aria-label="Key figures">
      {items.map((it, i) => (
        <div key={it.key ?? i} role="listitem" title={it.title}>
          <Stat label={it.label} value={loading ? <span className="skel kit-kpi-skel" /> : it.value} sub={loading ? undefined : it.sub} tone={it.tone} />
        </div>
      ))}
    </div>
  );
}

export interface SegPart {
  key: string;
  label: ReactNode;
  value: number;
  tone: 'ok' | 'warn' | 'bad' | 'info' | 'mute';
}
/** A stacked bar with its legend; the counts are always printed, colour is only a second channel. */
export function SegBar({ parts, label, total }: { parts: SegPart[]; label: string; total?: number }) {
  const sum = total ?? parts.reduce((s, p) => s + p.value, 0);
  return (
    <div>
      <div className="kit-seg" role="img" aria-label={`${label}: ${parts.map((p) => `${typeof p.label === 'string' ? p.label : p.key} ${fmtCount(p.value)}`).join(', ')}`}>
        {parts.map((p) => (p.value > 0 && sum > 0 ? <i key={p.key} className={p.tone} style={{ width: `${(p.value / sum) * 100}%` }} /> : null))}
      </div>
      <ul className="kit-legend">
        {parts.map((p) => (
          <li key={p.key}>
            <span className={`kit-sw ${p.tone}`} />
            {p.label} <b>{fmtCount(p.value)}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ================================================================== filters */

export function FilterBar({ children, onReset, active = true, label = 'Filters' }: { children: ReactNode; onReset?: () => void; active?: boolean; label?: string }) {
  return (
    <div className="kit-filters" role="group" aria-label={label}>
      {children}
      {onReset ? (
        <Btn size="sm" variant="ghost" icon="x" onClick={onReset} disabled={!active}>
          Clear filters
        </Btn>
      ) : null}
    </div>
  );
}
export function FilterField({ label, children, grow }: { label: string; children: ReactNode | ((id: string) => ReactNode); grow?: boolean }) {
  const id = useId();
  return (
    <div className={`kit-ff ${grow ? 'grow' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {typeof children === 'function' ? children(id) : children}
    </div>
  );
}
export function SearchBox({ value, onChange, placeholder = 'Search…', label = 'Search', block }: { value: string; onChange: (v: string) => void; placeholder?: string; label?: string; block?: boolean }) {
  return (
    <div className={`kit-search ${block ? 'block' : ''}`}>
      <Icon name="search" size={15} />
      <input type="search" value={value} placeholder={placeholder} aria-label={label} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/* ================================================================== CSV */

type Cell = string | number | boolean | null | undefined;
function csvCell(v: Cell): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'string' ? v : String(v);
  // a spreadsheet must never treat exported text as a formula
  if (typeof v === 'string' && /^[=+@\t\r]|^-(?![\d.]+$)/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv<T>(rows: readonly T[], cols: ReadonlyArray<{ header: string; value: (r: T) => Cell }>): string {
  const head = cols.map((c) => csvCell(c.header)).join(',');
  return [head, ...rows.map((r) => cols.map((c) => csvCell(c.value(r))).join(','))].join('\r\n');
}
export function downloadCsv<T>(filename: string, rows: readonly T[], cols: ReadonlyArray<{ header: string; value: (r: T) => Cell }>): void {
  saveBlob(new Blob([`\ufeff${toCsv(rows, cols)}`], { type: 'text/csv;charset=utf-8' }), filename.endsWith('.csv') ? filename : `${filename}.csv`);
}

/* ================================================================== data table */

export interface Col<T> {
  key: string;
  header: ReactNode;
  /** what the cell shows (not needed for a `csvOnly` column) */
  cell?: (row: T, index: number) => ReactNode;
  /** value to sort by; giving one makes the column sortable */
  sort?: (row: T) => Cell;
  /** plain value in the CSV export (defaults to the sort value; columns with neither are left out) */
  csv?: (row: T) => Cell;
  csvHeader?: string;
  align?: 'right' | 'center';
  width?: number | string;
  mono?: boolean;
  nowrap?: boolean;
  /** let a long header break onto two lines (headers never wrap otherwise) */
  wrapHead?: boolean;
  /** hide when the table itself is narrower than ~760 px ('md') or ~1000 px ('lg') */
  hide?: 'md' | 'lg';
  title?: string;
  /** not shown in the table; only searched and exported (e.g. a number that shares a cell with another) */
  csvOnly?: boolean;
}

export interface DataTableProps<T> {
  /** accessible name of the table */
  label: string;
  /** undefined while loading */
  rows: T[] | undefined;
  columns: Array<Col<T>>;
  rowKey: (r: T) => string;
  error?: unknown;
  onRetry?: () => void;
  service?: string;
  refreshing?: boolean;
  emptyTitle?: ReactNode;
  empty?: ReactNode;
  /** text the filter box searches (defaults to every column's CSV/sort value) */
  search?: (r: T) => string;
  searchPlaceholder?: string;
  /** extra controls next to the filter box (FilterField s) */
  filters?: ReactNode;
  toolbar?: ReactNode;
  /** rows per page; 0 shows everything */
  pageSize?: number;
  pageSizes?: number[];
  initialSort?: { key: string; dir: 'asc' | 'desc' };
  rowActions?: (r: T) => ReactNode;
  actionsHeader?: string;
  onRowClick?: (r: T) => void;
  selectedKey?: string | null;
  rowClass?: (r: T) => string | undefined;
  /** file name; turns on "Export CSV" for the rows that match the filter, in the current order */
  csv?: string;
  /** cursor paging from the server */
  more?: { hasMore: boolean; loading?: boolean; error?: unknown; onMore: () => void; label?: string };
  /** how many rows exist before the page filtered them (for "n of m") */
  totalCount?: number;
  footer?: ReactNode;
  maxHeight?: string | number;
}

function compareCells(a: Cell, b: Cell): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
}
const isBlank = (v: Cell): boolean => v === null || v === undefined || v === '';

export function DataTable<T>(p: DataTableProps<T>) {
  const { rows, columns: allColumns, rowKey } = p;
  const columns = useMemo(() => allColumns.filter((c) => !c.csvOnly), [allColumns]);
  const [query, setQuery] = useState('');
  const deferred = useDeferredValue(query);
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(p.initialSort ?? null);
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(p.pageSize ?? 25);

  const searchText = useMemo(() => {
    if (p.search) return p.search;
    const cols = allColumns.filter((c) => c.csv || c.sort);
    return (r: T) => cols.map((c) => String((c.csv ?? c.sort)!(r) ?? '')).join(' ');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.search, allColumns]);

  const filtered = useMemo(() => {
    if (!rows) return undefined;
    const tokens = deferred.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return rows;
    return rows.filter((r) => {
      const t = searchText(r).toLowerCase();
      return tokens.every((k) => t.includes(k));
    });
  }, [rows, deferred, searchText]);

  const sorted = useMemo(() => {
    if (!filtered) return undefined;
    const col = sort ? columns.find((c) => c.key === sort.key) : undefined;
    if (!col?.sort || !sort) return filtered;
    const get = col.sort;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return filtered
      .map((r, i) => ({ r, i, v: get(r) }))
      .sort((a, b) => {
        const an = isBlank(a.v);
        const bn = isBlank(b.v);
        if (an || bn) return an && bn ? a.i - b.i : an ? 1 : -1; // blanks last in both directions
        return compareCells(a.v, b.v) * dir || a.i - b.i;
      })
      .map((x) => x.r);
  }, [filtered, sort, columns]);

  const total = sorted?.length ?? 0;
  const perPage = size > 0 ? size : Math.max(total, 1);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const cur = Math.min(page, pages - 1);
  useEffect(() => setPage(0), [deferred, sort, size]);
  const view = sorted ? (size > 0 ? sorted.slice(cur * perPage, cur * perPage + perPage) : sorted) : undefined;

  const toggleSort = (key: string) =>
    setSort((s) => (!s || s.key !== key ? { key, dir: 'asc' } : s.dir === 'asc' ? { key, dir: 'desc' } : null));

  const cls = (c: Col<T>, th?: boolean) => [c.align === 'right' ? 'r' : c.align === 'center' ? 'c' : '', c.mono && !th ? 'mono' : '', c.nowrap ? 'nw' : '', th && c.wrapHead ? 'kit-wraphead' : '', c.hide ? `kit-hide-${c.hide}` : ''].filter(Boolean).join(' ') || undefined;
  const colCount = columns.length + (p.rowActions ? 1 : 0);

  const exportCsv = () => {
    if (!sorted || !p.csv) return;
    const cols = allColumns.filter((c) => c.csv || c.sort).map((c) => ({ header: c.csvHeader ?? (typeof c.header === 'string' ? c.header : c.key), value: (r: T) => (c.csv ?? c.sort)!(r) }));
    downloadCsv(p.csv, sorted, cols);
  };

  const style = p.maxHeight !== undefined ? ({ ['--kit-max' as string]: typeof p.maxHeight === 'number' ? `${p.maxHeight}px` : p.maxHeight } as React.CSSProperties) : undefined;
  const loading = rows === undefined && !p.error;
  const failed = rows === undefined && !!p.error;
  const hasRows = !!rows && rows.length > 0;
  const shown = view?.length ?? 0;

  return (
    <div className={`kit-table ${p.onRowClick ? 'clickable' : ''}`}>
      <div className="kit-toolbar">
        <SearchBox value={query} onChange={setQuery} placeholder={p.searchPlaceholder ?? 'Filter rows…'} label={`Filter ${p.label}`} />
        {p.filters}
        {p.toolbar}
        <span className="kit-count" aria-live="polite">
          {sorted ? (
            <>
              {fmtCount(total)}
              {p.totalCount !== undefined && p.totalCount !== total ? ` of ${fmtCount(p.totalCount)}` : deferred && rows && total !== rows.length ? ` of ${fmtCount(rows.length)}` : ''} {total === 1 ? 'row' : 'rows'}
            </>
          ) : null}
          {p.refreshing ? <span className="spinner" style={{ width: 13, height: 13, borderWidth: 2, marginLeft: 8, verticalAlign: -2 }} aria-label="Refreshing" /> : null}
        </span>
        {p.csv ? (
          <Btn size="sm" variant="outline" icon="download" onClick={exportCsv} disabled={!hasRows || total === 0} title={`Download the ${fmtCount(total)} matching rows, in the order shown, as CSV`}>
            Export CSV
          </Btn>
        ) : null}
      </div>

      {failed ? <PanelError error={p.error} onRetry={p.onRetry} service={p.service} /> : null}
      {rows && p.error ? <Reconnecting /> : null}

      {!failed ? (
        rows && rows.length === 0 ? (
          <div className="table-wrap">{p.empty ?? <Empty title={p.emptyTitle ?? 'Nothing here yet'} />}</div>
        ) : (
          <div className="table-wrap kit-scroll" style={style} tabIndex={0} role="region" aria-label={p.label}>
            <table className="dt dense">
              <caption className="sr-only">{p.label}</caption>
              <thead>
                <tr>
                  {columns.map((c) => {
                    const on = sort?.key === c.key;
                    return (
                      <th key={c.key} scope="col" className={cls(c, true)} style={c.width !== undefined ? { width: c.width } : undefined} title={c.title} aria-sort={on ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : c.sort ? 'none' : undefined}>
                        {c.sort ? (
                          <button type="button" className="kit-sort" onClick={() => toggleSort(c.key)}>
                            {c.header}
                            <Icon name={on ? (sort!.dir === 'asc' ? 'arrow-up' : 'arrow-down') : 'chevron-down'} size={12} stroke={2.2} />
                          </button>
                        ) : (
                          c.header
                        )}
                      </th>
                    );
                  })}
                  {p.rowActions ? (
                    <th scope="col" className="r">
                      <span className="sr-only">{p.actionsHeader ?? 'Actions'}</span>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {loading
                  ? Array.from({ length: 6 }, (_, i) => (
                      <tr key={i} className="kit-skelrow" aria-hidden="true">
                        <td colSpan={colCount}>
                          <div className="skel" style={{ height: 14, width: `${58 + ((i * 11) % 36)}%` }} />
                        </td>
                      </tr>
                    ))
                  : (view ?? []).map((r, i) => {
                      const key = rowKey(r);
                      const sel = p.selectedKey === key;
                      const click = p.onRowClick;
                      return (
                        <tr
                          key={key}
                          className={[sel ? 'hl' : '', p.rowClass?.(r) ?? ''].filter(Boolean).join(' ') || undefined}
                          aria-current={sel ? 'true' : undefined}
                          tabIndex={click ? 0 : undefined}
                          onClick={click ? () => click(r) : undefined}
                          onKeyDown={
                            click
                              ? (e) => {
                                  if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                                    e.preventDefault();
                                    click(r);
                                  }
                                }
                              : undefined
                          }
                        >
                          {columns.map((c) => (
                            <td key={c.key} className={cls(c)}>
                              {c.cell ? c.cell(r, cur * perPage + i) : null}
                            </td>
                          ))}
                          {p.rowActions ? (
                            <td className="kit-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                              <div className="row">{p.rowActions(r)}</div>
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}
              </tbody>
            </table>
            {sorted && total === 0 && hasRows ? (
              <div className="kit-nomatch">
                No row matches “{deferred}”.{' '}
                <button type="button" className="linkbtn" onClick={() => setQuery('')}>
                  Clear the filter
                </button>
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {hasRows || p.more || p.footer ? (
        <div className="kit-foot">
          {p.footer ? <div className="grow">{p.footer}</div> : null}
          {p.more ? (
            <span className="row" style={{ gap: 10 }}>
              {p.more.hasMore ? (
                <Btn size="sm" variant="outline" icon="arrow-down" busy={p.more.loading} onClick={p.more.onMore}>
                  {p.more.label ?? 'Load more'}
                </Btn>
              ) : (
                <span className="muted">End of the list.</span>
              )}
              {p.more.error ? <span style={{ color: 'var(--red-700)' }}>{errorInfo(p.more.error).message}</span> : null}
            </span>
          ) : null}
          {hasRows && size > 0 && total > Math.min(...(p.pageSizes ?? [25])) ? (
            <span className="kit-pager">
              <label className="sr-only" htmlFor={`${p.label}-size`}>
                Rows per page
              </label>
              <select id={`${p.label}-size`} value={size} onChange={(e) => setSize(Number(e.target.value))}>
                {(p.pageSizes ?? [25, 50, 100]).map((n) => (
                  <option key={n} value={n}>
                    {n} per page
                  </option>
                ))}
              </select>
              <span aria-live="polite" style={{ marginRight: 8, fontVariantNumeric: 'tabular-nums' }}>
                {fmtCount(cur * perPage + 1)}–{fmtCount(cur * perPage + shown)} of {fmtCount(total)}
              </span>
              <button type="button" className="kit-pg" onClick={() => setPage(cur - 1)} disabled={cur === 0}>
                Previous
              </button>
              <button type="button" className="kit-pg" onClick={() => setPage(cur + 1)} disabled={cur >= pages - 1}>
                Next
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ================================================================== cursor-paged lists */

export interface CursorList<T> {
  rows: T[] | undefined;
  error: unknown;
  loading: boolean;
  refreshing: boolean;
  loadingMore: boolean;
  moreError: unknown;
  hasMore: boolean;
  loadMore: () => Promise<void>;
  reload: () => Promise<void>;
}
/** A list the server hands out page by page ("next cursor"): the first page loads by itself, `loadMore` appends. A new `deps` starts over. */
export function useCursorList<T, C extends string | number = string>(
  fetchPage: (cursor: C | null, signal: AbortSignal) => Promise<{ items: T[]; next: C | null | undefined }>,
  deps: readonly unknown[],
  opts: { enabled?: boolean } = {},
): CursorList<T> {
  const enabled = opts.enabled ?? true;
  const [st, setSt] = useState<{ rows: T[] | undefined; next: C | null; error: unknown; loading: boolean; refreshing: boolean; loadingMore: boolean; moreError: unknown }>({
    rows: undefined,
    next: null,
    error: undefined,
    loading: enabled,
    refreshing: false,
    loadingMore: false,
    moreError: undefined,
  });
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const ctl = useRef<AbortController | null>(null);
  const seq = useRef(0);
  const nextRef = useRef<C | null>(null);
  nextRef.current = st.next;

  const first = useCallback(async (keep: boolean) => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    const my = ++seq.current;
    setSt((s) => ({ ...(keep ? s : { rows: undefined, next: null, loadingMore: false, moreError: undefined }), error: undefined, loading: !keep, refreshing: keep } as typeof s));
    try {
      const r = await fetchRef.current(null, c.signal);
      if (my !== seq.current) return;
      setSt({ rows: r.items, next: r.next ?? null, error: undefined, loading: false, refreshing: false, loadingMore: false, moreError: undefined });
    } catch (e) {
      if (my !== seq.current || (e as { name?: string })?.name === 'AbortError') return;
      setSt((s) => ({ ...s, error: e, loading: false, refreshing: false }));
    }
  }, []);

  const key = JSON.stringify(deps);
  useEffect(() => {
    if (!enabled) {
      ctl.current?.abort();
      seq.current++;
      setSt({ rows: undefined, next: null, error: undefined, loading: false, refreshing: false, loadingMore: false, moreError: undefined });
      return;
    }
    void first(false);
    return () => ctl.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  const loadMore = useCallback(async () => {
    const cursor = nextRef.current;
    if (cursor === null) return;
    const my = seq.current;
    const c = new AbortController();
    setSt((s) => ({ ...s, loadingMore: true, moreError: undefined }));
    try {
      const r = await fetchRef.current(cursor, c.signal);
      if (my !== seq.current) return;
      setSt((s) => ({ ...s, rows: [...(s.rows ?? []), ...r.items], next: r.next ?? null, loadingMore: false }));
    } catch (e) {
      if (my !== seq.current) return;
      setSt((s) => ({ ...s, loadingMore: false, moreError: e }));
    }
  }, []);

  return { rows: st.rows, error: st.error, loading: st.loading, refreshing: st.refreshing, loadingMore: st.loadingMore, moreError: st.moreError, hasMore: st.next !== null, loadMore, reload: () => first(true) };
}

/* ================================================================== confirmations */

export interface ConfirmSpec {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger';
  /** ask for a typed reason */
  input?: AskOptions['input'];
}

/** `run(spec, action)`: ask first (stating the consequence), do the action only on "yes"; failures show as a toast with the trace id. */
export function useConfirmed(): {
  run: <R>(spec: ConfirmSpec, action: (value: string) => Promise<R>, opts?: { errorPrefix?: string }) => Promise<{ ok: true; value: R } | { ok: false; error?: unknown }>;
  busy: boolean;
} {
  const ask = useAsk();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = useCallback(
    async <R,>(spec: ConfirmSpec, action: (value: string) => Promise<R>, opts: { errorPrefix?: string } = {}): Promise<{ ok: true; value: R } | { ok: false; error?: unknown }> => {
      const a = await ask(spec);
      if (!a.ok) return { ok: false };
      if (alive.current) setBusy(true);
      try {
        return { ok: true, value: await action(a.value) };
      } catch (error) {
        toast.error(error, opts.errorPrefix);
        return { ok: false, error };
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [ask, toast],
  );
  return { run, busy };
}

/** A button that never acts on the first click: a dialog states what will happen, and only "yes" runs `onConfirm`. */
export function ConfirmAction<R = unknown>({
  label,
  icon,
  variant = 'outline',
  size = 'sm',
  disabled,
  title,
  confirm,
  onConfirm,
  onDone,
  errorPrefix,
  className,
}: {
  label: ReactNode;
  icon?: IconName;
  variant?: 'primary' | 'cta' | 'outline' | 'ghost' | 'danger' | 'good';
  size?: 'sm' | 'md' | 'lg';
  disabled?: boolean;
  title?: string;
  confirm: ConfirmSpec;
  onConfirm: (value: string) => Promise<R>;
  onDone?: (result: R) => void;
  errorPrefix?: string;
  className?: string;
}) {
  const { run, busy } = useConfirmed();
  return (
    <Btn
      variant={variant}
      size={size}
      icon={icon}
      disabled={disabled}
      busy={busy}
      title={title}
      className={className}
      onClick={async () => {
        const r = await run(confirm, onConfirm, { errorPrefix });
        if (r.ok) onDone?.(r.value);
      }}
    >
      {label}
    </Btn>
  );
}

/* ================================================================== long-running operations */

export type OpPhase = 'queued' | 'running' | 'done' | 'failed';
const PHASE_TAG: Record<OpPhase, { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'warn' },
  running: { label: 'Running', tone: 'warn' },
  done: { label: 'Completed', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' },
};
export const fmtClock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** A long operation, tracked until it settles: polls `fetcher`, shows queued → running → completed/failed with the elapsed time and the id. */
export function OpState<T>({
  title,
  id,
  fetcher,
  phase,
  body,
  startedAt,
  durationMs,
  pollMs = 1500,
  traceId,
  onSettled,
  onDismiss,
  tag,
}: {
  title: ReactNode;
  /** operation or run id (the polling key) */
  id: string;
  fetcher: (signal: AbortSignal) => Promise<T>;
  phase: (d: T) => OpPhase;
  /** what to show for the current phase; `d` is undefined until the first answer */
  body: (d: T | undefined, phase: OpPhase) => ReactNode;
  /** when the operation was asked for (client clock is fine); defaults to "when this tracker appeared" */
  startedAt?: number;
  durationMs?: (d: T) => number | null | undefined;
  pollMs?: number;
  traceId?: string | null;
  onSettled?: (d: T) => void;
  onDismiss?: () => void;
  /** replace the status word of the header (e.g. "Refused" for a run that was rejected, which is not a malfunction) */
  tag?: (d: T | undefined, phase: OpPhase) => { label: string; tone?: Tone } | undefined;
}) {
  const q = useQuery<T>(fetcher, [id], { pollMs: (d) => (d && (phase(d) === 'done' || phase(d) === 'failed') ? null : pollMs) });
  const ph: OpPhase = q.data !== undefined ? phase(q.data) : 'queued';
  const settled = ph === 'done' || ph === 'failed';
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
  const dur = q.data !== undefined && settled ? durationMs?.(q.data) : undefined;
  const tagged = tag?.(q.data, ph) ?? PHASE_TAG[ph];
  return (
    <section className="kit-op" data-phase={ph} aria-label={typeof title === 'string' ? title : 'Operation'}>
      <span className="sr-only" role="status" aria-live="polite">
        {typeof title === 'string' ? title : 'Operation'}: {tagged.label}
      </span>
      <header>
        <StatusTag status={tagged.label} tone={tagged.tone} />
        <h4>{title}</h4>
        <ShortId id={id} n={8} label="operation id" />
        <span className="grow" />
        <span className="kit-op-elapsed">{dur !== undefined && dur !== null ? `took ${fmtDur(dur / 1000)}` : !settled ? `running for ${fmtDur(Math.max(0, now - t0.current) / 1000)}` : ''}</span>
        {onDismiss && settled ? (
          <button type="button" className="kit-iconbtn" onClick={onDismiss} aria-label="Dismiss this result">
            <Icon name="x" size={15} />
          </button>
        ) : null}
      </header>
      <div className="kit-op-body">
        {q.data === undefined && q.error ? <PanelError error={q.error} onRetry={() => void q.reload()} title="We could not read the state of this operation" /> : body(q.data, ph)}
        {q.data !== undefined && q.error ? <p className="muted small" style={{ margin: '8px 0 0' }}>Reconnecting; showing the last state we read.</p> : null}
      </div>
      {traceId ? (
        <footer>
          <TraceLine traceId={traceId} />
        </footer>
      ) : null}
    </section>
  );
}
