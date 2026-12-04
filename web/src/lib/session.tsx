import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { UNAUTHORISED_EVENT, api, clearToken, decodeSession, getToken, setToken } from './api';
import type { Session } from './api';

interface LoginUser {
  id: string;
  role: string;
  name?: string;
}

interface SessionCtx {
  session: Session | null;
  /** true once we noticed that a stored token expired or was refused */
  expired: boolean;
  login: (email: string, password: string) => Promise<Session>;
  register: (b: { name: string; email: string; phone: string; password: string }) => Promise<Session>;
  /** sign in with a token we already hold (demo accounts, registration) */
  adopt: (token: string) => Session | null;
  logout: () => void;
}

const Ctx = createContext<SessionCtx | null>(null);

function initial(): { session: Session | null; expired: boolean } {
  const t = getToken();
  const s = decodeSession(t);
  if (t && !s) {
    clearToken();
    return { session: null, expired: true };
  }
  return { session: s, expired: false };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initial);

  const adopt = useCallback((token: string): Session | null => {
    const s = decodeSession(token);
    if (!s) return null;
    setToken(token);
    setState({ session: s, expired: false });
    return s;
  }, []);

  const login = useCallback(
    async (email: string, password: string): Promise<Session> => {
      const r = await api<{ token: string; user?: LoginUser }>('/api/v1/auth/login', { body: { email: email.trim(), password }, anonymous: true });
      const s = adopt(r.token);
      if (!s) throw new Error('The server sent a token we could not read.');
      return s;
    },
    [adopt],
  );

  const register = useCallback(
    async (b: { name: string; email: string; phone: string; password: string }): Promise<Session> => {
      const r = await api<{ token: string }>('/api/v1/auth/register', { body: { ...b, email: b.email.trim() }, anonymous: true });
      const s = adopt(r.token);
      if (!s) throw new Error('The server sent a token we could not read.');
      return s;
    },
    [adopt],
  );

  const logout = useCallback(() => {
    clearToken();
    setState({ session: null, expired: false });
  }, []);

  useEffect(() => {
    const onRefused = () => {
      clearToken();
      setState({ session: null, expired: true });
    };
    window.addEventListener(UNAUTHORISED_EVENT, onRefused);
    return () => window.removeEventListener(UNAUTHORISED_EVENT, onRefused);
  }, []);

  // a token that runs out while the tab is open
  useEffect(() => {
    if (!state.session) return;
    const ms = state.session.exp * 1000 - Date.now();
    const id = window.setTimeout(() => {
      clearToken();
      setState({ session: null, expired: true });
    }, Math.min(Math.max(ms, 0), 2 ** 31 - 1));
    return () => window.clearTimeout(id);
  }, [state.session]);

  const value = useMemo<SessionCtx>(() => ({ session: state.session, expired: state.expired, login, register, adopt, logout }), [state, login, register, adopt, logout]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useSession outside SessionProvider');
  return c;
}
