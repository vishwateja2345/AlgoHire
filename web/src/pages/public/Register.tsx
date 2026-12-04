import { useMemo, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, fmtInr } from '../../lib/api';
import { useExam } from '../../lib/exam';
import { useDocTitle } from '../../lib/hooks';
import { ROLE_LABEL, homeFor } from '../../lib/reference';
import { useSession } from '../../lib/session';
import { Alert, Btn, Field } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { HELPLINE, PageHead } from '../../ui/shell';
import { safeNext } from './authkit';
import './auth.css';

type FieldName = 'name' | 'email' | 'phone' | 'password';

/** A hint, not a rule: the only enforced rule is eight characters. */
function strengthOf(pw: string): { score: number; label: string; tip: string } {
  if (!pw) return { score: 0, label: '', tip: '' };
  const common = /^(password|passw0rd|12345678|123456789|qwertyui|abcd1234|iloveyou)/i.test(pw);
  let s = 0;
  if (pw.length >= 8) s++;
  if (pw.length >= 12) s++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++;
  if (/\d/.test(pw) && /[^0-9]/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  if (common || pw.length < 8) s = Math.min(s, 1);
  const score = Math.min(4, s);
  const label = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'][pw.length < 8 ? 0 : score]!;
  const tip = pw.length < 8 ? 'Use at least 8 characters.' : common ? 'This is a very common password.' : score >= 3 ? 'Good. Do not reuse it on other sites.' : 'Add digits or symbols, or make it longer.';
  return { score: pw.length < 8 ? 0 : score, label, tip };
}

export default function Register() {
  useDocTitle('Register');
  const { register, session, logout } = useSession();
  const { exam } = useExam();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const next = safeNext(sp.get('next'));
  const [f, setF] = useState({ name: '', email: '', phone: '', password: '' });
  const [show, setShow] = useState(false);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [taken, setTaken] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  const set = (k: FieldName) => (e: { target: { value: string } }) => {
    setF((x) => ({ ...x, [k]: e.target.value }));
    if (k === 'email') setTaken(false);
  };
  const digits = f.phone.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  const errors = useMemo(() => {
    const out: Partial<Record<FieldName, string>> = {};
    if (f.name.trim().length < 3) out.name = 'Enter your full name as it appears on your certificates.';
    if (!/^\S+@\S+\.\S+$/.test(f.email.trim())) out.email = 'Enter an email address that you can read, for example name@example.com.';
    if (!/^[6-9]\d{9}$/.test(digits)) out.phone = 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9, without the country code.';
    if (f.password.length < 8) out.password = 'Choose a password of at least 8 characters.';
    return out;
  }, [f, digits]);
  const shown = (k: FieldName): string | undefined => (k === 'email' && taken ? 'An account with this email already exists.' : touched ? errors[k] : undefined);
  const list = (['name', 'email', 'phone', 'password'] as FieldName[]).filter((k) => shown(k));
  const pw = strengthOf(f.password);
  const fee = exam ? fmtInr(exam.feePaise) : null;

  const focusField = (k: FieldName) => (e: MouseEvent) => {
    e.preventDefault();
    (formRef.current?.elements.namedItem(k) as HTMLElement | null)?.focus();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setProblem(null);
    if (Object.keys(errors).length) {
      window.setTimeout(() => summaryRef.current?.focus(), 0);
      return;
    }
    setBusy(true);
    try {
      await register({ name: f.name.trim(), email: f.email, phone: `+91${digits}`, password: f.password });
      nav(next ?? '/portal', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setTaken(true);
        window.setTimeout(() => summaryRef.current?.focus(), 0);
      } else setProblem(err);
    } finally {
      setBusy(false);
    }
  };

  const limited = problem instanceof ApiError && problem.status === 429;
  return (
    <>
      <PageHead title="Register" crumbs={[{ label: 'Register' }]} lede="Candidate registration. Register once; your profile is reused for every examination of the Board." />
      <div className="wrap auth-page">
        <div className="auth-grid">
          <section className="auth-card" aria-labelledby="reg-h">
            <div className="auth-body">
              <h2 id="reg-h">Create your account</h2>
              <p className="muted">One account for the application, the fee, the admit card, the answer key and the result. You fill in your profile once.</p>

              {session ? (
                <Alert tone="info" title={`You are already signed in as ${session.name ?? 'a user'}`}>
                  <span>{ROLE_LABEL[session.role] ?? session.role}. Registering creates a different account.</span>
                  <div className="row" style={{ marginTop: 8 }}>
                    <Btn size="sm" onClick={() => nav(homeFor(session.role))}>
                      Go to my page
                    </Btn>
                    <Btn size="sm" variant="outline" onClick={logout}>
                      Sign out first
                    </Btn>
                  </div>
                </Alert>
              ) : null}

              {list.length ? (
                <div className="errsum" role="alert" tabIndex={-1} ref={summaryRef} aria-labelledby="errsum-h">
                  <h3 id="errsum-h">There is a problem</h3>
                  <ul>
                    {list.map((k) => (
                      <li key={k}>
                        <a href="#reg-form" onClick={focusField(k)}>
                          {shown(k)}
                        </a>
                        {k === 'email' && taken ? (
                          <>
                            {' '}
                            <Link to={`/login${next ? `?next=${encodeURIComponent(next)}` : ''}`}>Sign in instead</Link>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {limited ? (
                <Alert tone="warn" title="Too many attempts from this connection">
                  Please wait about a minute before trying again. This limit protects every candidate’s account.
                </Alert>
              ) : problem ? (
                <Alert tone="bad" title="Registration did not go through">
                  {problem instanceof Error ? problem.message : 'Something went wrong.'}
                  {problem instanceof ApiError && problem.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem' }}>Reference {problem.traceId}</span> : null}
                </Alert>
              ) : null}

              <form id="reg-form" className="form" onSubmit={submit} noValidate ref={formRef}>
                <Field label="Full name" hint="As it appears on your certificates" error={shown('name')} required>
                  <input name="name" autoComplete="name" value={f.name} onChange={set('name')} aria-invalid={shown('name') ? true : undefined} />
                </Field>
                <Field label="Email address" hint="You sign in with it, and notices are sent to it" error={shown('email')} required>
                  <input name="email" type="email" autoComplete="email" autoCapitalize="off" spellCheck={false} value={f.email} onChange={set('email')} aria-invalid={shown('email') ? true : undefined} />
                </Field>
                <Field label="Mobile number" hint="10 digits, without +91. Admit card and result messages are sent here by SMS or WhatsApp" error={shown('phone')} required>
                  {(id) => (
                    <div className="input-group">
                      <span className="prefix" aria-hidden="true">
                        +91
                      </span>
                      <input id={id} name="phone" inputMode="numeric" autoComplete="tel-national" value={f.phone} onChange={set('phone')} maxLength={14} aria-invalid={shown('phone') ? true : undefined} />
                    </div>
                  )}
                </Field>
                <Field label="Password" error={shown('password')} required>
                  {(id) => (
                    <>
                      <div className="pw">
                        <input id={id} name="password" type={show ? 'text' : 'password'} autoComplete="new-password" value={f.password} onChange={set('password')} aria-invalid={shown('password') ? true : undefined} aria-describedby="pw-hint" />
                        <button type="button" className="pw-toggle" aria-pressed={show} onClick={() => setShow((s) => !s)}>
                          {show ? 'Hide' : 'Show'}
                        </button>
                      </div>
                      <div className="pw-hint" id="pw-hint" aria-live="polite">
                        <div className="pw-meter" data-score={pw.score} aria-hidden="true">
                          <i />
                          <i />
                          <i />
                          <i />
                        </div>
                        <span>{f.password ? `${pw.label}. ${pw.tip}` : 'At least 8 characters. Longer is stronger.'}</span>
                      </div>
                    </>
                  )}
                </Field>
                <Btn type="submit" size="lg" block busy={busy} iconRight="arrow-right">
                  Create my account
                </Btn>
              </form>
              <p className="small auth-alt">
                Already registered? <Link to={`/login${next ? `?next=${encodeURIComponent(next)}` : ''}`}>Login</Link>
              </p>
            </div>
          </section>

          <aside className="auth-card info" aria-labelledby="reg-next">
            <header>
              <h2 id="reg-next">
                <Icon name="list" size={18} /> After you register
              </h2>
            </header>
            <ol className="auth-steps">
              <li>
                <b>Fill in your profile once.</b> Personal details, up to three district preferences, your post preferences and a photograph. Everything is kept with your account and reused.
              </li>
              <li>
                <b>Pay the examination fee{fee ? `: ${fee}` : ''}.</b> A candidate who qualifies for a fee waiver claims it in the application with a certificate.
              </li>
              <li>
                <b>Your roll number and admit card follow.</b> Seats are allotted by district preference, then by the time you applied. You are told by SMS or WhatsApp when the admit card is ready.
              </li>
            </ol>
            <p className="muted small">
              Your mobile number and email are used only for messages about your application and result. Help with registration: helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.
            </p>
          </aside>
        </div>
      </div>
    </>
  );
}
