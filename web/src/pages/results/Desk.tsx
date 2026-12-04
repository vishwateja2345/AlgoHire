import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { serverNow } from '../../lib/api';
import { fmtDay, fmtHm } from '../../lib/format';
import { Alert, Btn, Field } from '../../ui/comp';
import { FlipClock, SealedCover } from '../../ui/graphics';
import { HELPLINE } from '../../ui/shell';
import { fmtWhen } from './model';
import './results.css';

/* ------------------------------------------------------------------ what the visitor typed */
export interface Creds {
  roll: string;
  /** YYYY-MM-DD */
  dob: string;
}
export type Outcome =
  | { kind: 'idle' }
  | { kind: 'wait'; publishAt?: string | null }
  | { kind: 'nomatch' }
  | { kind: 'noresult'; revision?: number }
  | { kind: 'limited' }
  | { kind: 'error'; error: unknown };

export const declaredAt = (ms: number): string => `${fmtHm(ms)} IST, ${fmtDay(ms)}`;

/* ------------------------------------------------------------------ the cover and the clock */
const THRESHOLDS = [3600, 1800, 600, 300, 180, 60, 30, 10, 5, 3, 2, 1, 0];
const SAYS: Record<number, string> = { 3600: 'One hour to go.', 1800: '30 minutes to go.', 600: '10 minutes to go.', 300: '5 minutes to go.', 180: '3 minutes to go.', 60: '1 minute to go.', 30: '30 seconds to go.', 10: '10 seconds to go.', 5: '5 seconds.', 3: '3 seconds.', 2: '2 seconds.', 1: '1 second.', 0: 'The result is now open.' };

/** A countdown is read out only at a few thresholds, so a screen reader is not interrupted every second. */
function useAnnouncement(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const key = s > 3600 ? -1 : (THRESHOLDS.filter((t) => s <= t).pop() ?? -1);
  return useMemo(() => (key < 0 ? '' : (SAYS[key] ?? '')), [key]);
}

/**
 * The sealed cover. It follows the Board's server clock: at zero it opens (a pure CSS state switch), whatever the gate says a moment later.
 */
