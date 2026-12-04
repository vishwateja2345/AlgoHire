import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError } from '../../lib/api';
import { asArray } from '../../lib/extract';
import { useApi, useDocTitle } from '../../lib/hooks';
import { ROLE_LABEL, homeFor, landingFor } from '../../lib/reference';
import { humanise } from '../../lib/labels';
import { useSession } from '../../lib/session';
import { Alert, Btn, Field, Skeleton, Tabs } from '../../ui/comp';
import { useAsk } from '../../ui/dialog';
import { HELPLINE, PageHead } from '../../ui/shell';
import { ROLE_NOTE, safeNext } from './authkit';
import type { DemoAccount } from './authkit';
import { useMediaQuery } from './infokit';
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
  const cfg = useApi<{ demoMode?: boolean }>('/api/v1/config', { anonymous: true });
  const active = cfg.data?.demoMode === true;
  const q = useApi<unknown>(active ? '/api/v1/auth/demo-accounts' : null, { anonymous: true });
  const wide = useMediaQuery('(min-width: 921px)');
  const list = useMemo(() => asArray<DemoAccount>(q.data, 'accounts').filter((a) => a && typeof a.email === 'string' && typeof a.password === 'string'), [q.data]);
  if (!active || (q.error instanceof ApiError && q.error.status === 404)) return null;

  const intro = 'This is a demonstration: every account below is fictional and anyone may sign in with it. Each opens the desk of its role.';
  const table =
    q.error || (!q.loading && q.data && list.length === 0) ? (
      <Alert tone="warn">
        <p>Demonstration accounts are unavailable.</p>
        <Btn size="sm" variant="outline" onClick={() => void q.reload()} busy={q.refreshing}>Try again</Btn>
      </Alert>
    ) : !q.data ? (
      <div className="demo-wait">
        <Skeleton lines={5} h={16} />
      </div>
    ) : (
      <div className="table-wrap">
        <table className="demo-table">
          <caption className="sr-only">Demonstration accounts: role, email and password, and a button to sign in as that role</caption>
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Email and password</th>
              <th scope="col">
                <span className="sr-only">Sign in</span>
              </th>
            </tr>
          </thead>
          {GROUPS.map((g) => {
            const rows = list.filter(g.match);
            return rows.length ? (
              <tbody key={g.title}>
                <tr className="grp">
                  <th scope="colgroup" colSpan={3}>
                    {g.title}
                  </th>
                </tr>
                {rows.map((a) => {
                  const label = ROLE_LABEL[a.role] ?? humanise(a.role);
                  return (
                    <tr key={a.email}>
                      <th scope="row">
                        <b>{label}</b>
                        <span>{ROLE_NOTE[a.role] ?? a.note}</span>
                      </th>
                      <td className="cred">
                        <code>{a.email}</code>
                        <code>{a.password}</code>
                      </td>
                      <td className="act">
                        <Btn size="sm" variant="outline" busy={busyEmail === a.email} disabled={!!busyEmail && busyEmail !== a.email} onClick={() => onPick(a)} aria-label={`Sign in as ${label}, ${a.email}`}>
                          Sign in as
                        </Btn>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ) : null;
          })}
        </table>
      </div>
    );

  // on a phone the long list stays folded away until it is wanted
  return (
    <aside className="auth-card demo" aria-labelledby="demo-h">
      {wide ? (
        <>
          <header>
            <h2 id="demo-h">Demonstration accounts</h2>
            <p>{intro}</p>
          </header>
          {table}
        </>
      ) : (
        <details className="demo-fold">
          <summary>
            <h2 id="demo-h">Demonstration accounts</h2>
          </summary>
          <p>{intro}</p>
          {table}
        </details>
      )}
    </aside>
  );
}

export default function Login() {
  useDocTitle('Sign in');
  const { login, session, expired, logout } = useSession();
  const ask = useAsk();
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
      // a demonstration account is picked to see that role's own desk; a typed sign-in goes back to the page that asked for it
      nav(demo ? homeFor(s.role) : landingFor(s.role, next), { replace: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      setBusyEmail(null);
    }
  };
  const pickDemo = async (a: DemoAccount) => {
    const label = ROLE_LABEL[a.role] ?? humanise(a.role);
    const leaving = session ? ` You will be signed out of ${session.name ?? 'the current account'} (${ROLE_LABEL[session.role] ?? humanise(session.role)}).` : '';
    const answer = await ask({
      title: `Sign in as ${label}?`,
      body: `This signs in the demonstration account ${a.email} and opens its page.${leaving}`,
      confirmLabel: 'Sign in',
    });
    if (answer.ok) void enter(a.email, a.password, true);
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
      <PageHead title="Sign in" crumbs={[{ label: 'Sign in' }]} />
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
                  <span>{ROLE_LABEL[session.role] ?? humanise(session.role)}</span>
                  <div className="row" style={{ marginTop: 8 }}>
                    <Btn size="sm" onClick={() => nav(landingFor(session.role, next))}>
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
                <Btn type="submit" size="lg" block busy={busy} disabled={!email || !password}>
                  Sign in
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

          <DemoPanel busyEmail={busyEmail} onPick={(a) => void pickDemo(a)} />
        </div>
      </div>
    </>
  );
}
