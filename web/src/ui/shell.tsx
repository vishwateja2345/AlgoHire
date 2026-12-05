import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { groupExams, useExam, useExamPath } from '../lib/exam';
import type { Exam } from '../lib/exam';
import { fmtDay, fmtDayShort, fmtHm } from '../lib/format';
import { useExamClockSync } from '../lib/examclock';
import { useResultsGate } from '../lib/gate';
import { useApi } from '../lib/hooks';
import { useMyApplication } from '../lib/portal';
import { ROLE_LABEL, desksFor, homeFor } from '../lib/reference';
import { useSession } from '../lib/session';
import { Icon } from './Icon';
import type { IconName } from './Icon';
import { Emblem } from './graphics';
import { usePrefs } from './prefs';
import './shell-extra.css';

export const BOARD = 'Saptagiri State Recruitment Board';
export const HELPLINE = '1800-123-4567';
export const HELP_EMAIL = 'helpdesk@parikshahub.example';

/* ------------------------------------------------------------------ the portal's feed (ticker + notice board) */
export type FeedKind = 'apply' | 'exam' | 'card' | 'key' | 'result' | 'info';
export interface FeedItem {
  id: string;
  at: number;
  title: string;
  kind: FeedKind;
  to?: string;
  detail?: string;
}
export interface ResultNote {
  revision: number;
  kind?: string;
  publishedAt?: string;
  publishAt?: string;
  reason?: string;
  changedCount?: number;
  keyVersion?: number;
  specVersion?: number;
  count?: number;
}

export const resultNoteTitle = (n: ResultNote, exam: string): string =>
  n.revision <= 1 ? `Result Notification: ${exam}` : `Supplementary Result Notification No. ${n.revision - 1}: ${exam}`;

interface FeedCtx {
  items: FeedItem[];
  notes: ResultNote[];
}
const FeedContext = createContext<FeedCtx>({ items: [], notes: [] });
export const useFeed = (): FeedCtx => useContext(FeedContext);

/** Everything on the notice board is derived from real data: the exam configuration, the results gate and the published revisions. */
function FeedProvider({ children }: { children: ReactNode }) {
  const { exam } = useExam();
  const ex = useExamPath();
  const { gate, publishMs } = useResultsGate();
  const notesQ = useApi<{ items: ResultNote[] }>(ex('/results/notifications'), { anonymous: true, pollMs: 30_000 });
  const notes = useMemo(() => notesQ.data?.items ?? [], [notesQ.data]);

  const items = useMemo<FeedItem[]>(() => {
    const out: FeedItem[] = [];
    if (exam) {
      const nm = exam.shortName || exam.name;
      if (exam.applicationOpensAt) out.push({ id: 'apply-open', at: Date.parse(exam.applicationOpensAt), kind: 'apply', title: `Online applications invited for ${exam.name}`, detail: `Applications open on ${fmtDay(exam.applicationOpensAt)}.`, to: '/register' });
      if (exam.applicationClosesAt) out.push({ id: 'apply-close', at: Date.parse(exam.applicationClosesAt), kind: 'apply', title: `Last date to apply for ${nm}: ${fmtDay(exam.applicationClosesAt)}, ${fmtHm(exam.applicationClosesAt)} IST`, to: '/portal/application' });
      const days = [...new Set(exam.shifts.map((s) => s.date).filter(Boolean))].sort();
      if (days.length > 0) {
        const firstDay = `${days[0]}T00:00:00+05:30`;
        const lastDay = `${days.at(-1)}T00:00:00+05:30`;
        const dates = days.length === 1 ? fmtDay(firstDay) : `${fmtDayShort(firstDay)} to ${fmtDay(lastDay)}`;
        out.push({ id: 'exam-days', at: Date.parse(firstDay) - 86_400_000, kind: 'exam', title: `${nm} exam schedule · ${dates} · ${exam.shifts.length} ${exam.shifts.length === 1 ? 'shift' : 'shifts'}`, to: '/about' });
      }
    }
    if (gate?.state === 'ANNOUNCED' && publishMs && exam) out.push({ id: 'result-date', at: publishMs, kind: 'result', title: `Results of ${exam.shortName || exam.name} will be declared on ${fmtDay(publishMs)} at ${fmtHm(publishMs)} IST`, to: '/results' });
    for (const n of notes) {
      out.push({ id: `res-${n.revision}`, at: Date.parse(n.publishedAt ?? n.publishAt ?? '') || 0, kind: 'result', title: resultNoteTitle(n, exam?.name ?? 'the examination'), detail: n.reason, to: '/results' });
    }
    return out.sort((a, b) => b.at - a.at);
  }, [exam, gate?.state, publishMs, notes]);

  return <FeedContext.Provider value={{ items, notes }}>{children}</FeedContext.Provider>;
}

