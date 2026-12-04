import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, api, serverNow } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount } from '../../lib/format';
import { useResultsGate } from '../../lib/gate';
import { useDocTitle } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { Alert, Btn, Panel, Skeleton } from '../../ui/comp';
import { HELPLINE, PageHead, resultNoteTitle, useFeed } from '../../ui/shell';
import { DeskStat, LookupForm, Note, declaredAt } from './Desk';
import type { Creds, Outcome } from './Desk';
import { ResultStage } from './Stage';
import { fmtWhen, normaliseDoc } from './model';
import type { ResultDoc } from './model';
import './results.css';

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
  const cooldown = Math.max(0, Math.ceil((until - now) / 1000));

  if (!gate) {
    if (gateQ.error)
      return (
        <Alert tone="warn" title="The result service is not reachable right now">
          <p>Nothing has been lost, and nothing about your result has changed. The result page is served from a read-only copy of the results that is built to stay up when other parts of the system are down, so this is most likely your connection or a short interruption.</p>
          <p>Try again in a minute. If it keeps failing, call the helpline on {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST.</p>
          <Btn size="sm" variant="outline" onClick={() => void gateQ.reload()}>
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
        onBack={another}
        banner={
          newer ? (
            <Note title={`Revision ${gate.revision} has been published`} live>
              The Board has published a correction since you opened your result.
              <div style={{ marginTop: 8 }}>
                <Btn size="sm" busy={busy} onClick={() => creds && void lookup(creds)}>
                  Show my updated result
                </Btn>
              </div>
            </Note>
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
        <h2 id="desk-title">Result status</h2>
      </header>
      <div className="desk-body">
        <DeskStat state={state} publishMs={publishMs} now={now} publishedAt={gate.publishedAt} revision={gate.revision} />
        {state === 'NOT_ANNOUNCED' ? (
          <>
            <h3>The result date has not been announced</h3>
            <p>
              No result of {exam?.name ?? 'this examination'} is visible to anyone, not even the Board’s own staff, until the Board announces the date and time of publication. They will appear on this page and on the <Link to="/notices">notice board</Link>.
            </p>
          </>
        ) : (
          <>
            {state === 'ANNOUNCED' && publishMs ? (
              <>
                <h3>Get ready for your result</h3>
                {left <= 0 ? (
                  <p role="status">The announced minute has arrived. Waiting for the Board’s server to confirm; this takes a second or two.</p>
                ) : (
                  <p>Enter your details now. This page opens your result by itself at the minute, for you and for every other candidate at the same instant.</p>
                )}
              </>
            ) : (
              <>
                <h3>Check your result</h3>
                <p>Enter your roll number and date of birth to see your marks, rank, selection and every revision of your result.</p>
              </>
            )}
            <LookupForm
              mode={live ? 'LIVE' : 'ANNOUNCED'}
              armed={armed}
              busy={busy}
              cooldown={cooldown}
              publishMs={publishMs}
              outcome={outcome}
              onSubmit={submit}
              onDisarm={disarm}
              onRetry={() => creds && void lookup(creds)}
            />
            {session?.role === 'candidate' ? (
              <p className="small desk-portal">
                Signed in? <Link to="/portal/result">Open your result in your portal</Link>; no date of birth is needed.
              </p>
            ) : null}
          </>
        )}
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
    <Panel title="Result notifications" dense>
      {notes.length === 0 && gate?.state === 'ANNOUNCED' && publishMs ? (
        <ul className="side-notes">
          <li>
            <p className="t">{resultNoteTitle({ revision: 1 }, name)}</p>
            <p className="m">To be published {declaredAt(publishMs)}</p>
          </li>
        </ul>
      ) : notes.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          No result notification has been published yet. The first one appears here at the announced minute.
        </p>
      ) : (
        <ul className="side-notes">
          {notes.map((n) => {
            const at = Date.parse(n.publishedAt ?? n.publishAt ?? '');
            return (
              <li key={n.revision}>
                <p className="t">{resultNoteTitle(n, name)}</p>
                {at ? <p className="m">{fmtWhen(at)}</p> : null}
                {n.reason && n.revision > 1 ? <p className="m">Reason: {n.reason}</p> : null}
                {n.changedCount ? <p className="m">{fmtCount(n.changedCount)} results changed.</p> : null}
              </li>
            );
          })}
        </ul>
      )}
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
          <aside className="stack" aria-label="Result notifications">
            <Notifications />
          </aside>
        </div>
      </div>
    </>
  );
}
