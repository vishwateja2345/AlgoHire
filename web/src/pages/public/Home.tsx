import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { fmtInr } from '../../lib/api';
import { fmtDay, fmtDayShort, fmtHm, fmtStamp, splitMs } from '../../lib/format';
import { useDocTitle } from '../../lib/hooks';
import { JOURNEY, useJourney } from '../../lib/journey';
import type { PhaseId } from '../../lib/journey';
import { useMyApplication } from '../../lib/portal';
import { useSession } from '../../lib/session';
import { useToast } from '../../lib/toast';
import { Alert, Btn, DateBadge, Field, LinkBtn, Panel, SectionTitle, Tabs } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import type { IconName } from '../../ui/Icon';
import { FlipClock, OmrField, TileArt } from '../../ui/graphics';
import type { ArtKind } from '../../ui/graphics';
import { HELPLINE, HELP_EMAIL, useFeed } from '../../ui/shell';
import type { FeedKind } from '../../ui/shell';
import './home.css';

const KIND_LABEL: Record<FeedKind, string> = { apply: 'Application', exam: 'Examination', card: 'Admit card', key: 'Answer key', result: 'Result', info: 'Notice' };

function heroCopy(phase: PhaseId, j: ReturnType<typeof useJourney>): { kicker: string; lede: string; cta: { to: string; label: string; icon: IconName }; alt: { to: string; label: string } } {
  const { exam, opens, closes, span, publishMs, gate } = j;
  const fee = exam ? fmtInr(exam.feePaise) : '';
  switch (phase) {
    case 'soon':
      return { kicker: 'Notification issued', lede: `${opens ? `Applications open on ${fmtDay(opens)}. ` : ''}Create your profile now; it is filled in once and reused for every examination.`, cta: { to: '/register', label: 'Register', icon: 'user' }, alt: { to: '/notices', label: 'Read the notification' } };
    case 'apply':
      return { kicker: 'Applications open', lede: `Apply online${closes ? ` until ${fmtDay(closes)}, ${fmtHm(closes)} IST` : ''}. Pay the fee of ${fee} and your roll number is issued on the spot. Seats are allotted by district preference, then by the time you applied.`, cta: { to: '/portal/application', label: 'Apply online', icon: 'clipboard' }, alt: { to: '/notices', label: 'Notices and dates' } };
    case 'cards':
      return { kicker: 'Admit cards', lede: 'Applications are closed. Centres and shifts are being allotted; your admit card appears in the candidate corner as soon as it is generated, and you are told by SMS.', cta: { to: '/portal/admit-card', label: 'Admit card', icon: 'ticket' }, alt: { to: '/verify', label: 'Verify an admit card' } };
    case 'exam':
      return { kicker: 'Examination', lede: `The examination is held ${span.days.length > 1 ? `from ${fmtDayShort(`${span.days[0]}T00:00:00+05:30`)} to ${fmtDay(`${span.days[span.days.length - 1]}T00:00:00+05:30`)}` : `on ${fmtDay(`${span.days[0]}T00:00:00+05:30`)}`} in ${exam?.shifts.length ?? 0} shifts. Carry your admit card and a photo ID.`, cta: { to: '/portal/admit-card', label: 'Admit card', icon: 'ticket' }, alt: { to: '/help', label: 'Instructions to candidates' } };
    case 'keys':
      return { kicker: 'Answer key and objections', lede: `The provisional answer key is published for challenge. A fee is charged per question and refunded if the Board upholds it. ${gate?.state === 'ANNOUNCED' && publishMs ? `Results will be declared on ${fmtDay(publishMs)} at ${fmtHm(publishMs)} IST.` : 'Results follow once the key is final.'}`, cta: { to: '/portal/answer-key', label: 'View answer key', icon: 'key' }, alt: { to: '/results', label: 'Result date' } };
    case 'results':
      return { kicker: 'Results declared', lede: 'Results are live. Look yours up with your roll number and date of birth. If your marks were revised, the page shows exactly which questions moved them.', cta: { to: '/results', label: 'Check your result', icon: 'award' }, alt: { to: '/notices', label: 'Result notifications' } };
  }
}

function LoginCard() {
  const { login } = useSession();
  const toast = useToast();
  const nav = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const s = await login(email, password);
      nav(s.role === 'candidate' ? '/portal' : '/login');
    } catch (err) {
      toast.error(err, 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <aside className="hero-card" aria-label="Candidate login">
      <div className="hc-head">
        <h2>
          <Icon name="log-in" size={20} /> Candidate login
        </h2>
      </div>
      <form className="hc-body form" onSubmit={submit}>
        <Field label="Email address">
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="Password">
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        <Btn type="submit" block busy={busy} iconRight="arrow-right">
          Login
        </Btn>
        <div className="hc-links">
          <span>
            New here? <Link to="/register">Register</Link>
          </span>
          <Link to="/login">Staff and demo logins</Link>
        </div>
      </form>
    </aside>
  );
}

