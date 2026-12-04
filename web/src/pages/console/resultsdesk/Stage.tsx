import { useRef, useState } from 'react';
import { ApiError, api, newKey } from '../../../lib/api';
import { fmtCount, fmtDay, fmtDur, fmtHm, fmtStamp, fromIstInput, istParts, toIstInput } from '../../../lib/format';
import { Btn, Field, Panel } from '../../../ui/comp';
import { Consequences, ResultNote, useConfirmed } from '../kit';
import { examNowMs, useExamNow } from '../deskkit/kit';
import { Note, Tracker } from '../review/calm';
import type { Phase } from '../review/calm';
import { nextMinute, revState, scrub } from './types';
import type { Manifest, Pipeline } from './types';

const IST_OFFSET = 5.5 * 3_600_000;

/** 10:00 IST on the day after the exam clock's day, as an instant */
function tomorrowTen(now: number): number {
  const p = istParts(now);
  const day = Date.UTC(p.y, p.mo - 1, p.d) - IST_OFFSET;
  return day + 86_400_000 + 10 * 3_600_000;
}

const PHASE = (m: Manifest): Phase => (m.status === 'STAGING' ? 'running' : m.status === 'WITHDRAWN' ? 'failed' : 'done');

interface Staged {
  revision: number;
  at: number;
}
interface StageProblem {
  title?: string;
  lines: string[];
  traceId?: string;
}

/** "Run 3" for a run, from its place in the order they were started */
export const runLabel = (numbers: Map<string, number>, id: string | null | undefined): string => (id && numbers.get(id) ? `Run ${numbers.get(id)}` : 'The final run');

