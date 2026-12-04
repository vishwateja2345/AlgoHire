import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError } from '../../lib/api';
import { asArray } from '../../lib/extract';
import { useApi, useDocTitle } from '../../lib/hooks';
import { ROLE_LABEL, homeFor } from '../../lib/reference';
import { useSession } from '../../lib/session';
import { Alert, Btn, Field, Tabs } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { HELPLINE, PageHead } from '../../ui/shell';
import { DEFAULT_DEMOS, safeNext } from './authkit';
import type { DemoAccount } from './authkit';
import './auth.css';

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 429) return 'Too many attempts. Please wait a minute and try again.';
    if (e.status === 401) return 'That email and password do not match.';
    if (e.status === 0) return e.message;
    return e.message;
  }
  return e instanceof Error ? e.message : 'Sign-in failed.';
}

const GROUPS: Array<{ title: string; match: (a: DemoAccount) => boolean }> = [
  { title: 'Candidate', match: (a) => a.role === 'candidate' },
  { title: 'Officials’ desks', match: (a) => !['candidate', 'department', 'hub', 'centre', 'service'].includes(a.role) },
  { title: 'Recruiting departments', match: (a) => a.role === 'department' },
];

function DemoPanel({ onPick, busyEmail }: { onPick: (a: DemoAccount) => void; busyEmail: string | null }) {
  const q = useApi<unknown>('/api/v1/auth/demo-accounts', { anonymous: true });
  const list = useMemo(() => {
    const got = asArray<DemoAccount>(q.data, 'accounts').filter((a) => a && typeof a.email === 'string' && typeof a.password === 'string');
    return got.length ? got : DEFAULT_DEMOS;
  }, [q.data]);
  return (
    <aside className="auth-card demo" aria-labelledby="demo-h">
      <header>
        <h2 id="demo-h">
          <Icon name="users" size={18} /> Demo logins
        </h2>
        <p>
          This is a demonstration environment: every account below is fictional and anyone may sign in with it. Each opens the desk of its role.
        </p>
      </header>
      {GROUPS.map((g) => {
        const rows = list.filter(g.match);
        return rows.length ? (
          <section key={g.title} aria-label={g.title}>
            <h3>{g.title}</h3>
            <ul>
              {rows.map((a) => (
                <li key={a.email}>
                  <div className="who">
                    <b>{ROLE_LABEL[a.role] ?? a.role}</b>
                    {a.note ? <span>{a.note}</span> : null}
                    <code>
                      {a.email} <span aria-hidden="true">/</span> {a.password}
                    </code>
                  </div>
                  <Btn size="sm" variant="outline" busy={busyEmail === a.email} disabled={!!busyEmail && busyEmail !== a.email} onClick={() => onPick(a)} aria-label={`Sign in as ${ROLE_LABEL[a.role] ?? a.role}, ${a.email}`}>
                    Sign in as
                  </Btn>
                </li>
              ))}
            </ul>
          </section>
        ) : null;
      })}
    </aside>
  );
}

export default function Login() {
  useDocTitle('Login');
  const { login, session, expired, logout } = useSession();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const next = safeNext(sp.get('next'));
  const tab = sp.get('as') === 'staff' ? 'staff' : 'candidate';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyEmail, setBusyEmail] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => setError(null), [tab]);

  const enter = async (em: string, pw: string, demo: boolean) => {
    setError(null);
    if (demo) setBusyEmail(em);
    else setBusy(true);
    try {
      const s = await login(em, pw);
      nav(next ?? homeFor(s.role), { replace: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setBusyEmail(null);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (email && password) void enter(email, password, false);
  };
  const setTab = (t: 'candidate' | 'staff') => {
    const n = new URLSearchParams(sp);
    if (t === 'staff') n.set('as', 'staff');
    else n.delete('as');
    setSp(n, { replace: true });
  };

  return (
    <>
      <PageHead title="Login" crumbs={[{ label: 'Login' }]} lede="Candidates sign in to the application, fee, admit card and result pages. Officials sign in to their desk." />
      <div className="wrap auth-page">
        <div className="auth-grid">
          <section className="auth-card" aria-labelledby="login-h">
            <Tabs
              label="Who is signing in"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'candidate', label: 'Candidate' },
                { id: 'staff', label: 'Officials' },
              ]}
            />
            <div className="auth-body" role="tabpanel" aria-label={tab === 'staff' ? 'Officials’ login' : 'Candidate login'}>
              <h2 id="login-h">{tab === 'staff' ? 'Officials’ login' : 'Candidate login'}</h2>
              <p className="muted">
                {tab === 'staff'
                  ? 'Use the official email issued to you by the Board. Your role decides which desk opens: allocation, finance, scanning, answer keys, results, helpdesk, or a department’s selection feed.'
                  : 'Use the email address and password you registered with. You register once; your profile is reused for every examination.'}
              </p>

              {expired ? (
                <Alert tone="warn" title="Your session ended">
                  Sign in again to carry on where you were.
                </Alert>
              ) : null}
              {session ? (
                <Alert tone="info" title={`You are signed in as ${session.name ?? 'a user'}`}>
                  <span>{ROLE_LABEL[session.role] ?? session.role}</span>
                  <div className="row" style={{ marginTop: 8 }}>
                    <Btn size="sm" onClick={() => nav(next ?? homeFor(session.role))}>
                      Continue
                    </Btn>
                    <Btn size="sm" variant="outline" onClick={logout}>
                      Sign out
                    </Btn>
                  </div>
                </Alert>
              ) : null}

              <form className="form" onSubmit={submit} noValidate>
                <Field label={tab === 'staff' ? 'Official email address' : 'Email address'}>
                  <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoCapitalize="off" spellCheck={false} />
                </Field>
                <Field label="Password">
                  {(id) => (
                    <div className="pw">
                      <input id={id} type={show ? 'text' : 'password'} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
                      <button type="button" className="pw-toggle" aria-pressed={show} onClick={() => setShow((s) => !s)}>
                        {show ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  )}
                </Field>
                {error ? (
                  <Alert tone="bad" title="Sign-in failed">
                    {errorText(error)}
                    {error instanceof ApiError && error.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem' }}>Reference {error.traceId}</span> : null}
                  </Alert>
                ) : null}
                <Btn type="submit" size="lg" block busy={busy} disabled={!email || !password} iconRight="arrow-right">
                  Login
                </Btn>
              </form>

              <p className="small auth-alt">
                {tab === 'staff' ? (
                  <>
                    Officials’ accounts are created by the Board’s administrator. Candidate? <Link to="/login">Candidate login</Link>
                  </>
                ) : (
                  <>
                    New here? <Link to="/register">Register</Link>. It takes a minute and you do it once.
                  </>
                )}
              </p>
              <p className="muted small">Trouble signing in? Helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.</p>
            </div>
          </section>

          <DemoPanel busyEmail={busyEmail} onPick={(a) => void enter(a.email, a.password, true)} />
        </div>
      </div>
    </>
  );
}
