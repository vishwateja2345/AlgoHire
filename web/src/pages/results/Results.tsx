import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, api, serverNow } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount } from '../../lib/format';
import { useResultsGate } from '../../lib/gate';
import { useDocTitle } from '../../lib/hooks';
import { MOCK } from '../../lib/mockflag';
import { useMyApplication } from '../../lib/portal';
import { useSession } from '../../lib/session';
import { Accordion, Alert, Badge, Btn, DateBadge, Panel, Skeleton } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { HELPLINE, PageHead, resultNoteTitle, useFeed } from '../../ui/shell';
import { DeskArt, DeskStat, LookupForm, Preflight, declaredAt } from './Desk';
import type { Creds, Outcome } from './Desk';
import { ResultStage } from './Stage';
import { fmtWhen, normaliseDoc } from './model';
import type { ResultDoc } from './model';
import './results.css';

/* ------------------------------------------------------------------ sandbox helpers (mock mode only) */
const SANDBOX: Array<{ label: string; note: string; roll: string; dob: string }> = [
  { label: 'Selected (the demo candidate)', note: 'Revision 1: selected; revision 2 (correction): marks and rank move, still selected.', roll: 'SG26000123', dob: '2000-03-14' },
  { label: 'Not selected', note: 'Unaffected by the correction: “No change for you”.', roll: 'SG26000456', dob: '1998-07-22' },
  { label: 'Gains a selection in the correction', note: 'Not selected in revision 1, selected in revision 2.', roll: 'SG26000501', dob: '1999-11-03' },
  { label: 'Loses a selection in the correction', note: 'Selected in revision 1, not selected in revision 2.', roll: 'SG26000777', dob: '1997-01-30' },
  { label: 'Record without a result', note: 'Roll number and date of birth match, but no row is published.', roll: 'SG26000999', dob: '2001-05-09' },
  { label: 'Rate limited', note: 'Answers 429 Too many attempts.', roll: 'SG26000429', dob: '1999-01-01' },
  { label: 'Unknown roll number', note: 'Answers the generic 404.', roll: 'SG26009999', dob: '1999-01-01' },
];

