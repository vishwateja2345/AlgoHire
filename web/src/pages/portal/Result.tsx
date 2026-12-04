import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, serverNow } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { asArray } from '../../lib/extract';
import { saveBlob } from '../../lib/download';
import { useResultsGate } from '../../lib/gate';
import { useApi, useBlobUrl, useDocTitle } from '../../lib/hooks';
import { useMyApplication } from '../../lib/portal';
import { Alert, Badge, Btn, Skeleton, Spinner } from '../../ui/comp';
import { Dialog } from '../../ui/dialog';
import { HELPLINE, PageHead } from '../../ui/shell';
import { DeskArt, DeskStat, declaredAt } from '../results/Desk';
import { ResultStage } from '../results/Stage';
import type { Trace } from '../results/Scorecard';
import { ledgerOf, normaliseDoc } from '../results/model';
import type { ResultDoc } from '../results/model';
import '../results/results.css';

/* ------------------------------------------------------------------ what the scoring service says about my sheet */
function traceFrom(raw: unknown, doc: ResultDoc): Trace | null {
  const r = raw as { sheet?: { sheetId?: string; imageKey?: string | null; imageSha256?: string | null } } | null;
  const marks = asArray<any>(raw, 'marks');
  const m = marks.find((x) => x.keyVersion === doc.keyVersion && x.specVersion === doc.specVersion);
  const hist = asArray<any>(raw, 'rawHistory').find((x) => x.keyVersion === doc.keyVersion);
  const t = m?.trace ?? hist?.trace;
  if (!t && !r?.sheet) return null;
  const bonus = typeof m?.bonus === 'number' ? m.bonus : typeof hist?.bonus === 'number' ? hist.bonus : null;
  return {
    sheetId: t?.sheetId ?? r?.sheet?.sheetId ?? null,
    imageKey: t?.imageKey ?? r?.sheet?.imageKey ?? null,
    imageSha256: t?.imageSha256 ?? r?.sheet?.imageSha256 ?? null,
    keyVersion: doc.keyVersion,
    specVersion: doc.specVersion,
    normRunId: t?.normRunId ?? m?.normRunId ?? null,
    bonus: bonus !== null && ledgerOf(doc.marks, bonus).bonus === bonus ? bonus : null,
  };
}

