/* The "service unavailable" page and the app-level error boundary. It must work above the router's shells, so it brings its own header. */
import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { CopyButton } from '../../ui/comp';
import { Emblem } from '../../ui/graphics';
import { BOARD } from '../../ui/shell';
import { ContactLines } from './infokit';
import './unavailable.css';

interface UnavailableProps {
  /** headline; the default says plainly that the service is unavailable */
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
 * The calm "this part is unavailable" state of the GOV.UK pattern: what happened, what happened to what you entered,
 * when to try again, whom to call, and a reference to quote. No red, no jargon. Plain links, so it also works above the router.
 */
export function ServiceUnavailable({ title = 'Sorry, the service is unavailable', error, reference, onRetry, retryLabel = 'Try again', children, level = 'h1' }: UnavailableProps) {
  const ref = reference ?? (error instanceof ApiError ? error.traceId : undefined);
  const H = level;
  const Sub = level === 'h1' ? 'h2' : 'h3';
  return (
    <section className="unavail" aria-labelledby="unavail-h" role="alert">
      <H id="unavail-h">{title}</H>
      <p className="unavail-lead">You cannot use this part of the portal for the moment. This is a problem on our side, not something you did.</p>
      <p>
        <b>Try again in a few minutes.</b> We cannot say yet when it will be working again; this page does not retry by itself.
      </p>
      {children}
      <div className="unavail-actions">
        {onRetry ? (
          <button type="button" className="btn" onClick={onRetry}>
            {retryLabel}
          </button>
        ) : null}
        <a className="btn outline" href="/">
          Go to the home page
        </a>
      </div>
      <Sub className="unavail-h">What has happened to what you entered</Sub>
      <p>Anything you submitted and were shown a confirmation for is saved: an application, a payment, an objection. Something you were still typing on this page is not, so keep a copy of anything long.</p>
      <Sub className="unavail-h">If it keeps happening</Sub>
      <ContactLines />
      {ref ? (
        <p className="unavail-ref">
          Reference for the helpdesk: <code>{ref}</code> <CopyButton text={ref} label="Copy" />
        </p>
      ) : null}
    </section>
  );
}

/** A code-split chunk that no longer exists on the server means the portal was updated while the page was open. */
const isStaleChunk = (e: Error): boolean => /dynamically imported module|importing a module script failed|loading chunk|chunkloaderror/i.test(`${e.name} ${e.message}`);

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
    const { error, reference } = this.state;
    if (!error) return this.props.children;
    const stale = isStaleChunk(error);
    return (
      <div className="unavail-page">
        <header className="unavail-bar">
          <div className="wrap">
            <a href="/" aria-label="ParikshaHub home">
              <Emblem size={40} variant="light" />
              <span>
                <b>ParikshaHub</b>
                <small>{BOARD}</small>
              </span>
            </a>
          </div>
        </header>
        <main id="main" tabIndex={-1} className="wrap unavail-main">
          <ServiceUnavailable title={stale ? 'The portal has been updated' : 'Sorry, there is a problem with the service'} reference={reference} onRetry={() => window.location.reload()} retryLabel="Reload this page">
            {stale ? <p>A newer version of the portal was released while this page was open. Reloading brings it up to date; nothing you submitted is lost.</p> : null}
          </ServiceUnavailable>
        </main>
      </div>
    );
  }
}