/* ------------------------------------------------------------------ utility bar */
function UtilityBar() {
  const { size, setSize, contrast, setContrast } = usePrefs();
  return (
    <div className="util">
      <div className="wrap">
        <div className="tools">
          <a href="#main">Skip to main content</a>
          <span className="seg" role="group" aria-label="Text size">
            <button type="button" aria-pressed={size === 'sm'} aria-label="Smaller text" onClick={() => setSize('sm')} style={{ fontSize: 11 }}>
              A-
            </button>
            <button type="button" aria-pressed={size === 'md'} aria-label="Normal text" onClick={() => setSize('md')}>
              A
            </button>
            <button type="button" aria-pressed={size === 'lg' || size === 'xl'} aria-label="Larger text" onClick={() => setSize(size === 'lg' ? 'xl' : 'lg')} style={{ fontSize: 15 }}>
              A+
            </button>
          </span>
          <button type="button" className="contrast-btn" aria-pressed={contrast === 'high'} onClick={() => setContrast(contrast === 'high' ? 'normal' : 'high')}>
            <Icon name="contrast" size={14} /> High contrast
          </button>
        </div>
      </div>
    </div>
  );
}

/** The options of an examination picker: real examinations, then (for officials only, they are never offered to others) the test runs in a group of their own. */
function ExamOptions({ exams }: { exams: Exam[] }) {
  const { real, testRuns } = groupExams(exams);
  const option = (e: Exam) => (
    <option key={e.id} value={e.id}>
      {e.shortName || e.name}
    </option>
  );
  if (!testRuns.length) return <>{real.map(option)}</>;
  return (
    <>
      {real.map(option)}
      <optgroup label="Test runs">{testRuns.map(option)}</optgroup>
    </>
  );
}

/* ------------------------------------------------------------------ masthead */
function Masthead() {
  const { exams, exam, setExamId } = useExam();
  return (
    <header className="masthead">
      <div className="wrap">
        <Link to="/" className="brand" aria-label="ParikshaHub home">
          <Emblem size={72} />
          <div className="titles">
            <div className="name">ParikshaHub</div>
            <div className="tag">{BOARD}</div>
          </div>
        </Link>
        <div className="aside">
          <div className="exam-chip">
            <div className="k">Current examination</div>
            {exams.length > 1 ? (
              <select value={exam?.id ?? ''} onChange={(e) => setExamId(e.target.value)} aria-label="Choose examination">
                {!exam && <option value="" disabled>Select an examination</option>}
                <ExamOptions exams={exams} />
              </select>
            ) : (
              <div className="v">{exam?.name ?? '—'}</div>
            )}
          </div>
          <div className="exam-chip" style={{ borderLeftColor: 'var(--maroon-700)', minWidth: 0 }}>
            <div className="k">Toll-free helpline</div>
            <div className="v">{HELPLINE}</div>
          </div>
        </div>
      </div>
    </header>
  );
}

/* ------------------------------------------------------------------ primary navigation */
interface NavLeaf {
  to: string;
  label: string;
  hint?: string;
  icon: IconName;
}
interface NavGroup {
  id: string;
  label: string;
  to?: string;
  end?: boolean;
  items?: NavLeaf[];
}

const GROUPS: NavGroup[] = [
  { id: 'home', label: 'Home', to: '/', end: true },
  { id: 'corner', label: 'Candidate corner', to: '/portal' },
  { id: 'notices', label: 'Notices', to: '/notices' },
  { id: 'results', label: 'Results', to: '/results' },
  { id: 'verify', label: 'Verify document', to: '/verify' },
  {
    id: 'about',
    label: 'About',
    items: [
      { to: '/about', label: 'About the portal', hint: 'How an examination runs, start to finish', icon: 'landmark' },
      { to: '/about#safeguards', label: 'How results are protected', hint: 'Publication checks, answer keys and audit history', icon: 'shield-check' },
      { to: '/about#accessibility', label: 'Accessibility', hint: 'Scribe, ground floor, text size, contrast', icon: 'user-check' },
    ],
  },
  { id: 'help', label: 'Help', to: '/help' },
];

