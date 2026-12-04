import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from './api';
import { describeError } from './errors';
import { isStaff } from './reference';
import { useSession } from './session';

type Tone = 'ok' | 'info' | 'bad';
interface ToastItem {
  id: number;
  tone: Tone;
  text: string;
  traceId?: string;
}

interface ToastApi {
  ok: (text: string) => void;
  info: (text: string) => void;
  /** show an API/other error: its message and, when the server gave one, the trace id */
  error: (e: unknown, prefix?: string) => void;
}

const Ctx = createContext<ToastApi | null>(null);

/** What to tell a person about a failure: a plain sentence, never the server's or the driver's own wording. */
export function messageOf(e: unknown): string {
  return describeError(e).text;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const { session } = useSession();
  const staff = isStaff(session?.role);

  const push = useCallback((tone: Tone, text: string, traceId?: string) => {
    const id = ++seq.current;
    setItems((xs) => [...xs.slice(-3), { id, tone, text, traceId }]);
    window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), tone === 'bad' ? 12000 : 5000);
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      ok: (t) => push('ok', t),
      info: (t) => push('info', t),
      error: (e, prefix) => push('bad', `${prefix ? `${prefix}: ` : ''}${messageOf(e)}`, e instanceof ApiError ? e.traceId : undefined),
    }),
    [push],
  );

  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toast-host" aria-live="polite" aria-atomic="false">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.tone === 'bad' ? 'bad' : t.tone === 'ok' ? 'ok' : ''}`} role={t.tone === 'bad' ? 'alert' : 'status'}>
            <span>{t.text}</span>
            {t.traceId ? (
              <span className="toast-trace">
                trace <code>{t.traceId}</code>{' '}
                {staff ? (
                  <Link to={`/console?trace=${encodeURIComponent(t.traceId)}#trace`} onClick={() => setItems((xs) => xs.filter((x) => x.id !== t.id))}>
                    open
                  </Link>
                ) : (
                  <button type="button" onClick={() => void navigator.clipboard?.writeText(t.traceId!)}>
                    copy
                  </button>
                )}
              </span>
            ) : null}
            <button type="button" className="toast-x" aria-label="Dismiss" onClick={() => setItems((xs) => xs.filter((x) => x.id !== t.id))}>
              ×
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useToast(): ToastApi {
  const c = useContext(Ctx);
  if (!c) throw new Error('useToast outside ToastProvider');
  return c;
}
