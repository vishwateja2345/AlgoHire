import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ApiError } from '../../lib/api';
import { useDocTitle } from '../../lib/hooks';
import { CopyButton } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { PageHead } from '../../ui/shell';
import { ContactLines } from './infokit';
import './info.css';

/* ------------------------------------------------------------------ service unavailable */
interface UnavailableProps {
  /** headline; the default says plainly that the part of the portal is unavailable */
  title?: string;
  /** what failed (an ApiError carries the trace id the helpdesk can look up) */
  error?: unknown;
  /** a reference to quote when no ApiError is at hand */
  reference?: string;
  onRetry?: () => void;
  retryLabel?: string;
  /** one more paragraph, specific to the place it is shown */
  children?: ReactNode;
  /** `h1` for a whole page, `h2` when it replaces a section */
  level?: 'h1' | 'h2';
}

/**
 * The calm "this part is unavailable" state: what happened to your answers, what to try, whom to call, and a reference.
 * No red, no jargon. It uses plain links so it also works above the router (inside the error boundary).
 */
export function ServiceUnavailable({ title = 'Sorry, this part of the portal is unavailable', error, reference, onRetry, retryLabel = 'Try again', children, level = 'h1' }: UnavailableProps) {
  const ref = reference ?? (error instanceof ApiError ? error.traceId : undefined);
  const H = level;
  return (
    <section className="unavail" aria-labelledby="unavail-h" role="alert">
      <H id="unavail-h">{title}</H>
      <p>We could not complete this just now. It is a problem on our side, not something you did. We do not know yet when it will be fixed, so try again in a few minutes.</p>
      {children}
      <h3>What has happened to what you entered</h3>
      <p>Anything you submitted and were shown a confirmation for is saved. Something you were still typing on this page may not be, so keep a copy of anything long.</p>
      <div className="row" style={{ margin: '4px 0 18px' }}>
        {onRetry ? (
          <button type="button" className="btn" onClick={onRetry}>
            <Icon name="refresh" size={17} /> {retryLabel}
          </button>
        ) : null}
        <a className="btn outline" href="/">
          Go to the home page
        </a>
      </div>
      <h3>You could try</h3>
      <ul className="plain-list">
        <li>
          <a href="/notices">Notices</a>, which are public and need no login
        </li>
        <li>
          <a href="/help">Help and FAQs</a>, including where your admit card is
        </li>
        <li>
          <a href="/results">The results page</a>
        </li>
      </ul>
      <h3>If it keeps happening</h3>
      <ContactLines />
      {ref ? (
        <p className="unavail-ref">
          Reference for the helpdesk: <code>{ref}</code> <CopyButton text={ref} label="Copy" />
        </p>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ the error boundary the app can adopt */
interface BoundaryProps {
  children: ReactNode;
  /** when this changes (for example the pathname) a shown error is cleared, so leaving the broken page recovers the app */
  resetKey?: string;
}
interface BoundaryState {
  error: Error | null;
  reference: string;
}

/**
 * Catches a render error anywhere below it and shows `ServiceUnavailable` instead of a white page.
 * `<AppErrorBoundary resetKey={pathname}>` around the routes is enough; it needs no providers.
 */
export class AppErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, reference: '' };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error, reference: `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}` };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ParikshaHub] the page failed to draw (${this.state.reference})`, error, info.componentStack);
  }

  componentDidUpdate(prev: BoundaryProps): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null, reference: '' });
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="wrap info-page" style={{ maxWidth: 760, paddingTop: 40 }}>
        <ServiceUnavailable title="Sorry, this page could not be shown" reference={this.state.reference} onRetry={() => window.location.reload()} retryLabel="Reload this page" />
      </div>
    );
  }
}

/* ------------------------------------------------------------------ 404 */
const WHERE: Array<{ h: string; links: Array<{ to: string; label: string }> }> = [
  {
    h: 'Candidates',
    links: [
      { to: '/register', label: 'Register' },
      { to: '/portal/application', label: 'My application' },
      { to: '/portal/fee', label: 'Pay the fee' },
      { to: '/portal/admit-card', label: 'My admit card' },
      { to: '/portal/answer-key', label: 'Answer key and objections' },
      { to: '/portal/result', label: 'My result' },
    ],
  },
  {
    h: 'Everyone',
    links: [
      { to: '/notices', label: 'Notices' },
      { to: '/results', label: 'Results' },
      { to: '/verify', label: 'Check an admit card' },
      { to: '/help', label: 'Help, and where is my admit card' },
      { to: '/about', label: 'About the portal' },
    ],
  },
  {
    h: 'Officials and departments',
    links: [
      { to: '/login?as=staff', label: 'Officials’ login' },
      { to: '/dept', label: 'Department portal' },
    ],
  },
];

export default function NotFound() {
  useDocTitle('Page not found');
  const { pathname } = useLocation();
  return (
    <>
      <PageHead title="Page not found" crumbs={[{ label: 'Page not found' }]} />
      <div className="wrap info-page nf">
        <p className="nf-code" aria-hidden="true">
          Error 404
        </p>
        <h2 className="nf-h">Sorry, we cannot find that page</h2>
        <p>
          The address <code className="nf-path">{pathname}</code> does not exist on this portal. If you typed it, check it for mistakes. If you followed a link, the page may have moved: start from one of the places below.
        </p>
        <div className="nf-where">
          {WHERE.map((g) => (
            <div key={g.h}>
              <h3>{g.h}</h3>
              <ul className="plain-list">
                {g.links.map((l) => (
                  <li key={l.to}>
                    <Link to={l.to}>{l.label}</Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <p className="muted small">If a link on this portal brought you here, please tell the helpdesk which one.</p>
        <ContactLines />
      </div>
    </>
  );
}
