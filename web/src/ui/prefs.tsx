import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export type Size = 'sm' | 'md' | 'lg' | 'xl';
export type Contrast = 'normal' | 'high';

interface Prefs {
  size: Size;
  contrast: Contrast;
  setSize: (s: Size) => void;
  setContrast: (c: Contrast) => void;
}

const KEY = 'ph.prefs';
const Ctx = createContext<Prefs | null>(null);

function read(): { size: Size; contrast: Contrast } {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<{ size: Size; contrast: Contrast }>;
    return {
      size: raw.size && ['sm', 'md', 'lg', 'xl'].includes(raw.size) ? raw.size : 'md',
      contrast: raw.contrast === 'high' ? 'high' : 'normal',
    };
  } catch {
    return { size: 'md', contrast: 'normal' };
  }
}

/** Text size and high-contrast mode, remembered per browser (the accessibility controls every public portal is expected to have). */
export function PrefsProvider({ children }: { children: ReactNode }) {
  const [p, setP] = useState(read);

  useEffect(() => {
    const el = document.documentElement;
    el.dataset.size = p.size;
    el.dataset.contrast = p.contrast;
    try {
      localStorage.setItem(KEY, JSON.stringify(p));
    } catch {
      /* private mode: preferences simply do not persist */
    }
  }, [p]);

  const setSize = useCallback((size: Size) => setP((x) => ({ ...x, size })), []);
  const setContrast = useCallback((contrast: Contrast) => setP((x) => ({ ...x, contrast })), []);
  const value = useMemo<Prefs>(() => ({ ...p, setSize, setContrast }), [p, setSize, setContrast]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePrefs(): Prefs {
  const c = useContext(Ctx);
  if (!c) throw new Error('usePrefs outside PrefsProvider');
  return c;
}
