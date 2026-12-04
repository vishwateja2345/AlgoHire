/* Small, plain building blocks of the System status page. Status is text: red for a failure, amber for a warning, never green. */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CopyButton } from '../../../ui/comp';
import { describeError } from '../../../lib/errors';
import { labelOf, useTechnicalNames } from '../../../lib/labels';
import type { Level } from './attention';

export const levelClass = (l: Level | undefined): string => (l === 'bad' ? 'ctl-bad' : l === 'warn' ? 'ctl-warn' : '');

/** A plain-language name; with "Show technical names" on, the platform's own name follows it as muted text. */
export function Named({ kind, id }: { kind: 'service' | 'queue' | 'event' | 'status'; id: string }) {
  const [tech] = useTechnicalNames();
  return (
    <>
      {labelOf(kind, id)}
      {tech ? <span className="ctl-tech">{id}</span> : null}
    </>
  );
}

/** A bordered note: neutral, and only its first line turns red or amber when something has failed or needs care. */
export function Note({ level, title, children }: { level?: Level; title?: ReactNode; children?: ReactNode }) {
  return (
    <div className="ctl-note" role={level === 'bad' ? 'alert' : 'status'}>
      {title ? <p className={`t ${levelClass(level)}`}>{title}</p> : null}
      {children}
    </div>
  );
}

/** One panel failing says so (message and reference) and offers a retry; the rest of the page carries on. */
export function Problem({ error, what, onRetry }: { error: unknown; what: string; onRetry?: () => void }) {
  const e = error as { message?: string; traceId?: string } | null;
  return (
    <Note level="bad" title={`${what} could not be read.`}>
      <p>
        {describeError(error).text}
        {e?.traceId ? <span className="muted"> Reference {e.traceId}</span> : null}
      </p>
      {onRetry ? (
        <button type="button" className="btn sm outline" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </Note>
  );
}

export const Stale = () => <p className="muted small">Showing the last figures received; reconnecting.</p>;

/** the sentence that answers a request this page sent; a refusal also carries its reference */
export function Answer({ r, ok }: { r: { ok: boolean; status: number; traceId?: string; error?: { message: string } } | null; ok: string }) {
  if (!r) return null;
  return r.ok ? (
    <p className="ctl-answer" role="status">
      {ok}
    </p>
  ) : (
    <p className="ctl-answer ctl-bad" role="alert">
      {r.error?.message || 'The request failed.'} <span className="muted">Reference {r.traceId ?? `HTTP ${r.status || 'no answer'}`}</span>
    </p>
  );
}

export function Check({ checked, onChange, children, disabled }: { checked: boolean; onChange: (b: boolean) => void; children: ReactNode; disabled?: boolean }) {
  return (
    <label className="ctl-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /> {children}
    </label>
  );
}

/** a number you can nudge: − [ 1,000 ] + unit */
export function Stepper({ value, onChange, min = 0, max = 1e9, step = 1, unit, label, disabled, id }: { value: number; onChange: (n: number) => void; min?: number; max?: number; step?: number; unit?: string; label: string; disabled?: boolean; id?: string }) {
  const set = (n: number) => onChange(Math.min(max, Math.max(min, Math.round((Number.isFinite(n) ? n : min) * 1000) / 1000)));
  return (
    <span className="ctl-step" role="group" aria-label={label}>
      <button type="button" aria-label={`Less: ${label}`} disabled={disabled || value <= min} onClick={() => set(value - step)}>
        −
      </button>
      <input id={id} type="number" inputMode="decimal" value={Number.isFinite(value) ? value : ''} min={min} max={max} step={step} disabled={disabled} aria-label={label} onChange={(e) => set(Number(e.target.value))} />
      <button type="button" aria-label={`More: ${label}`} disabled={disabled || value >= max} onClick={() => set(value + step)}>
        +
      </button>
      {unit ? <span className="muted">{unit}</span> : null}
    </span>
  );
}

export function Json({ value, label }: { value: unknown; label: string }) {
  let text: string;
  try {
    text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value));
  } catch {
    text = String(value);
  }
  return (
    <pre className="ctl-json" tabIndex={0} aria-label={label}>
      {text}
    </pre>
  );
}

/** a command to paste into a terminal */
export function Cmd({ text }: { text: string }) {
  return (
    <div className="ctl-cmd">
      <code>{text}</code>
      <CopyButton text={text} />
    </div>
  );
}

export interface MenuItem {
  key: string;
  label: string;
  hint: string;
  disabled?: boolean;
  run: () => void;
}

/** A small menu of actions. It is drawn on the page, not inside the table, so a scrolling table never clips it. */
export function Menu({ label, items, busy }: { label: string; items: MenuItem[]; busy?: boolean }) {
  const [at, setAt] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const close = () => setAt(null);
  useEffect(() => {
    if (!at) return;
    first.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
        button.current?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const all = [...(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        if (!all.length) return;
        e.preventDefault();
        const i = all.indexOf(document.activeElement as HTMLButtonElement);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        all[i < 0 ? (step > 0 ? 0 : all.length - 1) : (i + step + all.length) % all.length]?.focus();
      }
    };
    // a page that scrolls under the menu would leave it hanging in the wrong place; the menu's own scrolling is fine
    const away = (e: Event) => {
      if (!(e.target instanceof Node && list.current?.contains(e.target))) close();
    };
    window.addEventListener('keydown', key);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', away, true);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', away, true);
    };
  }, [at]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn sm outline"
        aria-haspopup="menu"
        aria-expanded={!!at}
        disabled={busy}
        onClick={() => {
          const r = button.current!.getBoundingClientRect();
          const right = window.innerWidth - r.right;
          // open upwards when the button sits low on the screen, so the whole menu can be reached without scrolling
          const room = window.innerHeight - r.bottom;
          setAt(at ? null : room >= 320 || room >= r.top ? { right, top: r.bottom + 4 } : { right, bottom: window.innerHeight - r.top + 4 });
        }}
      >
        {label}
      </button>
      {at
        ? createPortal(
            <>
              <div className="ctl-scrim" onClick={close} />
              <ul ref={list} className="ctl-menu" role="menu" style={{ right: at.right, top: at.top, bottom: at.bottom }}>
                {items.map((i, n) => (
                  <li key={i.key} role="none">
                    <button
                      ref={n === 0 ? first : undefined}
                      type="button"
                      role="menuitem"
                      disabled={i.disabled}
                      onClick={() => {
                        close();
                        i.run();
                      }}
                    >
                      <b>{i.label}</b>
                      <span>{i.hint}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
