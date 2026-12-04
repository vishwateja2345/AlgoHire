import type { FormEvent } from 'react';
import { api, newKey } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtStamp, fromIstInput } from '../../lib/format';
import { useAction, useApi, useDocTitle } from '../../lib/hooks';
import { Alert, Btn, ErrorNote, Spinner } from '../../ui/comp';
import { useAsk } from '../../ui/dialog';
import { ConsoleHead } from '../../ui/shell';

interface NormRun {
  normRunId: string;
  keyVersion: number;
  specVersion: number;
  final: boolean;
  state: string;
}

interface Revision {
  revision: number;
  status: string;
  publishAt: string;
  reason: string | null;
  lookupReady: boolean;
  count: number;
}

const revisionStatus: Record<string, string> = {
  STAGING: 'Staging', STAGED: 'Scheduled', PUBLISHED: 'Published', SUPERSEDED: 'Replaced', WITHDRAWN: 'Withdrawn',
};

export default function ResultsDesk() {
  useDocTitle('Results desk');
  const { exam, loading } = useExam();
  const ex = useExamPath();
  const confirm = useAsk();
  const runs = useApi<{ runs: NormRun[] }>(ex('/scoring/normalisation/runs'), { pollMs: 5000 });
  const results = useApi<{ liveRevision: number | null; revisions: Revision[] }>(ex('/results/revisions'), { pollMs: 5000 });
  const finalRuns = runs.data?.runs.filter((run) => run.final && run.state === 'DONE') ?? [];
  const revisions = results.data?.revisions ?? [];
  const correction = revisions.length > 0;

  const normalise = useAction(async () => {
    const path = ex('/scoring/normalisation/runs');
    if (!path) return;
    await api(path, { body: { final: true } });
    await runs.reload();
  });
  const stage = useAction(async (normRunId: string, localDate: string, reason: string) => {
    const path = ex('/results/revisions');
    const publishAt = fromIstInput(localDate);
    if (!path || !publishAt) throw new Error('Enter a valid publication date and time.');
    const approved = await confirm({
      title: correction ? 'Schedule a corrected revision?' : 'Schedule publication?',
      body: `The Board will publish this revision on ${fmtStamp(publishAt)} if staging succeeds.`,
      confirmLabel: 'Schedule revision',
    });
    if (!approved.ok) return;
    await api(path, {
      body: { normRunId, publishAt, ...(reason ? { reason } : {}) },
      headers: { 'Idempotency-Key': newKey() },
    });
    await results.reload();
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void stage.run(String(form.get('run')), String(form.get('publication')), String(form.get('reason')).trim());
  }

  return (
    <div className="stack">
      <ConsoleHead title="Results desk" lede={exam?.name} />
      {loading ? <Spinner label="Loading examinations" /> : null}
      {!exam && !loading ? <Alert>Select an examination to manage its results.</Alert> : null}
      {exam ? (
        <>
          <section className="card">
            <div className="card-body stack">
              <h2 style={{ margin: 0 }}>Final normalisation</h2>
              <p style={{ margin: 0 }}>The final key must cover every shift. Resolve missing sheets, attendance flags and review items before starting.</p>
              {runs.error ? <ErrorNote error={runs.error} onRetry={() => void runs.reload()} title="We could not load normalisation runs" /> : null}
              {runs.data?.runs.some((run) => run.final && !['DONE', 'FAILED'].includes(run.state)) ? <Alert>Final normalisation is in progress.</Alert> : null}
              {normalise.error ? <ErrorNote error={normalise.error} title="Final normalisation could not start" /> : null}
              <div><Btn busy={normalise.busy} onClick={() => void normalise.run()}>Start final normalisation</Btn></div>
            </div>
          </section>

          <form className="card" onSubmit={submit}>
            <div className="card-body stack">
              <h2 style={{ margin: 0 }}>{correction ? 'Schedule a corrected revision' : 'Schedule publication'}</h2>
              {finalRuns.length ? (
                <>
                  <div className="field">
                    <label htmlFor="publication-run">Final normalisation run</label>
                    <select name="run" id="publication-run" required>
                      {finalRuns.map((run) => <option key={run.normRunId} value={run.normRunId}>Key {run.keyVersion}, specification {run.specVersion} · {run.normRunId.slice(0, 8)}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="publication-time">Publication date and time (IST)</label>
                    <input id="publication-time" type="datetime-local" name="publication" step={60} required />
                  </div>
                  <div className="field">
                    <label htmlFor="publication-reason">{correction ? 'Reason for the correction' : 'Publication note (optional)'}</label>
                    <textarea id="publication-reason" name="reason" required={correction} maxLength={2000} />
                  </div>
                  {stage.error ? <ErrorNote error={stage.error} title="We could not schedule publication" /> : null}
                  <div><Btn type="submit" busy={stage.busy}>Review schedule</Btn></div>
                </>
              ) : <p style={{ margin: 0 }}>Complete final normalisation before scheduling publication.</p>}
            </div>
          </form>

          <section className="card">
            <div className="card-body stack">
              <h2 style={{ margin: 0 }}>Publication history</h2>
              {results.error ? <ErrorNote error={results.error} onRetry={() => void results.reload()} title="We could not load publication history" /> : null}
              {results.loading ? <Spinner label="Loading publication history" /> : null}
              {results.data && !revisions.length ? <p style={{ margin: 0 }}>No revisions have been scheduled.</p> : null}
              {revisions.map((revision) => (
                <article key={revision.revision} style={{ overflowWrap: 'anywhere' }}>
                  <h3 style={{ marginBlock: '0 4px' }}>Revision {revision.revision} · {revisionStatus[revision.status] ?? 'Status unavailable'}</h3>
                  <time className="muted" dateTime={revision.publishAt}>{fmtStamp(revision.publishAt)}</time>
                  {revision.lookupReady ? <p style={{ margin: 0 }}>{fmtCount(revision.count)} results available to the lookup service.</p> : null}
                  {revision.reason ? <p style={{ margin: 0 }}>{revision.reason}</p> : null}
                </article>
              ))}
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