export function DeskArt({ state, publishMs, now }: { state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE'; publishMs: number | null; now: number }) {
  const left = publishMs ? publishMs - now : 0;
  const sealed = state === 'NOT_ANNOUNCED' || (state === 'ANNOUNCED' && left > 0);
  const caption = state === 'NOT_ANNOUNCED' ? 'Not announced' : state === 'ANNOUNCED' && publishMs ? `Opens ${fmtHm(publishMs)}` : 'Declared';
  return (
    <div className="desk-art">
      <div className="desk-cover">
        <SealedCover state={sealed ? 'sealed' : 'open'} caption={caption} headline="RESULT" />
      </div>
    </div>
  );
}

/**
 * The clock (or the declared time) at the top of the desk's main column. The clock follows the Board's server, never the device; the
 * block keeps its height in every state, so nothing moves when the gate flips.
 */
export function DeskStat({ state, publishMs, now, publishedAt, revision }: { state: 'NOT_ANNOUNCED' | 'ANNOUNCED' | 'LIVE'; publishMs: number | null; now: number; publishedAt?: string; revision?: number }) {
  const left = publishMs ? publishMs - now : 0;
  const spoken = useAnnouncement(state === 'ANNOUNCED' ? left : 3601_000);
  return (
    <div className="desk-stat">
      {state === 'ANNOUNCED' && publishMs ? (
        <>
          <span className="k">Result opens at {declaredAt(publishMs)}</span>
          <FlipClock ms={Math.max(0, left)} size="lg" />
          <p className="desk-clock-note">Sealed until then: nobody, the Board included, can see any result before this minute. The clock follows the Board’s server, not your device.</p>
          <p className="sr-only" role="status" aria-live="polite">
            {spoken}
          </p>
        </>
      ) : state === 'LIVE' ? (
        <>
          <span className="k">Result declared</span>
          <b>{publishedAt ? fmtWhen(publishedAt) : 'Declared'}</b>
          <p className="desk-clock-note">
            Everyone saw their result at this minute; nothing was visible to anyone before it.{revision ? ` Showing revision ${revision}.` : ''}
          </p>
        </>
      ) : (
        <>
          <span className="k">Result date</span>
          <b>To be announced</b>
          <p className="desk-clock-note">Nothing is visible to anyone, the Board included, until a date is announced and its minute arrives.</p>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the lookup form */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad2 = (n: number | string): string => String(n).padStart(2, '0');
export const ROLL_RE = /^[A-Z0-9]{8,12}$/;

/** the date exists and is not in the future */
function validDob(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && t.getTime() <= serverNow();
}

interface FormProps {
  /** ANNOUNCED: the form is "get ready"; LIVE: it fetches the result */
  mode: 'ANNOUNCED' | 'LIVE';
  armed: boolean;
  busy: boolean;
  /** seconds left of a rate-limit wait */
  cooldown: number;
  /** the minute, for the "get ready" wording */
  publishMs: number | null;
  outcome: Outcome;
  fill?: { roll: string; dob: string; nonce: number } | null;
  onSubmit: (c: Creds) => void;
  onDisarm: () => void;
  onRetry: () => void;
}

export function LookupForm({ mode, armed, busy, cooldown, publishMs, outcome, fill, onSubmit, onDisarm, onRetry }: FormProps) {
  const [roll, setRoll] = useState('');
  const [day, setDay] = useState('');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [touched, setTouched] = useState(false);
  const rollRef = useRef<HTMLInputElement>(null);
  const dayRef = useRef<HTMLSelectElement>(null);
  const dobId = useId();

  useEffect(() => {
    if (!fill) return;
    setRoll(fill.roll);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fill.dob);
    setYear(m ? m[1]! : '');
    setMonth(m ? String(Number(m[2])) : '');
    setDay(m ? String(Number(m[3])) : '');
    setTouched(false);
  }, [fill?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const thisYear = new Date(serverNow()).getFullYear();
  const years = useMemo(() => Array.from({ length: 56 }, (_, i) => thisYear - 16 - i), [thisYear]);
  const dobState = !day || !month || !year ? 'incomplete' : validDob(Number(year), Number(month), Number(day)) ? 'ok' : 'invalid';
  const rollOk = ROLL_RE.test(roll);
  const rollError = touched && !rollOk ? 'Enter the roll number printed on your admit card: 8 to 12 letters and digits.' : undefined;
  const dobError = touched && dobState !== 'ok' ? (dobState === 'invalid' ? 'That date does not exist. Check the day and the month.' : 'Choose the day, month and year of birth.') : undefined;
  const locked = armed || busy || cooldown > 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!rollOk) return rollRef.current?.focus();
    if (dobState !== 'ok') return dayRef.current?.focus();
    onSubmit({ roll, dob: `${year}-${pad2(month)}-${pad2(day)}` });
  };

  return (
    <form className="lk" onSubmit={submit} noValidate aria-label={mode === 'ANNOUNCED' ? 'Get ready for the result' : 'Look up your result'}>
      <Field label="Roll number" hint="As printed on your admit card" error={rollError} className="lk-roll">
        <input
          ref={rollRef}
          value={roll}
          onChange={(e) => setRoll(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12))}
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={12}
          disabled={locked}
          aria-invalid={rollError ? true : undefined}
          placeholder="Roll number"
        />
      </Field>
      <fieldset className={`lk-dob ${dobError ? 'invalid' : ''}`} disabled={locked} aria-describedby={dobError ? `${dobId}-e` : undefined}>
        <legend>Date of birth</legend>
        <div className="lk-dob-row">
          <label>
            <span className="sr-only">Day</span>
            <select ref={dayRef} value={day} onChange={(e) => setDay(e.target.value)} autoComplete="bday-day" aria-invalid={dobError ? true : undefined}>
              <option value="">Day</option>
              {Array.from({ length: 31 }, (_, i) => (
                <option key={i} value={i + 1}>
                  {pad2(i + 1)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">Month</span>
            <select value={month} onChange={(e) => setMonth(e.target.value)} autoComplete="bday-month" aria-invalid={dobError ? true : undefined}>
              <option value="">Month</option>
              {MONTHS.map((m, i) => (
                <option key={m} value={i + 1}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">Year</span>
            <select value={year} onChange={(e) => setYear(e.target.value)} autoComplete="bday-year" aria-invalid={dobError ? true : undefined}>
              <option value="">Year</option>
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </label>
        </div>
        {dobError ? (
          <span className="error" id={`${dobId}-e`} role="alert">
            {dobError}
          </span>
        ) : (
          <span className="hint">As in your application</span>
        )}
      </fieldset>

      {armed ? (
        <Alert tone="ok" title="You are set">
          <span role="status">
            Keep this page open. Your result opens by itself at <b>{publishMs ? fmtHm(publishMs) : 'the announced minute'} IST</b>. The page checks the Board’s clock every second and asks for your result once, at the minute.
          </span>
          <div style={{ marginTop: 8 }}>
            <Btn size="sm" variant="outline" onClick={onDisarm}>
              Change my details
            </Btn>
          </div>
        </Alert>
      ) : (
        <div className="lk-go">
          <Btn type="submit" size="lg" busy={busy} disabled={cooldown > 0} iconRight="arrow-right">
            {mode === 'ANNOUNCED' ? 'Get ready: open my result at the minute' : 'Show my result'}
          </Btn>
          {cooldown > 0 ? <span className="muted small" role="status">Try again in {cooldown} s.</span> : null}
        </div>
      )}

      <div aria-live="polite" className="lk-out">
        <OutcomeNote outcome={outcome} cooldown={cooldown} onRetry={onRetry} />
      </div>
    </form>
  );
}

function OutcomeNote({ outcome, cooldown, onRetry }: { outcome: Outcome; cooldown: number; onRetry: () => void }) {
  switch (outcome.kind) {
    case 'nomatch':
      return (
        <Alert tone="warn" title="No record matches">
          Check the roll number and the date of birth: both must be exactly as in your application. For privacy we do not say which of the two is wrong. If both are right and this message stays, call the helpline on {HELPLINE}.
        </Alert>
      );
    case 'noresult':
      return (
        <Alert tone="info" title="Your record is here, but no result is published for it">
          Your roll number and date of birth match, but revision {outcome.revision ?? 'now live'} has no row for you. That happens when an answer sheet is held for review or attendance has not been recorded. The helpdesk can see the reason on your timeline: call {HELPLINE} with your roll number.
        </Alert>
      );
    case 'limited':
      return (
        <Alert tone="warn" title="Too many attempts from this connection">
          Please wait about a minute before trying again{cooldown > 0 ? ` (${cooldown} s left)` : ''}. This limit protects every candidate’s record.
        </Alert>
      );
    case 'wait':
      return (
        <Alert tone="info" title="The result is not published yet">
          {outcome.publishAt ? `It opens at ${declaredAt(Date.parse(outcome.publishAt))}.` : 'No time has been announced yet.'} Nothing has been sent to your browser.
        </Alert>
      );
    case 'error':
      return (
        <Alert tone="warn" title="The result service did not answer">
          <span>{outcome.error instanceof Error ? outcome.error.message : 'Something went wrong.'}</span>
          {(outcome.error as { traceId?: string })?.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem' }}>Reference {(outcome.error as { traceId?: string }).traceId}</span> : null}
          <div style={{ marginTop: 8 }}>
            <Btn size="sm" variant="outline" icon="refresh" onClick={onRetry}>
              Try again
            </Btn>
          </div>
        </Alert>
      );
    default:
      return null;
  }
}

/** What to have ready: the two things the lookup asks for, and what it does not need. */
export function Preflight({ publishMs, live }: { publishMs: number | null; live: boolean }) {
  return (
    <div className="preflight">
      <h4>What you will need</h4>
      <ul>
        <li>Your roll number, as printed on your admit card.</li>
        <li>Your date of birth, as in your application.</li>
        <li>A browser and a connection. You do not need to sign in{live ? '' : '; you can also enter your details above ahead of time'}.</li>
      </ul>
      {!live && publishMs ? (
        <p className="muted small">
          Results open for everyone at the same instant, {declaredAt(publishMs)}. Opening the page early gives you no advantage and the page asks for your result only once the minute has come. Helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.
        </p>
      ) : (
        <p className="muted small">Helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.</p>
      )}
    </div>
  );
}