function Sandbox({ onPick }: { onPick: (c: Creds) => void }) {
  return (
    <details className="sandbox">
      <summary>Sandbox: try a sample candidate</summary>
      <ul>
        {SANDBOX.map((s) => (
          <li key={s.roll}>
            <Btn size="sm" variant="outline" onClick={() => onPick({ roll: s.roll, dob: s.dob })}>
              {s.label}
            </Btn>
            <span className="mono">{s.roll}</span>
            <span className="muted">{s.note}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** a signed-in candidate can fill the form from their own application */
function FromApplication({ onPick }: { onPick: (c: Creds) => void }) {
  const app = useMyApplication();
  const roll = app.data?.rollNo;
  const dob = app.data?.profile?.dob;
  if (!roll || !dob) return null;
  return (
    <Btn size="sm" variant="ghost" icon="user" onClick={() => onPick({ roll, dob })}>
      Fill in from my application
    </Btn>
  );
}

/* ------------------------------------------------------------------ the desk */
function ResultDesk() {
  const { exam } = useExam();
  const ex = useExamPath();
  const { session } = useSession();
  const { gate, q: gateQ, now, publishMs } = useResultsGate();
  const [creds, setCreds] = useState<Creds | null>(null);
  const [armed, setArmed] = useState(false);
  const [doc, setDoc] = useState<ResultDoc | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const [until, setUntil] = useState(0);
  const [fill, setFill] = useState<{ roll: string; dob: string; nonce: number } | null>(null);
  const sent = useRef(false);
  const tries = useRef(0);
  const revisionNow = useRef<number | undefined>(undefined);
  revisionNow.current = gate?.revision;

  const lookup = useCallback(
    async (c: Creds) => {
      const path = ex('/results/lookup');
      if (!path) return;
      setBusy(true);
      try {
        const raw = await api<unknown>(path, { body: { rollNo: c.roll, dob: c.dob }, anonymous: true });
        setDoc(normaliseDoc(raw));
        setOutcome({ kind: 'idle' });
        setArmed(false);
      } catch (e) {
        if (e instanceof ApiError && e.status === 425) {
          setOutcome({ kind: 'wait', publishAt: (e.details as { publishAt?: string | null } | undefined)?.publishAt });
        } else {
          setArmed(false);
          sent.current = false;
          if (e instanceof ApiError && e.status === 404) setOutcome(e.code === 'RESULT_NOT_FOUND' ? { kind: 'noresult', revision: revisionNow.current } : { kind: 'nomatch' });
          else if (e instanceof ApiError && e.status === 429) {
            setUntil(serverNow() + 60_000);
            setOutcome({ kind: 'limited' });
          } else setOutcome({ kind: 'error', error: e });
        }
      } finally {
        setBusy(false);
      }
    },
    [ex],
  );

  // armed before the minute: the page asks for the result ONCE, the moment the gate says LIVE
  useEffect(() => {
    if (!armed || !creds || gate?.state !== 'LIVE' || sent.current || doc) return;
    sent.current = true;
    tries.current = 0;
    void lookup(creds);
  }, [armed, creds, gate?.state, doc, lookup]);

  // the gate says LIVE but this replica's clock is a beat behind (425): wait a second and ask again, a bounded number of times
  useEffect(() => {
    if (outcome.kind !== 'wait' || !creds || gate?.state !== 'LIVE' || tries.current >= 30) return;
    const t = window.setTimeout(() => {
      tries.current += 1;
      void lookup(creds);
    }, 1000);
    return () => window.clearTimeout(t);
  }, [outcome, creds, gate?.state, lookup]);

  const submit = (c: Creds) => {
    setOutcome({ kind: 'idle' });
    setCreds(c);
    if (gate?.state === 'ANNOUNCED') {
      sent.current = false;
      setArmed(true);
    } else {
      tries.current = 0;
      void lookup(c);
    }
  };
  const disarm = () => {
    setArmed(false);
    sent.current = false;
  };
  const another = () => {
    setDoc(null);
    setCreds(null);
    setArmed(false);
    sent.current = false;
    setOutcome({ kind: 'idle' });
  };
  const pick = (c: Creds) => setFill({ ...c, nonce: Date.now() });
  const cooldown = Math.max(0, Math.ceil((until - now) / 1000));

  if (!gate) {
    if (gateQ.error)
      return (
        <Alert tone="warn" title="The result service is not reachable right now">
          <p>Nothing has been lost, and nothing about your result has changed. The result page is served from a read-only copy of the results that is built to stay up when other parts of the system are down, so this is most likely your connection or a short interruption.</p>
          <p>Try again in a minute. If it keeps failing, call the helpline on {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.</p>
          <Btn size="sm" variant="outline" icon="refresh" onClick={() => void gateQ.reload()}>
            Try again
          </Btn>
        </Alert>
      );
    return (
      <div className="card">
        <div className="card-body">
          <Skeleton lines={6} h={22} />
        </div>
      </div>
    );
  }

  if (doc) {
    const newer = gate.state === 'LIVE' && typeof gate.revision === 'number' && gate.revision > doc.revision;
    return (
      <ResultStage
        doc={doc}
        via="dob"
        onBack={another}
        banner={
          newer ? (
            <Alert tone="info" title={`Revision ${gate.revision} has been published`}>
              <span>The Board has published a correction since you opened your result.</span>
              <div style={{ marginTop: 8 }}>
                <Btn size="sm" busy={busy} onClick={() => creds && void lookup(creds)}>
                  Show my updated result
                </Btn>
              </div>
            </Alert>
          ) : null
        }
      />
    );
  }

  const state = gate.state;
  const live = state === 'LIVE';
  const left = publishMs ? publishMs - now : 0;
  return (
    <section className="card desk" data-state={state} aria-labelledby="desk-title">
      <header className="desk-head">
        <h2 id="desk-title">Result desk</h2>
        {state === 'LIVE' ? (
          <Badge tone="ok" icon="check-circle">
            Declared
          </Badge>
        ) : state === 'ANNOUNCED' ? (
          <Badge tone="warn" icon="lock">
            Sealed
          </Badge>
        ) : (
          <Badge>Not announced</Badge>
        )}
      </header>
      <div className="desk-body">
        <DeskArt state={state} publishMs={publishMs} now={now} />
        <div className="desk-main">
          <DeskStat state={state} publishMs={publishMs} now={now} publishedAt={gate.publishedAt} revision={gate.revision} />
          {state === 'NOT_ANNOUNCED' ? (
            <>
              <h3>The result date has not been announced</h3>
              <p>
                The Board has not yet fixed the day and the minute at which the result of {exam?.name ?? 'this examination'} will be declared. Until it does, no result is visible to anyone: not to candidates, and not to the Board’s own staff.
              </p>
              <h4>What will happen</h4>
              <ol className="desk-steps">
                <li>The Board announces the date and the minute. It appears on this page, on the notice board and in the ticker at the top of every page.</li>
                <li>This page then counts down to that minute on the Board’s server clock. You can enter your roll number and date of birth in advance.</li>
                <li>At the minute your result opens by itself, for every candidate at the same instant, and a message goes to each candidate by SMS or WhatsApp.</li>
              </ol>
              <p className="muted small">
                Questions about the date: helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST. <Link to="/notices">Notice board</Link>
              </p>
            </>
          ) : (
            <>
              <div className="desk-intro">
                {state === 'ANNOUNCED' && publishMs ? (
                  <>
                    <h3>Get ready for your result</h3>
                    {left <= 0 ? (
                      <p role="status" style={{ color: 'var(--green-700)', fontWeight: 600 }}>
                        The announced minute has arrived. Waiting for the Board’s server to confirm; this takes a second or two.
                      </p>
                    ) : (
                      <p>Enter your details now. The page opens your result by itself at the minute, for you and for every other candidate at the same instant.</p>
                    )}
                  </>
                ) : (
                  <>
                    <h3>Check your result</h3>
                    <p>Enter your roll number and date of birth to see your marks, rank, selection and every revision of your result.</p>
                  </>
                )}
              </div>
              <LookupForm
                mode={live ? 'LIVE' : 'ANNOUNCED'}
                armed={armed}
                busy={busy}
                cooldown={cooldown}
                publishMs={publishMs}
                outcome={outcome}
                fill={fill}
                onSubmit={submit}
                onDisarm={disarm}
                onRetry={() => creds && void lookup(creds)}
              />
              {session?.role === 'candidate' ? (
                <div className="row" style={{ marginTop: 12 }}>
                  <FromApplication onPick={pick} />
                  <Link className="small" to="/portal/result">
                    Signed in? Open your result in your portal; no date of birth needed.
                  </Link>
                </div>
              ) : null}
              <Preflight publishMs={publishMs} live={live} />
              {MOCK ? <Sandbox onPick={pick} /> : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ sidebar */
function Notifications() {
  const { notes } = useFeed();
  const { exam } = useExam();
  const { gate, publishMs } = useResultsGate();
  const name = exam?.name ?? 'the examination';
  return (
    <Panel title="Result notifications" icon="megaphone" dense>
      <div className="side-notes">
        {notes.length === 0 && gate?.state === 'ANNOUNCED' && publishMs ? (
          <div className="notice">
            <DateBadge iso={publishMs} tone="sun" />
            <div>
              <div className="t">{resultNoteTitle({ revision: 1 }, name)}</div>
              <div className="m">
                <Badge tone="warn">Scheduled</Badge>
                <span>To be published {declaredAt(publishMs)}</span>
              </div>
            </div>
          </div>
        ) : notes.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No result notification has been published yet. The first one appears here at the announced minute.
          </p>
        ) : (
          notes.map((n) => {
            const at = Date.parse(n.publishedAt ?? n.publishAt ?? '');
            return (
              <div className="notice" key={n.revision}>
                <DateBadge iso={at || Date.now()} tone={n.revision > 1 ? 'sun' : 'blue'} />
                <div>
                  <div className="t">{resultNoteTitle(n, name)}</div>
                  <div className="m">
                    <span>{at ? fmtWhen(at) : ''}</span>
                  </div>
                  {n.reason && n.revision > 1 ? <div className="m">Reason: {n.reason}</div> : null}
                  <div className="chips">
                    {n.changedCount ? <span className="chip warn">{fmtCount(n.changedCount)} results changed</span> : null}
                    {n.keyVersion && n.specVersion ? (
                      <span className="chip">
                        Key v{n.keyVersion} · normalisation v{n.specVersion}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </Panel>
  );
}

function HowToRead() {
  return (
    <Panel title="How to read your result" icon="book" dense>
      <Accordion
        items={[
          {
            q: 'Raw marks and normalised marks',
            a: (
              <>
                <p>Each correct answer earns 1 mark, each wrong answer loses 0.25 and an unattempted question earns nothing. A bubble with more than one mark counts as unattempted. A question the Board drops is credited to every candidate.</p>
                <p>Every shift has its own paper, so raw marks are then normalised: (raw − shift mean) ÷ shift SD × overall SD + overall mean. Marks are kept in hundredths and rounded half up to two decimals; nothing is rounded for display beyond that.</p>
              </>
            ),
          },
          {
            q: 'Rank, ties and percentile',
            a: (
              <>
                <p>Candidates are ranked by normalised marks. Equal marks are separated by fewer wrong answers, then by the earlier date of birth. Candidates still equal share a rank (1, 2, 2, 4).</p>
                <p>Percentile is the share of all candidates ranked below you, (N − rank) ÷ N.</p>
              </>
            ),
          },
          {
            q: 'How selection works',
            a: (
              <>
                <p>Candidates are taken in rank order. Each takes the first post on their preference list that still has a vacancy; a candidate whose every post is already full is not selected.</p>
                <p>The cut-off of a post is the last selected rank and marks. Reservation categories are not applied in this edition of the portal.</p>
              </>
            ),
          },
          {
            q: 'Revisions and corrections',
            a: (
              <>
                <p>A published result never changes silently. A correction is published as a numbered revision, with its reason, on this page and on the notice board.</p>
                <p>Your scorecard lists every revision, what changed for you and, question by question, why. If a revision does not change your result, it says so, and you are told by SMS or WhatsApp only when your own result changed.</p>
              </>
            ),
          },
        ]}
      />
    </Panel>
  );
}

function HelpLinks() {
  return (
    <Panel title="Help" icon="help" dense>
      <ul className="side-links">
        <li>
          <Link to="/help">
            <Icon name="help" size={16} /> Frequently asked questions
          </Link>
        </li>
        <li>
          <Link to="/about#safeguards">
            <Icon name="shield-check" size={16} /> How results are protected
          </Link>
        </li>
        <li>
          <Link to="/notices">
            <Icon name="megaphone" size={16} /> Notice board
          </Link>
        </li>
        <li>
          <Link to="/verify">
            <Icon name="qr" size={16} /> Verify an admit card
          </Link>
        </li>
      </ul>
      <p className="muted small" style={{ margin: '10px 0 0' }}>
        Helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.
      </p>
    </Panel>
  );
}

/* ------------------------------------------------------------------ page */
export default function ResultsHub() {
  useDocTitle('Results');
  const { exam } = useExam();
  return (
    <>
      <PageHead
        title="Results"
        crumbs={[{ label: 'Results' }]}
        lede={`${exam?.name ?? 'The examination'}: your marks, rank and selection, with every revision of your result and the reason for it.`}
      />
      <div className="wrap results-page">
        <div className="main-sidebar">
          <div className="stack">
            <ResultDesk />
          </div>
          <aside className="stack" aria-label="About results">
            <Notifications />
            <HowToRead />
            <HelpLinks />
          </aside>
        </div>
      </div>
    </>
  );
}
