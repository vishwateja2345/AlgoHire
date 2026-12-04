import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Btn, Field } from './comp';

/** A modal built on the native <dialog>: focus is trapped, Escape closes, and the page behind is inert. */
export function Dialog({ open, onClose, title, children, actions, wide, tone }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; actions?: ReactNode; wide?: boolean; tone?: 'danger' }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // the browser focuses the first control (the close button); a dialog that asks something should put the cursor where the answer goes
      d.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={`dialog ${wide ? 'wide' : ''} ${tone ?? ''}`}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open ? (
        <div className="dialog-in">
          <header>
            <h3 id={titleId}>{title}</h3>
            <button type="button" className="dialog-x" aria-label="Close" onClick={onClose}>×</button>
          </header>
          <div className="dialog-body">{children}</div>
          {actions ? <footer>{actions}</footer> : null}
        </div>
      ) : null}
    </dialog>
  );
}

/** Drawer-style variant: same element, anchored to the right edge (DLQ peek, review details). */
export function Drawer({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  return (
    <Dialog open={open} onClose={onClose} title={title} wide>
      {children}
    </Dialog>
  );
}

export interface AskOptions {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger';
  /** ask for a typed reason */
  input?: { label: string; placeholder?: string; required?: boolean; multiline?: boolean; initial?: string; hint?: string };
}
export interface AskResult {
  ok: boolean;
  value: string;
}

const Ctx = createContext<((o: AskOptions) => Promise<AskResult>) | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ o: AskOptions; resolve: (r: AskResult) => void } | null>(null);
  const [value, setValue] = useState('');

  const ask = useCallback(
    (o: AskOptions) =>
      new Promise<AskResult>((resolve) => {
        setValue(o.input?.initial ?? '');
        setState({ o, resolve });
      }),
    [],
  );
  const finish = (ok: boolean) => {
    if (!state) return;
    state.resolve({ ok, value: value.trim() });
    setState(null);
  };
  const needs = !!state?.o.input?.required && value.trim().length === 0;

  return (
    <Ctx.Provider value={ask}>
      {children}
      <Dialog
        open={!!state}
        onClose={() => finish(false)}
        title={state?.o.title ?? ''}
        tone={state?.o.tone}
        actions={
          <>
            <Btn variant="ghost" onClick={() => finish(false)}>{state?.o.cancelLabel ?? 'Cancel'}</Btn>
            <Btn variant={state?.o.tone === 'danger' ? 'danger' : 'primary'} disabled={needs} onClick={() => finish(true)} data-autofocus="true">
              {state?.o.confirmLabel ?? 'Confirm'}
            </Btn>
          </>
        }
      >
        {state?.o.body ? <div className="dialog-text">{state.o.body}</div> : null}
        {state?.o.input ? (
          <Field label={state.o.input.label} hint={state.o.input.hint}>
            {state.o.input.multiline ? (
              <textarea value={value} placeholder={state.o.input.placeholder} onChange={(e) => setValue(e.target.value)} data-autofocus="true" />
            ) : (
              <input value={value} placeholder={state.o.input.placeholder} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !needs && finish(true)} data-autofocus="true" />
            )}
          </Field>
        ) : null}
      </Dialog>
    </Ctx.Provider>
  );
}

/** `const ask = useAsk(); if ((await ask({ title: 'Kill payments?', tone: 'danger' })).ok) …` */
export function useAsk(): (o: AskOptions) => Promise<AskResult> {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAsk outside ConfirmProvider');
  return useMemo(() => c, [c]);
}
