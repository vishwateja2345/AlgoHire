import { cloneElement, isValidElement, useId, useState } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { LinkProps } from 'react-router-dom';
import { ApiError } from '../lib/api';
import type { Query } from '../lib/hooks';
import { Icon } from './Icon';
import type { IconName } from './Icon';

/* ------------------------------------------------------------------ buttons */
type BtnVariant = 'primary' | 'cta' | 'outline' | 'ghost' | 'danger' | 'good' | 'light';
interface BtnProps {
  variant?: BtnVariant;
  size?: 'sm' | 'md' | 'lg';
  block?: boolean;
  busy?: boolean;
  icon?: IconName;
  iconRight?: IconName;
  children?: ReactNode;
}
const btnClass = (v: BtnVariant, size: string, block?: boolean): string => ['btn', v === 'primary' ? '' : v, size === 'md' ? '' : size, block ? 'block' : ''].filter(Boolean).join(' ');

export function Btn({ variant = 'primary', size = 'md', block, busy, icon, iconRight, children, className, disabled, ...rest }: BtnProps & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button {...rest} type={rest.type ?? 'button'} className={`${btnClass(variant, size, block)} ${className ?? ''}`} disabled={disabled || busy} data-busy={busy ? 'true' : undefined}>
      {icon ? <Icon name={icon} size={size === 'sm' ? 15 : 17} /> : null}
      {children}
      {iconRight ? <Icon name={iconRight} size={size === 'sm' ? 15 : 17} /> : null}
    </button>
  );
}

export function LinkBtn({ variant = 'primary', size = 'md', block, icon, iconRight, children, className, ...rest }: BtnProps & LinkProps) {
  return (
    <Link {...rest} className={`${btnClass(variant, size, block)} ${className ?? ''}`}>
      {icon ? <Icon name={icon} size={size === 'sm' ? 15 : 17} /> : null}
      {children}
      {iconRight ? <Icon name={iconRight} size={size === 'sm' ? 15 : 17} /> : null}
    </Link>
  );
}

/* ------------------------------------------------------------------ forms */
export function Field({ label, hint, error, required, className, children }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; required?: boolean; className?: string; children: ReactNode | ((id: string) => ReactNode) }) {
  const id = useId();
  return (
    <div className={`field ${error ? 'invalid' : ''} ${className ?? ''}`}>
      <label htmlFor={id}>
        {label}
        {required ? <span className="req" aria-hidden="true">*</span> : null}
      </label>
      {typeof children === 'function' ? children(id) : isValidElement<{ id?: string }>(children) && !children.props.id ? cloneElement(children, { id }) : children}
      {error ? (
        <span className="error" role="alert">
          <Icon name="alert-circle" size={14} />
          {error}
        </span>
      ) : hint ? (
        <span className="hint">{hint}</span>
      ) : null}
    </div>
  );
}
/* ------------------------------------------------------------------ feedback */
const ALERT_ICON: Record<string, IconName> = { info: 'info', ok: 'check-circle', warn: 'alert', bad: 'alert-circle' };
export function Alert({ tone = 'info', title, icon, children, className, role }: { tone?: 'info' | 'ok' | 'warn' | 'bad'; title?: ReactNode; icon?: IconName; children?: ReactNode; className?: string; role?: string }) {
  return (
    <div className={`alert ${tone === 'info' ? '' : tone} ${className ?? ''}`} role={role ?? (tone === 'bad' ? 'alert' : undefined)}>
      <Icon name={icon ?? ALERT_ICON[tone]} size={20} />
      <div className="grow">
        {title ? <b>{title}</b> : null}
        {title && children ? <div style={{ marginTop: 2 }}>{children}</div> : children}
      </div>
    </div>
  );
}

export function Badge({ tone, children, icon }: { tone?: 'ok' | 'bad' | 'warn' | 'info' | 'solid' | 'sun'; children: ReactNode; icon?: IconName }) {
  return (
    <span className={`badge ${tone ?? ''}`}>
      {icon ? <Icon name={icon} size={12} /> : null}
      {children}
    </span>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="row" role="status" style={{ gap: 10 }}>
      <span className="spinner" />
      {label ? <span className="muted">{label}</span> : <span className="sr-only">Loading</span>}
    </span>
  );
}

export function Skeleton({ lines = 3, h = 16 }: { lines?: number; h?: number }) {
  return (
    <div className="stack-sm" aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skel" style={{ height: h, width: i === lines - 1 && lines > 1 ? '62%' : '100%' }} />
      ))}
    </div>
  );
}

export function Empty({ icon = 'inbox', title, children }: { icon?: IconName; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={38} stroke={1.4} />
      <h4>{title}</h4>
      {children ? <div>{children}</div> : null}
    </div>
  );
}

