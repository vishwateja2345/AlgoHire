/* Small building blocks shared by the control-room panels. Status is always a glyph AND a word, never colour alone. */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { CopyButton } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import type { IconName } from '../../../ui/Icon';
import type { OpsResult } from './data';

export type Tone = 'ok' | 'bad' | 'warn' | 'work' | 'idle';

/** an OMR-style bubble: filled = holding, ring = nothing yet, ring with a cross = failed, ring with a dash = cannot confirm */
export function Glyph({ tone, size = 14 }: { tone: Tone; size?: number }) {
  const c = size / 2;
  const r = size / 2 - 1.3;
  const common = { width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true, focusable: false, className: 'ctl-glyph' } as const;
  const ring = <circle cx={c} cy={c} r={r} fill="none" stroke="currentColor" strokeWidth="1.6" />;
  const k = size * 0.22;
  switch (tone) {
    case 'ok':
      return (
        <svg {...common}>
          <circle cx={c} cy={c} r={r + 0.4} fill="currentColor" />
        </svg>
      );
    case 'bad':
      return (
        <svg {...common}>
          {ring}
          <path d={`M${c - k} ${c - k}L${c + k} ${c + k}M${c + k} ${c - k}L${c - k} ${c + k}`} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case 'warn':
      return (
        <svg {...common}>
          {ring}
          <path d={`M${c - k * 1.2} ${c}H${c + k * 1.2}`} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'work':
      return (
        <svg {...common}>
          {ring}
          <path d={`M${c} ${c - r + 1.2}A${r - 1.2} ${r - 1.2} 0 0 0 ${c} ${c + r - 1.2}Z`} fill="currentColor" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          {ring}
        </svg>
      );
  }
}

/** a status word (an adjective, never a verb, never a button) with its bubble */
export function Tag({ tone, children, glyph = true, title }: { tone: Tone; children: ReactNode; glyph?: boolean; title?: string }) {
  return (
    <span className={`ctl-tag t-${tone}`} title={title}>
      {glyph ? <Glyph tone={tone} size={12} /> : null}
      {children}
    </span>
  );
}

export function CPanel({ id, title, icon, lede, actions, children, className, foot }: { id: string; title: ReactNode; icon?: IconName; lede?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; foot?: ReactNode }) {
  return (
    <section id={id} className={`ctl-panel ${className ?? ''}`} aria-labelledby={`${id}-h`}>
      <header className="ctl-ph">
        <div className="ctl-ph-t">
          <h2 id={`${id}-h`}>
            {icon ? <Icon name={icon} size={18} /> : null}
            {title}
          </h2>
          {lede ? <p className="ctl-lede">{lede}</p> : null}
        </div>
        {actions ? <div className="ctl-ph-a">{actions}</div> : null}
      </header>
      <div className="ctl-pb">{children}</div>
      {foot ? <footer className="ctl-pf">{foot}</footer> : null}
    </section>
  );
}

/** a number you can nudge: - [ 1,000 ] + unit */
export function Stepper({ value, onChange, min = 0, max = Number.MAX_SAFE_INTEGER, step = 1, unit, label, disabled, id }: { value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; unit?: string; label: string; disabled?: boolean; id?: string }) {
  const clamp = (n: number): number => Math.min(max, Math.max(min, Number.isFinite(n) ? n : min));
  const round = (n: number): number => Math.round(n * 1000) / 1000;
  return (
    <span className="ctl-step" role="group" aria-label={label}>
      <button type="button" aria-label={`Decrease ${label}`} disabled={disabled || value <= min} onClick={() => onChange(clamp(round(value - step)))}>
        <Icon name="minus" size={14} />
      </button>
      <input id={id} type="number" inputMode="decimal" value={Number.isFinite(value) ? value : ''} min={min} max={max === Number.MAX_SAFE_INTEGER ? undefined : max} step={step} disabled={disabled} aria-label={label} onChange={(e) => onChange(clamp(Number(e.target.value)))} />
      <button type="button" aria-label={`Increase ${label}`} disabled={disabled || value >= max} onClick={() => onChange(clamp(round(value + step)))}>
        <Icon name="plus" size={14} />
      </button>
      {unit ? <span className="ctl-unit">{unit}</span> : null}
    </span>
  );
}

export function Toggle({ checked, onChange, label, disabled, id }: { checked: boolean; onChange: (b: boolean) => void; label: string; disabled?: boolean; id?: string }) {
  return (
    <button type="button" id={id} role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className="ctl-toggle" onClick={() => onChange(!checked)}>
      <span className="k" aria-hidden="true" />
      <span className="w">{checked ? 'On' : 'Off'}</span>
    </button>
  );
}

export function JsonView({ value, maxHeight = 260, label }: { value: unknown; maxHeight?: number; label?: string }) {
  let text: string;
  try {
    text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value));
  } catch {
    text = String(value);
  }
  return (
    <pre className="ctl-json" style={{ maxHeight }} tabIndex={0} aria-label={label ?? 'JSON'}>
      {text}
    </pre>
  );
}