/* ------------------------------------------------------------------ my answer sheet (own sheet only: the server refuses anyone else) */
function SheetButton({ path, rollNo }: { path: string; rollNo: string }) {
  const [open, setOpen] = useState(false);
  const img = useBlobUrl(open ? path : null);
  const download = async () => {
    if (!img.url) return;
    const blob = await (await fetch(img.url)).blob();
    saveBlob(blob, `answer-sheet-${rollNo}.${blob.type.includes('svg') ? 'svg' : 'png'}`);
  };
  return (
    <>
      <Btn variant="outline" icon="image" onClick={() => setOpen(true)}>
        View my answer sheet
      </Btn>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Your answer sheet, roll number ${rollNo}`}
        wide
        actions={
          <>
            <Btn variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Btn>
            <Btn icon="download" disabled={!img.url} onClick={() => void download()}>
              Download
            </Btn>
          </>
        }
      >
        {img.loading ? (
          <Spinner label="Fetching your sheet…" />
        ) : img.error ? (
          <Alert tone="warn" title="Your sheet could not be shown">
            {img.error instanceof ApiError ? img.error.message : 'Please try again in a moment.'}
          </Alert>
        ) : img.url ? (
          <img src={img.url} alt={`Scan of the answer sheet of roll number ${rollNo}`} style={{ display: 'block', maxWidth: '100%', margin: '0 auto', border: '1px solid var(--line)' }} />
        ) : null}
        <p className="muted small" style={{ marginTop: 10 }}>
          This is the scan your marks were computed from. Only you and the Board’s reviewers can open it.
        </p>
      </Dialog>
    </>
  );
}

/* ------------------------------------------------------------------ page */
export default function PortalResult() {
  useDocTitle('My result');
  const { exam } = useExam();
  const ex = useExamPath();
  const { gate, q: gateQ, now, publishMs } = useResultsGate();
  const app = useMyApplication();
  const live = gate?.state === 'LIVE';

  // a 425 or an outage right at the minute is retried every two seconds; once there is a result it is re-read every half minute
  const me = useApi<unknown>(ex('/results/me'), { enabled: live, pollMs: (d, e) => (e && !d ? 2000 : 30_000) });
  const latest = useMemo(() => (me.data ? normaliseDoc(me.data) : null), [me.data]);
  const [doc, setDoc] = useState<ResultDoc | null>(null);
  useEffect(() => {
    if (latest && !doc) setDoc(latest);
  }, [latest, doc]);
  const newer = !!latest && !!doc && latest.revision > doc.revision;

  const trace = useApi<unknown>(ex('/scoring/marks/me'), { enabled: !!doc });
  const keys = useApi<unknown>(ex('/keys/versions'), { enabled: !!doc });
  const traceDoc = useMemo(() => (doc && trace.data ? traceFrom(trace.data, doc) : null), [doc, trace.data]);
  const objectionOpen = useMemo(() => {
    const vs = asArray<any>(keys.data, 'versions');
    const last = vs[vs.length - 1];
    return !!last && !last.finalisedAt && !!last.objectionDeadline && Date.parse(last.objectionDeadline) > serverNow();
  }, [keys.data]);

  const missing = me.error instanceof ApiError && me.error.status === 404;
  const prefs = app.data?.profile?.postPrefs ?? [];
  const sheetPath = doc ? ex(`/sheets/${encodeURIComponent(doc.rollNo)}/image`) : null;

  let body;
  if (!gate) {
    body = gateQ.error ? (
      <Alert tone="warn" title="The result service is not reachable right now">
        <p>Nothing has been lost. Try again in a minute; if it keeps failing, call the helpline on {HELPLINE}.</p>
        <Btn size="sm" variant="outline" icon="refresh" onClick={() => void gateQ.reload()}>
          Try again
        </Btn>
      </Alert>
    ) : (
      <Skeleton lines={6} h={22} />
    );
  } else if (gate.state !== 'LIVE') {
    const announced = gate.state === 'ANNOUNCED' && !!publishMs;
    body = (
      <section className="card desk" data-state={gate.state} aria-labelledby="pr-desk">
        <header className="desk-head">
          <h2 id="pr-desk">Your result</h2>
          {announced ? (
            <Badge tone="warn" icon="lock">
              Sealed
            </Badge>
          ) : (
            <Badge>Not announced</Badge>
          )}
        </header>
        <div className="desk-body">
          <DeskArt state={gate.state} publishMs={publishMs} now={now} />
          <div className="desk-main">
            <DeskStat state={gate.state} publishMs={publishMs} now={now} />
            {announced ? (
              <>
                <h3>Your result opens here at {declaredAt(publishMs!)}</h3>
                <p>You are signed in, so there is nothing to enter: no roll number, no date of birth. Keep this page open and it opens by itself at the minute. Until then the result is sealed; nobody, the Board included, can see any result before it.</p>
              </>
            ) : (
              <>
                <h3>The result date has not been announced</h3>
                <p>When the Board announces the minute, it appears here and on the notice board. Your result will then open on this page without any date of birth, because you are signed in.</p>
              </>
            )}
            <p className="muted small">
              Anyone else can look a result up with a roll number and date of birth on the <Link to="/results">public results page</Link>.
            </p>
          </div>
        </div>
      </section>
    );
  } else if (doc) {
    body = (
      <ResultStage
        doc={doc}
        via="session"
        authenticated
        trace={traceDoc}
        prefs={prefs}
        objectionOpen={objectionOpen}
        extraActions={doc.sheet.available && sheetPath ? <SheetButton path={sheetPath} rollNo={doc.rollNo} /> : null}
        banner={
          newer ? (
            <Alert tone="info" title={`Revision ${latest!.revision} has been published`}>
              <span>The Board has published a correction since you opened this page.</span>
              <div style={{ marginTop: 8 }}>
                <Btn size="sm" onClick={() => setDoc(latest)}>
                  Show my updated result
                </Btn>
              </div>
            </Alert>
          ) : null
        }
      />
    );
  } else if (missing) {
    body = (
      <Alert tone="info" title="Your record is here, but no result is published for it">
        The published revision has no row for you. That happens when an answer sheet is held for review or attendance has not been recorded. The helpdesk can see the reason on your timeline: call {HELPLINE} with your roll number.
      </Alert>
    );
  } else if (me.error && !me.data) {
    body = (
      <Alert tone="warn" title="Your result could not be read just now">
        <span>{me.error instanceof Error ? me.error.message : 'The result service did not answer.'} This page tries again every couple of seconds.</span>
        {me.error instanceof ApiError && me.error.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem' }}>Reference {me.error.traceId}</span> : null}
      </Alert>
    );
  } else {
    body = (
      <div className="card">
        <div className="card-body">
          <Spinner label="Opening your result…" />
        </div>
      </div>
    );
  }

  return (
    <>
      <PageHead
        title="My result"
        crumbs={[{ label: 'My portal', to: '/portal' }, { label: 'My result' }]}
        lede={`${exam?.name ?? 'The examination'}: your marks, rank and selection, and the sheet they were computed from.`}
      />
      <div className="results-page portal-result">{body}</div>
    </>
  );
}
