import { useMemo, useState } from 'react';
import { ApiError, api } from '../../../lib/api';
import { fmtCount } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import type { Query } from '../../../lib/hooks';
import { statusLabel } from '../../../lib/labels';
import { Btn, Field, Panel } from '../../../ui/comp';
import { Consequences, DataTable, Digest, PanelError, ResultNote, useCan, useConfirmed } from '../kit';
import type { Col } from '../kit';
import { Stamp } from '../deskkit/kit';
import { More, Note, Tag, Tracker, Callout as Alert } from '../review/calm';
import type { Phase } from '../review/calm';
import { Pins } from './Specs';
import { isPinned, overridesOf } from './types';
import type { NormRun, NormRunDetail, NormRunList, ScoringSummary, SpecList } from './types';

const KindTag = ({ final }: { final: boolean }) => <Tag>{final ? 'Final' : 'Provisional'}</Tag>;
const phase = (d: NormRun): Phase => (d.state === 'DONE' ? 'done' : d.state === 'FAILED' ? 'failed' : 'running');
const num2 = (n: number | undefined): string => (n === undefined ? '—' : n.toFixed(2));

/** Per-shift statistics of one run: how many candidates, the mean and standard deviation the normalisation used, and whether the specification pinned them. */
function RunStats({ path, run, label, specs }: { path: (s: string) => string | null; run: NormRun; label: string; specs: SpecList | undefined }) {
  const q = useApi<NormRunDetail>(path(`/scoring/normalisation/runs/${run.normRunId}`), { pollMs: (d) => (d && d.state !== 'DONE' && d.state !== 'FAILED' ? 2000 : null) });
  const d = q.data;
  const stats = d?.statistics;
  const spec = d?.spec ?? specs?.specs.find((s) => s.version === run.specVersion)?.spec ?? null;
  const pins = overridesOf(spec);
  const shifts = stats ? Object.entries(stats.shifts).sort(([a], [b]) => Number(a) - Number(b)) : [];
  return (
    <section className="rd-stats" aria-label={`Numbers per shift for ${label}`}>
      <header>
        <h4 className="cm-h">{label}: numbers per shift</h4>
        <KindTag final={run.final} />
        <span className="muted">
          key version {run.keyVersion}, specification {run.specVersion}
        </span>
      </header>
      {q.error && !d ? <PanelError error={q.error} onRetry={() => void q.reload()} service="Scoring" /> : null}
      {!d && !q.error ? <div className="skel" style={{ height: 96 }} /> : null}
      {d && !stats ? <p className="dk-sub">{d.state === 'RUNNING' ? 'The run is still being worked out; the numbers appear when it is finished.' : 'This run has no numbers to show.'}</p> : null}
      {stats ? (
        <>
          <div className="table-wrap">
            <table className="dt dense rd-statt">
              <caption className="sr-only">Mean and standard deviation per shift, in marks</caption>
              <thead>
                <tr>
                  <th scope="col">Shift</th>
                  <th scope="col" className="r">Candidates</th>
                  <th scope="col" className="r">Mean</th>
                  <th scope="col" className="r">Standard deviation</th>
                  <th scope="col">Where the numbers came from</th>
                </tr>
              </thead>
              <tbody>
                {shifts.map(([s, v]) => {
                  const pinned = isPinned(v.overridden);
                  return (
                    <tr key={s} className={pinned ? 'rd-pinned' : undefined}>
                      <th scope="row">Shift {s}</th>
                      <td className="r num">{fmtCount(v.n)}</td>
                      <td className={`r num ${v.overridden?.mean ? 'rd-hl' : ''}`}>{num2(v.mean)}</td>
                      <td className={`r num ${v.overridden?.sd ? 'rd-hl' : ''}`}>{num2(v.sd)}</td>
                      <td>
                        {pinned ? (
                          <span className="rd-pin">
                            <b>Pinned</b> by specification {run.specVersion}: {[v.overridden?.mean ? 'the mean' : '', v.overridden?.sd ? 'the standard deviation' : ''].filter(Boolean).join(' and ')}
                          </span>
                        ) : (
                          <span className="muted">this shift’s own sheets</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                <tr className="rd-total">
                  <th scope="row">All shifts</th>
                  <td className="r num">{fmtCount(stats.overall.n)}</td>
                  <td className="r num">{num2(stats.overall.mean)}</td>
                  <td className="r num">{num2(stats.overall.sd)}</td>
                  <td className="muted">the overall numbers every shift is moved onto</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="dk-sub rd-foot">
            In marks. Digest of the input <Digest value={d?.inputDigest ?? run.inputDigest} head={14} tail={8} />: the same sheets and marks always give the same digest, so a run whose digest differs was computed on something else.
          </p>
          {pins.length ? (
            <Alert tone="warn" title="This run used a specification with a pinned shift">
              <Pins spec={spec} /> If a pin is wrong, publish a new specification without it, run normalisation again, and stage a correction revision.
            </Alert>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

export function NormRunsPanel({
  path,
  runs,
  specs,
  summary,
  latestSpec,
  numbers,
  onStarted,
}: {
  path: (s: string) => string | null;
  runs: Query<NormRunList>;
  specs: Query<SpecList>;
  summary: Query<ScoringSummary>;
  latestSpec: number | null;
  numbers: Map<string, number>;
  onStarted: () => void;
}) {
  const canAct = useCan('results_officer');
  const { run, busy } = useConfirmed();
  const list = runs.data?.runs;
  const [sel, setSel] = useState<string | null>(null);
  const selected = list?.find((r) => r.normRunId === sel) ?? list?.[0] ?? null;
  const nameOf = (id: string) => `Run ${numbers.get(id) ?? '·'}`;
  const keys = summary.data?.keyVersions ?? [];
  const latestKey = summary.data?.latestKeyVersion ?? keys[keys.length - 1]?.version ?? null;
  const [keyV, setKeyV] = useState('');
  const [specV, setSpecV] = useState('');
  const [final, setFinal] = useState(true);
  const [refused, setRefused] = useState<{ title: string; reasons: string[]; traceId?: string } | null>(null);
  const [tracking, setTracking] = useState<{ id: string; at: number; final: boolean } | null>(null);
  const kv = Number(keyV || latestKey || 0);
  const sv = Number(specV || latestSpec || 0);
  const newestFinal = useMemo(() => list?.find((r) => r.final && r.state === 'DONE'), [list]);
  const stale = !!newestFinal && latestSpec !== null && newestFinal.specVersion < latestSpec;

  const start = async () => {
    setRefused(null);
    const k = keys.find((x) => x.version === kv);
    const res = await run(
      {
        title: final ? 'Start the final normalisation?' : 'Start a provisional normalisation?',
        confirmLabel: final ? 'Start final normalisation' : 'Start normalisation',
        body: (
          <Consequences
            lead={`Key version ${kv}, specification ${sv}.`}
            items={[
              final ? 'A final run is what a result revision is published from. It is refused unless the key version is final and the latest, every eligible sheet is scored against it, and scanning is complete; the refusal lists exactly what is missing.' : 'A provisional run is for checking the numbers. It cannot be published.',
              `Every eligible sheet scored against key version ${kv} is normalised with specification ${sv}; the marks are passed on with the key and specification versions that produced them.`,
              k && !k.final && final ? `Key version ${kv} is not final yet, so a final run will be refused.` : 'Starting the same run twice returns the run already going; nothing is worked out twice.',
            ]}
          />
        ),
      },
      () => api<{ normRunId: string; alreadyRunning?: boolean }>(path('/scoring/normalisation/runs')!, { method: 'POST', body: { keyVersion: kv, specVersion: sv, final } }),
      { errorPrefix: 'Normalisation not started' },
    );
    if (res.ok) {
      setTracking({ id: res.value.normRunId, at: Date.now(), final });
      setSel(res.value.normRunId);
      void runs.reload();
      onStarted();
    } else if (res.error instanceof ApiError && res.error.status === 409) {
      const d = res.error.details as { reasons?: string[] } | undefined;
      setRefused({ title: final ? 'The final normalisation was refused' : 'The normalisation was refused', reasons: d?.reasons ?? [res.error.message], traceId: res.error.traceId });
    }
  };

  const cols: Array<Col<NormRun>> = [
    { key: 'id', header: 'Run', cell: (r) => <b className="nowrap">{nameOf(r.normRunId)}</b>, sort: (r) => numbers.get(r.normRunId) ?? 0 },
    { key: 'kind', header: 'Kind', cell: (r) => <KindTag final={r.final} />, sort: (r) => Number(r.final) },
    { key: 'key', header: 'Answer key', cell: (r) => `Version ${r.keyVersion}`, sort: (r) => r.keyVersion, nowrap: true },
    {
      key: 'spec',
      header: 'Specification',
      cell: (r) => {
        const s = specs.data?.specs.find((x) => x.version === r.specVersion);
        const pinned = overridesOf(s?.spec).length > 0;
        return (
          <span className="nowrap">
            Version {r.specVersion} {pinned ? <Tag tone="warn">Shift pinned</Tag> : null}
          </span>
        );
      },
      sort: (r) => r.specVersion,
    },
    { key: 'st', header: 'State', cell: (r) => <Tag tone={r.state === 'FAILED' ? 'bad' : undefined}>{statusLabel(r.state)}</Tag>, sort: (r) => r.state },
    { key: 'n', header: 'Candidates', cell: (r) => fmtCount(r.eligible), sort: (r) => r.eligible ?? 0, align: 'right' },
    { key: 'dg', header: 'Digest of the input', cell: (r) => <Digest value={r.inputDigest} head={10} tail={4} />, hide: 'md' },
    { key: 'at', header: 'Started', cell: (r) => <Stamp at={r.createdAt} />, sort: (r) => Date.parse(r.createdAt), nowrap: true },
  ];

  return (
    <Panel title="Normalisation runs" dense>
      {stale ? (
        <Alert tone="warn" title="The latest final run is out of date">
          {nameOf(newestFinal!.normRunId)} used specification {newestFinal!.specVersion}; specification {latestSpec} is newer. The publication gate treats it as out of date: start a final normalisation again.
        </Alert>
      ) : null}
      <DataTable
        label="Normalisation runs"
        rows={list}
        columns={cols}
        rowKey={(r) => r.normRunId}
        error={runs.error}
        onRetry={() => void runs.reload()}
        service="Scoring"
        refreshing={runs.refreshing}
        pageSize={0}
        maxHeight={260}
        onRowClick={(r) => setSel(r.normRunId)}
        selectedKey={selected?.normRunId ?? null}
        emptyTitle="No normalisation has been run"
        empty={<p className="dk-sub" style={{ padding: 12 }}>A provisional run starts by itself once a key version is scored; a final run is started below.</p>}
        footer={<span className="muted">Open a run to see the numbers per shift.</span>}
      />
      {selected ? <RunStats key={selected.normRunId} path={path} run={selected} label={nameOf(selected.normRunId)} specs={specs.data} /> : null}

      <div className="rd-start">
        <h4 className="cm-h">Start a normalisation</h4>
        <Note>
          <b>A final run only when the result must be built on it.</b> It is refused unless the key version is final and the latest, every eligible sheet is scored against it, and scanning is complete. Scoring of sheets already read never waits for the review queue; this does.
        </Note>
        {tracking ? (
          <div style={{ marginTop: 10 }}>
            <Tracker<NormRun>
              title={tracking.final ? 'Final normalisation' : 'Normalisation'}
              deps={[tracking.id]}
              startedAt={tracking.at}
              fetcher={(signal) => api<NormRun>(path(`/scoring/normalisation/runs/${tracking.id}`)!, { signal })}
              phase={phase}
              onSettled={() => {
                void runs.reload();
                onStarted();
              }}
              onDismiss={() => setTracking(null)}
              body={(d) =>
                !d ? (
                  <p className="dk-sub">Asking for the run…</p>
                ) : d.state === 'FAILED' ? (
                  <p>{d.failReason ?? 'The run failed.'}</p>
                ) : d.state === 'DONE' ? (
                  <p>
                    {fmtCount(d.eligible)} candidates normalised; their marks are ready for the result list. Digest of the input <Digest value={d.inputDigest} head={12} tail={6} />.
                  </p>
                ) : (
                  <p className="dk-sub">
                    Normalising and passing the marks on in batches of 500: {fmtCount(d.batches?.emitted)} of {fmtCount(d.batches?.total)}.
                  </p>
                )
              }
            />
          </div>
        ) : null}
        {refused ? (
          <div style={{ marginTop: 10 }}>
            <ResultNote tone="bad" title={refused.title} traceId={refused.traceId} onClose={() => setRefused(null)}>
              <ul className="dk-textlist">
                {refused.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </ResultNote>
          </div>
        ) : null}
        {canAct ? (
          <form
            className="dk-inline-form rd-startform"
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
          >
            <Field label="Answer key">
              <select value={keyV || String(latestKey ?? '')} onChange={(e) => setKeyV(e.target.value)} disabled={!keys.length}>
                {keys.length === 0 ? <option value="">No key yet</option> : null}
                {keys.map((k) => (
                  <option key={k.version} value={k.version}>
                    Version {k.version}
                    {k.final ? ' (final)' : ''}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Specification">
              <select value={specV || String(latestSpec ?? '')} onChange={(e) => setSpecV(e.target.value)} disabled={!specs.data}>
                {(specs.data?.specs ?? []).map((s) => (
                  <option key={s.version} value={s.version}>
                    Version {s.version}
                    {s.version === latestSpec ? ' (latest)' : ''}
                    {overridesOf(s.spec).length ? ', a shift is pinned' : ''}
                  </option>
                ))}
              </select>
            </Field>
            <fieldset className="rd-kind">
              <legend>Kind</legend>
              <label className="radio">
                <input type="radio" name="norm-kind" checked={final} onChange={() => setFinal(true)} /> Final (can be published)
              </label>
              <label className="radio">
                <input type="radio" name="norm-kind" checked={!final} onChange={() => setFinal(false)} /> Provisional (a check)
              </label>
            </fieldset>
            <Btn type="submit" busy={busy} disabled={!kv || !sv}>
              {final ? 'Start final normalisation' : 'Start normalisation'}
            </Btn>
          </form>
        ) : (
          <More summary="Who starts a normalisation">
            <p className="dk-sub">Normalisation is started by the results officer. You can read every run and its numbers here.</p>
          </More>
        )}
      </div>
    </Panel>
  );
}
