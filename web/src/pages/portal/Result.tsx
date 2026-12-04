import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, serverNow } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { asArray } from '../../lib/extract';
import { saveBlob } from '../../lib/download';
import { useResultsGate } from '../../lib/gate';
import { useApi, useBlobUrl, useDocTitle } from '../../lib/hooks';
import { useMyApplication } from '../../lib/portal';
import { Alert, Btn, Skeleton, Spinner } from '../../ui/comp';
import { Dialog } from '../../ui/dialog';
import { HELPLINE, PageHead } from '../../ui/shell';
import { DeskStat, Note } from '../results/Desk';
import { ResultStage } from '../results/Stage';
import { normaliseDoc } from '../results/model';
import type { ResultDoc } from '../results/model';
import '../results/results.css';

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
      <Btn size="sm" variant="outline" onClick={() => setOpen(true)}>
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
            <Btn disabled={!img.url} onClick={() => void download()}>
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

  const keys = useApi<unknown>(ex('/keys/versions'), { enabled: !!doc });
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
        <Btn size="sm" variant="outline" onClick={() => void gateQ.reload()}>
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
        </header>
        <div className="desk-body">
          <DeskStat state={gate.state} publishMs={publishMs} now={now} />
          <p>{announced ? 'Your report will appear here automatically once the Board publishes the results.' : 'The publication date will appear here and on the notice board.'}</p>
          <p className="muted small">
            {announced ? null : (
              <>
                <Link to="/notices">Notice board</Link>.{' '}
              </>
            )}
            Anyone else can look a result up with a roll number and date of birth on the <Link to="/results">public results page</Link>.
          </p>
        </div>
      </section>
    );
  } else if (doc) {
    body = (
      <ResultStage
        doc={doc}
        prefs={prefs}
        objectionOpen={objectionOpen}
        extraActions={doc.sheet.available && sheetPath ? <SheetButton path={sheetPath} rollNo={doc.rollNo} /> : null}
        banner={
          newer ? (
            <Note title={`Revision ${latest!.revision} has been published`} live>
              The Board has published a correction since you opened this page.
              <div style={{ marginTop: 8 }}>
                <Btn size="sm" onClick={() => setDoc(latest)}>
                  Show my updated result
                </Btn>
              </div>
            </Note>
          ) : null
        }
      />
    );
  } else if (missing) {
    body = (
      <Note title="Your record is here, but no result is published for it">
        No result has been published for your roll number in the latest revision. That happens when an answer sheet is held for review or attendance has not been recorded. The helpdesk can see the reason: call {HELPLINE} with your roll number.
      </Note>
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
          <Spinner label="Loading your report…" />
        </div>
      </div>
    );
  }

  return (
    <>
      <PageHead
        title="My result"
        crumbs={[{ label: 'My portal', to: '/portal' }, { label: 'My result' }]}
        lede={exam?.name ?? 'Recruitment examination'}
      />
      <div className="results-page portal-result">{body}</div>
    </>
  );
}