export function StagePanel({ path, pipeline, numbers, onStaged }: { path: (suffix: string) => string | null; pipeline: Pipeline | undefined; numbers: Map<string, number>; onStaged: () => void }) {
  useExamNow(15_000);
  const { run, busy } = useConfirmed();
  const revisions = pipeline?.revisions ?? [];
  const nextNumber = Math.max(0, ...revisions.map((r) => r.revision)) + 1;
  const mustExplain = nextNumber >= 2;
  const published = revisions.some((r) => r.status === 'PUBLISHED' || r.status === 'SUPERSEDED');
  const inFlight = [...revisions].reverse().find((r) => r.status === 'STAGING' || r.status === 'STAGED');
  const finals = (pipeline?.normRuns ?? []).filter((r) => r.final);
  const gateOpen = !!pipeline?.preflight.ok;

  const [runId, setRunId] = useState('');
  const chosen = finals.find((r) => r.normRunId === runId) ?? finals.find((r) => r.normRunId === pipeline?.preflight.normRunId) ?? finals[0];
  const [at, setAt] = useState('');
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<StageProblem | null>(null);
  const [tracking, setTracking] = useState<Staged | null>(null);
  const idem = useRef<{ sig: string; key: string }>({ sig: '', key: '' });

  const now = examNowMs();
  const atIso = at ? fromIstInput(at) : null;
  const delta = atIso ? Date.parse(atIso) - now : null;
  const past = delta !== null && delta < 0;

  const preset = (ms: number) => setAt(toIstInput(nextMinute(ms)));

  const disabled = !gateOpen || !!inFlight || !chosen;
  const why = !pipeline
    ? 'Reading the pipeline…'
    : inFlight
      ? `Revision ${inFlight.revision} is ${revState(inFlight).label.toLowerCase()}. Only one revision can be in flight: let it reach its time, or withdraw it from the Revisions tab.`
      : !gateOpen
        ? 'The publication gate is closed. Clear what is blocking it first.'
        : !chosen
          ? 'There is no final normalisation to build from.'
          : null;

  const submit = async () => {
    setProblem(null);
    if (!chosen) return;
    if (!atIso)
      return setProblem({
        lines: ['Choose the date and time the result goes live (IST).'],
      });
    if (mustExplain && reason.trim().length < 3)
      return setProblem({
        lines: [`Revision ${nextNumber} needs a reason: it is kept with the revision and shown to departments and candidates.`],
      });
    if (past && !published)
      return setProblem({
        lines: [`That time has already passed on the exam clock (${fmtStamp(now)}). The first publication must be in the future.`],
      });
    const sig = JSON.stringify([chosen.normRunId, atIso, reason.trim()]);
    if (idem.current.sig !== sig) idem.current = { sig, key: newKey() };
    const live = revisions.find((r) => r.status === 'PUBLISHED');
    const res = await run(
      {
        title: `Stage revision ${nextNumber} for ${fmtDay(atIso)}, ${fmtHm(atIso)} IST?`,
        confirmLabel: `Stage revision ${nextNumber}`,
        body: (
          <Consequences
            lead={`${published ? 'A correction' : 'The first publication'} of ${fmtCount(chosen.eligible)} results.`}
            items={[
              <>
                Built from {runLabel(numbers, chosen.normRunId).toLowerCase()} (key version <b>{chosen.keyVersion}</b>, specification <b>{chosen.specVersion}</b>). The merit list and selections are worked out now and sealed for the public
                results page.
              </>,
              <>
                <b>Nobody sees anything before {fmtHm(atIso)} IST.</b> At that minute, on the exam clock, every candidate and department sees it at once.
              </>,
              past ? 'The time has already passed, so this correction goes live as soon as it is sealed.' : 'Until then you can withdraw it. Once live it never changes: a later correction is a new numbered revision with a reason.',
              live ? `Revision ${live.revision} stays live until this one replaces it. Every department whose selection changes is told, with the reason.` : 'Departments receive their selection lists when it goes live.',
            ]}
          />
        ),
      },
      () =>
        api<Manifest>(path('/results/revisions')!, {
          method: 'POST',
          headers: { 'Idempotency-Key': idem.current.key },
          body: {
            normRunId: chosen.normRunId,
            publishAt: atIso,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
          },
        }),
      { errorPrefix: 'Revision not staged' },
    );
    if (res.ok) {
      setTracking({ revision: res.value.revision, at: Date.now() });
      setAt('');
      setReason('');
      onStaged();
    } else if (res.error instanceof ApiError) {
      const d = res.error.details as { blockers?: string[]; reasons?: string[] } | undefined;
      setProblem({
        lines: (d?.blockers ?? d?.reasons ?? [res.error.message]).map(scrub),
        title: res.error.code === 'PREFLIGHT_FAILED' ? 'The gate refused: nothing was staged' : scrub(res.error.message),
        traceId: res.error.traceId,
      });
      onStaged();
    }
  };

  return (
    <Panel title={why ? 'Stage a revision' : !mustExplain ? 'Stage the first revision' : published ? `Stage revision ${nextNumber} (a correction)` : `Stage revision ${nextNumber}`} dense>
      <Note>
        <b>Final only when the gate is open.</b> A revision is built from a final normalisation on the final key and sealed for the public results page before its time. Once live it never changes: a correction is a new numbered revision
        with a reason, visible to candidates and to every department it touches.
      </Note>

      {tracking ? (
        <div style={{ marginTop: 12 }}>
          <Tracker<Manifest>
            title={`Revision ${tracking.revision}`}
            deps={[tracking.revision]}
            startedAt={tracking.at}
            fetcher={(signal) =>
              api<Manifest>(path(`/results/revisions/${tracking.revision}`)!, {
                signal,
              })
            }
            phase={PHASE}
            pollMs={1500}
            onSettled={onStaged}
            onDismiss={() => setTracking(null)}
            stateWord={(d) => (d ? revState(d).label : 'Being prepared')}
            body={(d) =>
              !d ? (
                <p className="dk-sub">Asking for the revision…</p>
              ) : d.status === 'STAGING' ? (
                <p className="dk-sub">
                  Working out merit and selections: {fmtCount(d.staging?.pagesEmitted)} of {fmtCount(d.staging?.pagesTotal)} pages prepared.
                </p>
              ) : d.status === 'WITHDRAWN' ? (
                <p>Withdrawn: {d.withdrawReason ?? 'no reason recorded'}.</p>
              ) : (
                <p>
                  {d.lookupReady ? 'Sealed for the public results page.' : 'Prepared; waiting for the public results page to confirm.'} {fmtCount(d.count)} candidates. Goes live {fmtDay(d.publishAt)}, {fmtHm(d.publishAt)} IST.
                </p>
              )
            }
          />
        </div>
      ) : null}

      {problem ? (
        <div style={{ marginTop: 12 }}>
          <ResultNote tone="bad" title={problem.title ?? 'Check the form'} traceId={problem.traceId} onClose={() => setProblem(null)}>
            <ul className="dk-textlist">
              {problem.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </ResultNote>
        </div>
      ) : null}

      {why ? (
        <div style={{ marginTop: 12 }}>
          <Note>{why}</Note>
        </div>
      ) : (
        <form
          className="form rd-stage"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <fieldset disabled={disabled || busy} className="rd-fieldset">
            <div className="fgrid">
              <Field
                label="Final normalisation to publish"
                required
                hint={chosen ? `Key version ${chosen.keyVersion}, specification ${chosen.specVersion}, ${fmtCount(chosen.marksReceived)} marks received.` : 'Only a final normalisation can be published.'}
              >
                <select value={chosen?.normRunId ?? ''} onChange={(e) => setRunId(e.target.value)}>
                  {finals.length === 0 ? <option value="">None yet</option> : null}
                  {finals.map((r) => (
                    <option key={r.normRunId} value={r.normRunId}>
                      {runLabel(numbers, r.normRunId)} · key version {r.keyVersion} · specification {r.specVersion} · {fmtCount(r.eligible)} candidates
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="Goes live at (IST)"
                required
                hint={
                  delta === null
                    ? 'Date and time on the exam clock, to the minute. Everyone sees it at once.'
                    : past
                      ? `Already past on the exam clock (${fmtStamp(now)}). ${published ? 'A correction published “now” goes live as soon as it is sealed.' : 'The first publication must be in the future.'}`
                      : `${fmtDur(delta / 1000)} from now on the exam clock (${fmtStamp(now)}).`
                }
                error={delta !== null && past && !published ? 'This time has passed' : undefined}
              >
                <input type="datetime-local" step={60} value={at} onChange={(e) => setAt(e.target.value)} />
              </Field>
            </div>
            <div className="rd-presets" role="group" aria-label="Set the time relative to the exam clock">
              <span className="rd-presets-l">From the exam clock:</span>
              <Btn type="button" size="sm" variant="ghost" onClick={() => preset(now + 5 * 60_000)}>
                in 5 minutes
              </Btn>
              <Btn type="button" size="sm" variant="ghost" onClick={() => preset(now + 30 * 60_000)}>
                in 30 minutes
              </Btn>
              <Btn type="button" size="sm" variant="ghost" onClick={() => preset(now + 3_600_000)}>
                in 1 hour
              </Btn>
              <Btn type="button" size="sm" variant="ghost" onClick={() => preset(tomorrowTen(now))}>
                tomorrow 10:00
              </Btn>
              {published ? (
                <Btn type="button" size="sm" variant="ghost" onClick={() => preset(now)}>
                  now (correction)
                </Btn>
              ) : null}
            </div>
            <Field
              label={mustExplain ? `Reason for revision ${nextNumber}` : 'Note for the record (optional)'}
              required={mustExplain}
              hint={mustExplain ? 'Required. Kept with the revision and shown to the departments affected and to candidates: say what was wrong and what changed.' : 'Kept with the revision.'}
            >
              <textarea
                rows={3}
                maxLength={2000}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={mustExplain ? 'For example: the mean of Shift 2 had been fixed at the wrong value; it is back to the figure from its own sheets.' : ''}
              />
            </Field>
            <div className="row">
              <Btn type="submit" busy={busy}>
                Stage revision {nextNumber}
              </Btn>
              <span className="dk-sub">You will be asked to confirm what it does.</span>
            </div>
          </fieldset>
        </form>
      )}
    </Panel>
  );
}