function PrimaryNav() {
  const { session, logout } = useSession();
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [hoveredGroup, setHoveredGroup] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const loc = useLocation();
  const open = hoveredGroup ?? selectedGroup;

  const clearGroups = useCallback(() => {
    setSelectedGroup(null);
    setHoveredGroup(null);
  }, []);

  useEffect(() => {
    clearGroups();
    setMenu(false);
  }, [clearGroups, loc.key]);
  useEffect(() => {
    const compact = window.matchMedia('(max-width: 980px)');
    const reset = () => {
      clearGroups();
      setMenu(false);
    };
    const away = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) reset();
    };
    compact.addEventListener('change', reset);
    document.addEventListener('pointerdown', away);
    return () => {
      compact.removeEventListener('change', reset);
      document.removeEventListener('pointerdown', away);
    };
  }, [clearGroups]);

  function toggleGroup(id: string) {
    setSelectedGroup((current) => current === id ? null : id);
    setHoveredGroup(null);
  }

  return (
    <nav className="pnav" ref={ref} aria-label="Primary" onKeyDown={(event) => {
      if (event.key !== 'Escape' || (!open && !menu)) return;
      event.preventDefault();
      if (open) {
        ref.current?.querySelector<HTMLButtonElement>(`#nav-toggle-${open}`)?.focus();
        clearGroups();
      } else {
        setMenu(false);
        menuButton.current?.focus();
      }
    }}>
      <div className="wrap">
        <button ref={menuButton} type="button" className="burger" aria-expanded={menu} aria-controls="primary-sections" onClick={() => {
          clearGroups();
          setMenu((current) => !current);
        }}>
          <Icon name={menu ? 'x' : 'menu'} size={22} /> Menu
        </button>
        <div id="primary-sections" className={`menu ${menu ? 'open' : ''}`}>
          <ul className="nav-groups">
            {GROUPS.map((g) =>
              g.items ? (
                <li key={g.id} className={open === g.id ? 'open' : ''}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'mouse' && window.matchMedia('(min-width: 981px) and (hover: hover)').matches) setHoveredGroup(g.id);
                  }}
                  onPointerLeave={() => setHoveredGroup((current) => current === g.id ? null : current)}
                >
                  <button type="button" className="item" id={`nav-toggle-${g.id}`} aria-expanded={open === g.id} aria-controls={`nav-panel-${g.id}`} onClick={() => toggleGroup(g.id)}>
                    {g.label}
                    <Icon name="chevron-down" size={14} />
                  </button>
                  <div className="dd" id={`nav-panel-${g.id}`}>
                    {g.items.map((it) => (
                      <Link key={it.to} to={it.to}>
                        <Icon name={it.icon} size={18} />
                        <span>
                          {it.label}
                          {it.hint ? <small>{it.hint}</small> : null}
                        </span>
                      </Link>
                    ))}
                  </div>
                </li>
              ) : (
                <li key={g.id}>
                  <NavLink to={g.to!} end={g.end} className={({ isActive }) => `item${isActive ? ' active' : ''}`}>
                    {g.label}
                  </NavLink>
                </li>
              ),
            )}
          </ul>
        </div>
        <div className="end">
          {session ? (
            <>
              <div className="who hide-sm">
                <b>{session.name ?? 'Signed in'}</b>
                {ROLE_LABEL[session.role] ?? session.role}
              </div>
              <Link className="cta" to={homeFor(session.role)}>
                <Icon name="user" size={16} /> {session.role === 'candidate' ? 'My portal' : 'My desk'}
              </Link>
              <button type="button" className="ghost" onClick={logout} aria-label="Sign out">
                <Icon name="log-out" size={16} />
                <span className="hide-sm">Sign out</span>
              </button>
            </>
          ) : (
            <>
              <Link className="ghost" to="/login">
                <Icon name="log-in" size={16} /> Sign in
              </Link>
              <Link className="cta" to="/register">
                Register
              </Link>
            </>
          )}
        </div>
      </div>
    </nav>
  );
}

function LatestNotice() {
  const { items } = useFeed();
  const notice = items[0];
  if (!notice) return null;
  return (
    <aside className="notice-bar" aria-label="Board announcement">
      <div className="wrap">
        <Link to={notice.to ?? '/notices'}>{notice.title}</Link>
        <Link to="/notices" className="all-notices">All notices <Icon name="arrow-right" size={16} /></Link>
      </div>
    </aside>
  );
}