function CandidateCard() {
  const app = useMyApplication();
  const { session } = useSession();
  const a = app.data;
  const name = a?.profile?.name || session?.name || 'Candidate';
  let next = { label: 'Complete your application', to: '/portal/application', why: 'Your profile is not submitted yet.' };
  if (a?.status === 'SUBMITTED') next = { label: 'Pay the examination fee', to: '/portal/fee', why: 'Your roll number is issued after payment.' };
  if (a?.status === 'COMPLETE') next = { label: 'Open your admit card', to: '/portal/admit-card', why: `Roll number ${a.rollNo ?? ''} is issued.` };
  return (
    <aside className="hero-card" aria-label="Your next step">
      <div className="hc-head">
        <h2>
          <Icon name="user-check" size={20} /> Welcome back
        </h2>
      </div>
      <div className="hc-body hc-next">
        <div className="who">
          <div className="av" aria-hidden="true">
            {name.charAt(0).toUpperCase()}
          </div>
          <div>
            <b>{name}</b>
            <div className="muted small">
              {a?.rollNo ? (
                <>
                  Roll no. <span className="mono">{a.rollNo}</span>
                </>
              ) : (
                'No roll number yet'
              )}
            </div>
          </div>
        </div>
        <div className="step">
          <small>Next step</small>
          <b>{next.label}</b>
          <div className="muted small">{next.why}</div>
        </div>
        <LinkBtn to={next.to} block iconRight="arrow-right">
          Continue
        </LinkBtn>
        <LinkBtn to="/portal" variant="outline" block>
          Open my portal
        </LinkBtn>
      </div>
    </aside>
  );
}

function CountdownCard({ publishMs, now }: { publishMs: number; now: number }) {
  return (
    <aside className="hero-card" aria-label="Results countdown">
      <div className="hc-head">
        <h2>
          <Icon name="lock" size={20} /> Results are sealed
        </h2>
      </div>
      <div className="hc-body hc-count">
        <FlipClock ms={publishMs - now} />
        <p className="at">
          {fmtDay(publishMs)} · {fmtHm(publishMs)} IST
        </p>
        <p className="muted small">Nobody, the Board included, can see any result before this minute. Everyone sees it at the same instant.</p>
        <LinkBtn to="/results" variant="cta" block iconRight="arrow-right">
          Go to the result page
        </LinkBtn>
      </div>
    </aside>
  );
}

const TILES: Array<{ id: string; art: ArtKind; title: string; to: string; tone?: string; blurb: string }> = [
  { id: 'apply', art: 'apply', title: 'Apply online', to: '/portal/application', blurb: 'Profile, preferences, access arrangements, photo, declaration' },
  { id: 'fee', art: 'fee', title: 'Pay fee', to: '/portal/fee', tone: 't-sun', blurb: 'Pay online and download the receipt' },
  { id: 'hall', art: 'hall', title: 'Admit card', to: '/portal/admit-card', blurb: 'Centre, shift, seat and a QR anyone can check' },
  { id: 'keys', art: 'keys', title: 'Answer key and objections', to: '/portal/answer-key', tone: 't-maroon', blurb: 'Challenge a question; refunded if upheld' },
  { id: 'result', art: 'result', title: 'Result', to: '/results', tone: 't-green', blurb: 'Marks, rank and every revision explained' },
  { id: 'sheet', art: 'sheet', title: 'My answer sheet', to: '/portal/result', blurb: 'The scanned OMR sheet you submitted' },
  { id: 'verify', art: 'verify', title: 'Verify admit card', to: '/verify', tone: 't-sun', blurb: 'Check an admit card by its QR code' },
  { id: 'help', art: 'help', title: 'Helpdesk', to: '/help', tone: 't-maroon', blurb: 'FAQs, contacts and what to do if…' },
];

