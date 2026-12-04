export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public traceId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/*
 * What a person is told when a request fails. Servers answer with codes and developer wording ("upstream not reachable",
 * "no route GET /x", a driver message); the screen shows a short sentence about what happened and what to do instead, and the
 * reference (trace id) a helpdesk can look up. Messages the services wrote for people (a conflict such as "the answer key has
 * changed") are kept; anything that reads like plumbing is replaced by a plain sentence for its kind of failure.
 */

export type ErrorKind = 'offline' | 'busy' | 'session' | 'denied' | 'missing' | 'limited' | 'rejected' | 'server';

export interface ErrorView {
  kind: ErrorKind;
  /** one or two sentences for the screen */
  text: string;
  /** trying again may help without changing anything */
  retryable: boolean;
  /** the id a helpdesk can look up */
  reference?: string;
}

const PLUMBING = /no route|internal|econn|enotfound|fetch failed|failed to fetch|networkerror|network error|timeout|timed out|socket|upstream|circuit|broker|rabbit|redis|postgres|pool|database|connection|stack|undefined|\bnull\b|\bsql\b|drizzle|jwt|\bat [\w.]+\(|[a-z]+\.[a-z]+\.[a-z]+|_[A-Z]{2,}/i;

const sentence = (s: string): string => {
  const t = s.trim().replace(/\s+/g, ' ');
  if (!t) return t;
  const cap = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(cap) ? cap : `${cap}.`;
};

/** A server message is shown only when it was written for a person: short, no identifiers, no plumbing words. */
const forPeople = (m: string | undefined): string | null => (m && m.length <= 160 && !PLUMBING.test(m) ? sentence(m) : null);

export function describeError(error: unknown): ErrorView {
  const e = error instanceof ApiError ? error : null;
  const reference = e?.traceId;
  const offline = typeof navigator !== 'undefined' && 'onLine' in navigator && navigator.onLine === false;
  const status = e ? e.status : error instanceof TypeError || offline ? 0 : -1;
  const code = e?.code ?? '';

  if (status === 0) return { kind: 'offline', text: 'We could not reach the server. Check your internet connection and try again.', retryable: true, reference };
  if (status === 401) return { kind: 'session', text: 'Your session has ended. Please sign in again.', retryable: false, reference };
  if (status === 403) return { kind: 'denied', text: 'Your account does not have access to this.', retryable: false, reference };
  if (status === 429) return { kind: 'limited', text: 'Too many attempts. Please wait a minute and try again.', retryable: true, reference };
  if (status === 408 || status === 502 || status === 503 || status === 504 || /^(BUSY|UPSTREAM_UNAVAILABLE|BROKER_MGMT_UNAVAILABLE)$/.test(code)) {
    return { kind: 'busy', text: 'This service is busy or restarting. Please try again in a moment.', retryable: true, reference };
  }
  if (status === 404) {
    const own = code && code !== 'NOT_FOUND' ? forPeople(e?.message) : null;
    return { kind: 'missing', text: own ?? 'We could not find what you asked for.', retryable: false, reference };
  }
  if (status >= 400 && status < 500) {
    return { kind: 'rejected', text: forPeople(e?.message) ?? 'This could not be completed. Check what you entered and try again.', retryable: false, reference };
  }
  if (status >= 500) return { kind: 'server', text: 'Something went wrong on our side. Please try again; if it continues, quote the reference below to the helpdesk.', retryable: true, reference };

  const own = error instanceof Error ? forPeople(error.message) : null;
  return { kind: 'server', text: own ?? 'Something went wrong. Please try again.', retryable: true, reference };
}