/** a command to paste into a terminal */
export function Cmd({ text, label = 'Copy' }: { text: string; label?: string }) {
  return (
    <div className="ctl-cmd">
      <code>{text}</code>
      <CopyButton text={text} label={label} />
    </div>
  );
}

export function FilterChips<T extends string>({ label, value, onChange, options }: { label: string; value: T; onChange: (v: T) => void; options: Array<{ id: T; label: ReactNode; count?: number }> }) {
  return (
    <div className="ctl-chips" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={o.id === value} onClick={() => onChange(o.id)}>
          {o.label}
          {o.count !== undefined ? <span className="n">{o.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** what the colours and bubbles under a table mean (a legend under the table, as on the admission portals) */
export function Legend({ items }: { items: Array<{ tone: Tone; word: string; means: string }> }) {
  return (
    <ul className="ctl-legend" aria-label="Legend">
      {items.map((i) => (
        <li key={i.word}>
          <Tag tone={i.tone}>{i.word}</Tag>
          <span>{i.means}</span>
        </li>
      ))}
    </ul>
  );
}

/** the answer to a request this console sent: status, trace id, body */
export function OpResult({ r, title }: { r: (OpsResult<unknown> & { at?: number }) | null; title?: string }) {
  const id = useId();
  if (!r) return null;
  return (
    <div className={`ctl-result ${r.ok ? 'ok' : 'bad'}`} role="status" aria-labelledby={id}>
      <div className="head" id={id}>
        <Glyph tone={r.ok ? 'ok' : 'bad'} size={13} />
        <b>{title ?? 'Answer'}</b>
        <span className="mono">HTTP {r.status || 'no answer'}</span>
        {r.traceId ? (
          <span className="mono trace">
            trace {r.traceId}
          </span>
        ) : null}
      </div>
      {r.ok ? <JsonView value={r.data} maxHeight={150} /> : <JsonView value={{ code: r.error?.code, message: r.error?.message, details: r.error?.details }} maxHeight={340} />}
    </div>
  );
}

/** an in-panel failure (one panel fails alone) */
export function PanelError({ error, onRetry, what }: { error: unknown; onRetry?: () => void; what: string }) {
  const e = error as { message?: string; traceId?: string; status?: number } | null;
  return (
    <div className="ctl-fail" role="alert">
      <Glyph tone="bad" size={16} />
      <div>
        <b>{what} could not be read.</b> {e?.message ?? 'The request failed.'}
        {e?.traceId ? <span className="mono"> Reference {e.traceId}</span> : null}
      </div>
      {onRetry ? (
        <button type="button" className="btn sm outline" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

export const plainJson = (x: unknown): string => {
  try {
    return JSON.stringify(x);
  } catch {
    return String(x);
  }
};