/* ------------------------------------------------------------------ footer */
declare const __BUILD_DATE__: string;
function Footer() {
  const built = typeof __BUILD_DATE__ === 'string' ? __BUILD_DATE__ : new Date().toISOString();
  return (
    <footer className="pfoot">
      <div className="wrap">
        <div className="cols">
          <div className="about">
            <div className="row" style={{ marginBottom: 12 }}>
              <Emblem size={58} variant="light" />
              <div>
                <b style={{ color: '#fff', fontSize: '1.2rem' }}>ParikshaHub</b>
                <div style={{ fontSize: '0.8rem', color: '#9eaccb' }}>{BOARD}</div>
              </div>
            </div>
            <p>Applications, fee payment, admit cards, answer keys, objections and results for the recruitment examinations of the {BOARD} are handled on this portal only.</p>
          </div>
          <div>
            <h4>For candidates</h4>
            <Link to="/register">Register</Link>
            <Link to="/portal/application">Application form</Link>
            <Link to="/portal/admit-card">Admit card</Link>
            <Link to="/portal/answer-key">Answer key & objections</Link>
            <Link to="/results">Results</Link>
          </div>
          <div>
            <h4>The portal</h4>
            <Link to="/about">About</Link>
            <Link to="/about#safeguards">How results are protected</Link>
            <Link to="/notices">Notices</Link>
            <Link to="/verify">Verify an admit card</Link>
            <Link to="/login?as=staff">Officials’ login</Link>
          </div>
          <div>
            <h4>Contact</h4>
            <a href={`tel:${HELPLINE.replace(/-/g, '')}`}>
              <Icon name="phone" size={14} style={{ verticalAlign: '-2px' }} /> {HELPLINE} (toll-free)
            </a>
            <a href={`mailto:${HELP_EMAIL}`}>
              <Icon name="mail" size={14} style={{ verticalAlign: '-2px' }} /> {HELP_EMAIL}
            </a>
            <span style={{ fontSize: '0.84rem', color: '#9eaccb' }}>Monday to Saturday, 9:00 to 18:00 IST</span>
          </div>
        </div>
        <div className="bottom">
          <span>
            Operated for the <b>{BOARD}</b>
          </span>
          <span>
            Last updated: <b>{fmtDay(built)}</b>
          </span>
          <Link to="/about#accessibility">Accessibility</Link>
          <Link to="/help">Help</Link>
          <span style={{ marginLeft: 'auto' }}>Demonstration environment: every candidate, centre and department shown here is fictional.</span>
        </div>
      </div>
    </footer>
  );
}

/* ------------------------------------------------------------------ shells */
export function PublicShell() {
  return (
    <FeedProvider>
      <div className="site">
        <UtilityBar />
        <Masthead />
        <PrimaryNav />
        <LatestNotice />
        <main id="main" tabIndex={-1} className="site-main">
          <Outlet />
        </main>
        <Footer />
      </div>
    </FeedProvider>
  );
}

export interface Crumb {
  label: string;
  to?: string;
}
export function PageHead({ title, lede, crumbs, actions, icon }: { title: ReactNode; lede?: ReactNode; crumbs?: Crumb[]; actions?: ReactNode; icon?: IconName }) {
  return (
    <div className="pagehead">
      <div className="wrap">
        <nav className="crumbs" aria-label="Breadcrumb">
          <Link to="/">Home</Link>
          {(crumbs ?? []).map((c) => (
            <span key={c.label} className="row" style={{ gap: 6 }}>
              <Icon name="chevron-right" size={13} />
              {c.to ? <Link to={c.to}>{c.label}</Link> : <span aria-current="page">{c.label}</span>}
            </span>
          ))}
        </nav>
        <h1>
          {icon ? <Icon name={icon} size={30} /> : null}
          {title}
        </h1>
        {lede ? <p className="lede">{lede}</p> : null}
        {actions ? <div className="actions">{actions}</div> : null}
      </div>
    </div>
  );
}

/* candidate portal: a left rail like the dashboards of state PSC portals */
const RAIL: Array<{ to: string; label: string; icon: IconName; end?: boolean }> = [
  { to: '/portal', label: 'Dashboard', icon: 'home', end: true },
  { to: '/portal/application', label: 'My application', icon: 'clipboard' },
  { to: '/portal/fee', label: 'Fee & receipts', icon: 'credit-card' },
  { to: '/portal/admit-card', label: 'Admit card', icon: 'ticket' },
  { to: '/portal/answer-key', label: 'Answer key & objections', icon: 'key' },
  { to: '/portal/result', label: 'My result', icon: 'award' },
  { to: '/portal/notifications', label: 'Messages', icon: 'bell' },
];