/** What went wrong, in words, plus the trace id a helpdesk can look up. */
export function ErrorNote({ error, onRetry, title = 'We could not load this' }: { error: unknown; onRetry?: () => void; title?: string }) {
  const e = error instanceof ApiError ? error : null;
  const msg = e ? e.message : error instanceof Error ? error.message : String(error ?? '');
  return (
    <Alert tone="bad" title={title}>
      <span>{msg || 'Something went wrong.'}</span>
      {e?.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem', marginTop: 2 }}>Reference {e.traceId}</span> : null}
      {onRetry ? (
        <div style={{ marginTop: 8 }}>
          <Btn size="sm" variant="outline" icon="refresh" onClick={onRetry}>
            Try again
          </Btn>
        </div>
      ) : null}
    </Alert>
  );
}

/** Loading, error and data states of one query, kept consistent across the app. */
export function Async<T>({ q, children, skeleton, empty }: { q: Query<T>; children: (d: T) => ReactNode; skeleton?: ReactNode; empty?: (d: T) => boolean }) {
  if (q.data === undefined) {
    if (q.error) return <ErrorNote error={q.error} onRetry={() => void q.reload()} />;
    return <>{skeleton ?? <Skeleton lines={4} h={18} />}</>;
  }
  return (
    <>
      {q.error ? (
        <Alert tone="warn" icon="wifi" className="reconnect">
          Showing the last good data; we are reconnecting.
        </Alert>
      ) : null}
      {empty?.(q.data) ? <Empty title="Nothing here yet" /> : children(q.data)}
    </>
  );
}

/* ------------------------------------------------------------------ data display */
export function Panel({ title, icon, actions, children, className, dense, foot }: { title?: ReactNode; icon?: IconName; actions?: ReactNode; children: ReactNode; className?: string; dense?: boolean; foot?: ReactNode }) {
  return (
    <section className={`panel ${dense ? 'dense' : ''} ${className ?? ''}`}>
      {title ? (
        <header>
          <h3>
            {icon ? <Icon name={icon} size={18} /> : null}
            {title}
          </h3>
          {actions ? <div className="row">{actions}</div> : null}
        </header>
      ) : null}
      <div className="body">{children}</div>
      {foot ? <div className="card-foot">{foot}</div> : null}
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: 'sun' | 'ok' | 'bad' }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <span className="k">{label}</span>
      <span className="v">{value}</span>
      {sub ? <span className="s">{sub}</span> : null}
    </div>
  );
}

export function KV({ items, table }: { items: Array<[ReactNode, ReactNode]>; table?: boolean }) {
  return (
    <dl className={`kv ${table ? 'table' : ''}`}>
      {items.map(([k, v], i) => (
        <div key={i} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Meter({ value, tone, label }: { value: number; tone?: 'ok' | 'sun'; label?: string }) {
  const v = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div className={`meter ${tone ?? ''}`} role="progressbar" aria-valuenow={v} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <i style={{ width: `${v}%` }} />
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: Array<{ id: T; label: ReactNode; count?: number }>; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((t) => (
        <button key={t.id} role="tab" type="button" aria-selected={t.id === value} onClick={() => onChange(t.id)}>
          {t.label}
          {t.count !== undefined ? <span className="count">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Accordion({ items }: { items: Array<{ q: ReactNode; a: ReactNode; open?: boolean }> }) {
  return (
    <div className="acc">
      {items.map((it, i) => (
        <details key={i} open={it.open}>
          <summary>{it.q}</summary>
          <div className="a">{it.a}</div>
        </details>
      ))}
    </div>
  );
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/** Stacked day/month/year badge, as on every board's notice list. */
export function DateBadge({ iso, tone }: { iso: string | number | Date; tone?: 'blue' | 'sun' }) {
  const d = new Date(iso);
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  return (
    <div className={`datebadge ${tone ?? ''}`} aria-label={d.toDateString()}>
      <span className="mo">{MONTHS[ist.getUTCMonth()]}</span>
      <span className="dy">{String(ist.getUTCDate()).padStart(2, '0')}</span>
      <span className="yr">{ist.getUTCFullYear()}</span>
    </div>
  );
}

export function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <ol className="stepper">
      {steps.map((s, i) => (
        <li key={s} className={i < current ? 'done' : i === current ? 'now' : ''} aria-current={i === current ? 'step' : undefined}>
          {s}
        </li>
      ))}
    </ol>
  );
}

export interface TimelineItem {
  when?: ReactNode;
  what: ReactNode;
  more?: ReactNode;
  state?: 'done' | 'now' | 'bad' | '';
  icon?: IconName;
}
export function Timeline({ items }: { items: TimelineItem[] }) {
  return (
    <ol className="tl">
      {items.map((it, i) => (
        <li key={i} className={it.state ?? ''}>
          <span className="node">{it.icon ? <Icon name={it.icon} size={14} /> : it.state === 'done' ? <Icon name="check" size={14} stroke={2.4} /> : null}</span>
          {it.when ? <div className="when">{it.when}</div> : null}
          <div className="what">{it.what}</div>
          {it.more ? <div className="more">{it.more}</div> : null}
        </li>
      ))}
    </ol>
  );
}

/** A section heading with the board's saffron tab; `te` is the Telugu form. */
export function SectionTitle({ children, te, id, action }: { children: ReactNode; te?: string; id?: string; action?: ReactNode }) {
  return (
    <div className="divider-title" id={id}>
      <h2>{children}</h2>
      {te ? <span className="te">{te}</span> : null}
      {action ? <span style={{ order: 3 }}>{action}</span> : null}
    </div>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Btn
      size="sm"
      variant="ghost"
      icon={done ? 'check' : 'copy'}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 1600);
        });
      }}
    >
      {done ? 'Copied' : label}
    </Btn>
  );
}