export default function Home() {
  useDocTitle('Home');
  const { session } = useSession();
  const j = useJourney();
  const { exam, gate, now, publishMs, phase, step, closes, opens } = j;
  const { items } = useFeed();
  const [tab, setTab] = useState<'all' | 'apply' | 'exam' | 'result'>('all');

  const copy = heroCopy(phase, j);
  const sealed = gate?.state === 'ANNOUNCED' && publishMs && publishMs > now;
  const left = closes && phase === 'apply' ? splitMs(closes - now) : null;

  const chip = (id: string): { text: string; tone: string } | null => {
    switch (id) {
      case 'apply':
        return phase === 'soon' ? { text: opens ? `Opens ${fmtDayShort(opens)}` : 'Soon', tone: 'info' } : phase === 'apply' ? { text: closes ? `Open until ${fmtDayShort(closes)}` : 'Open', tone: 'ok' } : { text: 'Closed', tone: '' };
      case 'fee':
        return exam ? { text: fmtInr(exam.feePaise), tone: 'info' } : null;
      case 'hall':
        return phase === 'cards' || phase === 'exam' ? { text: 'Being issued', tone: 'ok' } : phase === 'keys' || phase === 'results' ? { text: 'Issued', tone: '' } : { text: 'After allotment', tone: '' };
      case 'keys':
        return phase === 'keys' ? { text: 'Open now', tone: 'ok' } : phase === 'results' ? { text: 'Closed', tone: '' } : { text: 'After the exam', tone: '' };
      case 'result':
        return gate?.state === 'LIVE' ? { text: 'Declared', tone: 'ok' } : gate?.state === 'ANNOUNCED' && publishMs ? { text: `${fmtDayShort(publishMs)}, ${fmtHm(publishMs)}`, tone: 'warn' } : { text: 'To be announced', tone: '' };
      case 'sheet':
        return gate?.state === 'LIVE' ? { text: 'Available', tone: 'ok' } : { text: 'After result', tone: '' };
      default:
        return null;
    }
  };

  const shown = items.filter((i) => tab === 'all' || (tab === 'apply' ? i.kind === 'apply' : tab === 'exam' ? ['exam', 'card', 'key'].includes(i.kind) : i.kind === 'result'));
  const days = j.span.days;
  const dates: Array<{ id: string; label: string; when: string; state: 'done' | 'now' | '' }> = [];
  if (opens) dates.push({ id: 'o', label: 'Online applications open', when: fmtStamp(opens), state: now >= opens ? 'done' : 'now' });
  if (closes) dates.push({ id: 'c', label: 'Last date to apply and pay the fee', when: fmtStamp(closes), state: now >= closes ? 'done' : now >= (opens ?? 0) ? 'now' : '' });
  dates.push({ id: 'h', label: 'Admit cards', when: 'Issued after centres are allotted; you are told by SMS', state: phase === 'cards' ? 'now' : step > 1 ? 'done' : '' });
  days.forEach((d, i) => {
    const shifts = (exam?.shifts ?? []).filter((s) => s.date === d);
    dates.push({ id: `e${d}`, label: days.length > 1 ? `Examination, day ${i + 1}` : 'Examination', when: `${fmtDay(`${d}T00:00:00+05:30`)} · ${shifts.map((s) => `${s.startTime}–${s.endTime}`).join(', ')} IST`, state: phase === 'exam' ? 'now' : step > 2 ? 'done' : '' });
  });
  dates.push({ id: 'k', label: 'Provisional answer key and objections', when: 'Published after the examination, with a fixed challenge window', state: phase === 'keys' ? 'now' : step > 3 ? 'done' : '' });
  dates.push({ id: 'r', label: 'Result', when: gate?.state === 'LIVE' ? `Declared ${fmtStamp(gate.publishedAt ?? publishMs)}` : publishMs ? fmtStamp(publishMs) : 'To be announced', state: gate?.state === 'LIVE' ? 'done' : gate?.state === 'ANNOUNCED' ? 'now' : '' });

  return (
    <>
      <section className="hero" aria-labelledby="hero-title">
        <OmrField />
        <div className="wrap hero-grid">
          <div>
            <span className="hero-kicker">{copy.kicker}</span>
            <h1 id="hero-title">{exam?.name ?? 'Recruitment examinations'}</h1>
            <p className="hero-lede">{copy.lede}</p>
            {left ? (
              <p className="hero-lede" style={{ marginTop: -6 }}>
                <b style={{ color: 'var(--sun-400)' }}>
                  Closes in {left.d} days {left.h} hours.
                </b>
              </p>
            ) : null}
            <div className="hero-cta">
              <LinkBtn to={copy.cta.to} variant="cta" size="lg" icon={copy.cta.icon}>
                {copy.cta.label}
              </LinkBtn>
              <LinkBtn to={copy.alt.to} variant="outline" size="lg">
                {copy.alt.label}
              </LinkBtn>
            </div>
          </div>
          {sealed ? <CountdownCard publishMs={publishMs} now={now} /> : session?.role === 'candidate' ? <CandidateCard /> : <LoginCard />}
        </div>
        <div className="wrap">
          <ol className="journey" aria-label="Where the examination stands">
            {JOURNEY.map((p, i) => (
              <li key={p.id} className={i < step ? 'done' : i === step ? 'now' : ''} aria-current={i === step ? 'step' : undefined}>
                <b>Step {i + 1}</b>
                {p.label}
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="wrap corner" aria-labelledby="corner-title">
        <SectionTitle id="corner-title">Candidate corner</SectionTitle>
        <div className="tiles">
          {TILES.map((x) => {
            const c = chip(x.id);
            return (
              <Link key={x.id} to={x.to} className={`tile ${x.tone ?? ''}`}>
                <span className="ico">
                  <TileArt kind={x.art} />
                </span>
                <span>
                  <h3>{x.title}</h3>
                  <p>{x.blurb}</p>
                  {c ? <span className={`chip ${c.tone}`}>{c.text}</span> : null}
                </span>
                <Icon name="arrow-up-right" size={16} className="go" />
              </Link>
            );
          })}
        </div>
      </section>

      <div className="wrap home-main">
        <div className="main-sidebar">
          <section className="panel board" aria-labelledby="board-title">
            <header>
              <h3 id="board-title">
                <Icon name="megaphone" size={18} /> Notice board
              </h3>
              <Link to="/notices" className="small">
                View all →
              </Link>
            </header>
            <Tabs
              label="Notice categories"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'all', label: 'All' },
                { id: 'apply', label: 'Applications' },
                { id: 'exam', label: 'Examination' },
                { id: 'result', label: 'Results' },
              ]}
            />
            <div className="list">
              {shown.length ? (
                shown.slice(0, 6).map((n) => (
                  <div className="notice" key={n.id}>
                    <DateBadge iso={n.at} tone={n.kind === 'result' ? 'sun' : n.kind === 'apply' ? 'blue' : undefined} />
                    <div>
                      <Link className="t" to={n.to ?? '/notices'}>
                        {n.title}
                      </Link>{' '}
                      {now - n.at < 10 * 86_400_000 && now >= n.at ? <span className="pill-new">New</span> : null}
                      <div className="m">
                        <span className={`kindchip ${n.kind}`}>{KIND_LABEL[n.kind]}</span>
                        <span>{fmtStamp(n.at)}</span>
                      </div>
                    </div>
                    <Icon name="chevron-right" size={18} />
                  </div>
                ))
              ) : (
                <p className="muted" style={{ padding: '18px 4px' }}>
                  Nothing has been published in this category yet.
                </p>
              )}
            </div>
          </section>

          <div className="stack">
            <Panel title="Important dates" icon="calendar" dense>
              <ol className="dates">
                {dates.map((d) => (
                  <li key={d.id} className={d.state}>
                    <i className="pin" />
                    <div>
                      <b>{d.label}</b>
                      <span>{d.when}</span>
                    </div>
                  </li>
                ))}
              </ol>
            </Panel>
            <Panel title="Helpdesk" icon="headset" dense className="help-card">
              <dl>
                <div>
                  <dt>Toll-free</dt>
                  <dd>
                    <a href={`tel:${HELPLINE.replace(/-/g, '')}`}>{HELPLINE}</a>
                  </dd>
                </div>
                <div>
                  <dt>Email</dt>
                  <dd>
                    <a href={`mailto:${HELP_EMAIL}`}>{HELP_EMAIL}</a>
                  </dd>
                </div>
                <div>
                  <dt>Hours</dt>
                  <dd>Monday to Saturday, 9:00 to 18:00 IST</dd>
                </div>
              </dl>
              <LinkBtn to="/help" variant="outline" size="sm" block iconRight="arrow-right">
                Open FAQs
              </LinkBtn>
            </Panel>
            <Alert tone="warn" title="Beware of touts">
              The Board charges only the prescribed fee, paid only on this portal. No one can promise a post, a result or a seat for money.
            </Alert>
          </div>
        </div>
      </div>

      <section className="charter" aria-labelledby="charter-title">
        <div className="wrap">
          <div className="head">
            <div>
              <h2 id="charter-title">Candidate charter</h2>
              <p>What every candidate can rely on, and how the portal is built to keep each promise.</p>
            </div>
            <LinkBtn to="/about#safeguards" variant="outline" iconRight="arrow-right">
              How it works
            </LinkBtn>
          </div>
          <div className="charter-grid">
            {[
              { h: 'Never early, never wrong', p: 'A result is stored sealed and published only when every sheet is scored against the final key. Nobody sees it before the announced minute; everybody sees it at the same instant.' },
              { h: 'Every change is explained', p: 'Corrections are numbered revisions with a reason. You see which questions moved your marks, and so do the departments affected.' },
              { h: 'You pay once, and are refunded once', p: 'The fee is charged one time however many times the bank calls back. An upheld objection is refunded exactly once.' },
              { h: 'One seat, one valid admit card', p: 'No centre is filled beyond its seats. If your card is replaced, the old one shows as invalid everywhere, QR code included.' },
            ].map((x, i) => (
              <div key={x.h}>
                <span className="n">COMMITMENT {i + 1}</span>
                <h3>{x.h}</h3>
                <p>{x.p}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