export function PortalShell() {
  const app = useMyApplication();
  const { session } = useSession();
  const name = session?.name || app.data?.profile?.name || 'Candidate';
  const roll = app.data?.rollNo;
  return (
    <div className="pshell">
      <div className="wrap pshell-in">
        <aside className="prail" aria-label="Candidate portal">
          <div className="pcard">
            <div className="av" aria-hidden="true">
              {name.trim().charAt(0).toUpperCase()}
            </div>
            <div style={{ minWidth: 0 }}>
              <b className="nm">{name}</b>
              <span className="rl">
                {roll ? (
                  <>
                    Roll no. <span className="mono">{roll}</span>
                  </>
                ) : (
                  'Roll number assigned after submission'
                )}
              </span>
            </div>
          </div>
          <nav aria-label="Candidate services">
            {RAIL.map((r) => (
              <NavLink key={r.to} to={r.to} end={r.end} className={({ isActive }) => (isActive ? 'active' : '')}>
                <Icon name={r.icon} size={18} />
                {r.label}
              </NavLink>
            ))}
          </nav>
        </aside>
        <div className="pmain">
          <Outlet />
        </div>
      </div>
    </div>
  );
}

/* officials' portal */
const DESK_ICON: Record<string, IconName> = {
  '/console': 'activity',
  '/console/allocation': 'map-pin',
  '/console/cards': 'ticket',
  '/console/finance': 'wallet',
  '/console/scanning': 'scan',
  '/console/keys': 'key',
  '/console/results': 'award',
  '/console/checkin': 'user-check',
  '/console/helpdesk': 'headset',
  '/console/notifications': 'megaphone',
};

export function ConsoleShell() {
  const { session, logout } = useSession();
  const { exams, exam, setExamId } = useExam();
  const loc = useLocation();
  const nav = useNavigate();
  const [desksOpen, setDesksOpen] = useState(false);
  const desks = desksFor(session?.role);
  useExamClockSync(exam?.id ?? null);
  useEffect(() => setDesksOpen(false), [loc.pathname]);
  const signOut = useCallback(() => {
    logout();
    nav('/login?as=staff');
  }, [logout, nav]);
  return (
    <div className="cshell">
      <header className="ctop">
        <Link to={homeFor(session?.role)} className="brand">
          <Emblem size={36} variant="light" />
          <span>
            <b>ParikshaHub</b>
            <small>Officials’ portal</small>
          </span>
        </Link>
        <span className="sp" />
        {exams.length ? (
          <select value={exam?.id ?? ''} onChange={(e) => setExamId(e.target.value)} aria-label="Examination">
            {!exam && <option value="" disabled>Select an examination</option>}
            <ExamOptions exams={exams} />
          </select>
        ) : null}
        <div className="role">
          <b>{session?.name ?? 'Signed in'}</b>
          {ROLE_LABEL[session?.role ?? ''] ?? session?.role}
        </div>
        <button type="button" className="btn sm ghost csignout" onClick={signOut}>
          <Icon name="log-out" size={15} /> Sign out
        </button>
        <button type="button" className="btn sm ghost cdesk-toggle" aria-expanded={desksOpen} aria-controls="console-navigation" onClick={() => setDesksOpen((open) => !open)}>
          <Icon name={desksOpen ? 'x' : 'menu'} size={16} /> Desks
        </button>
      </header>
      <nav className="cside" id="console-navigation" aria-label="Officials’ desks" data-open={desksOpen}>
        <p className="cside-label">Desks</p>
        {desks.map((d) => (
          <NavLink key={d.to} to={d.to} end={d.to === '/console'} className={({ isActive }) => (isActive ? 'active' : '')} title={d.hint}>
            <Icon name={DESK_ICON[d.to] ?? 'grid'} size={17} />
            {d.label}
          </NavLink>
        ))}
        <p className="cside-label">Public site</p>
        <Link to="/">
          <Icon name="globe" size={17} /> Public site
        </Link>
        <Link to="/results">
          <Icon name="award" size={17} /> Public results page
        </Link>
      </nav>
      <main className="cmain" id="main" tabIndex={-1}>
        <Outlet />
      </main>
    </div>
  );
}

export function ConsoleHead({ title, lede, actions }: { title: ReactNode; lede?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="chead">
      <h1>{title}</h1>
      {actions ? <div className="actions">{actions}</div> : null}
      {lede ? <p className="lede">{lede}</p> : null}
    </div>
  );
}
