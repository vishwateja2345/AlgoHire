import { useState } from 'react';
import { api } from '../../../lib/api';
import { fmtCount, fmtDur } from '../../../lib/format';
import type { Query } from '../../../lib/hooks';
import { statusLabel } from '../../../lib/labels';
import { Btn, Panel } from '../../../ui/comp';
import { DataTable, ResultNote, useCan, useConfirmed } from '../kit';
import type { Col } from '../kit';
import { Stamp, examNowMs, useExamNow } from '../deskkit/kit';
import { Note, Tag } from '../review/calm';
import type { ResumeOutcome, RescoreRun, ScoringRuns, ScoringSummary } from './types';

const STALL_MS = 30_000;

/** One row per answer-key version: the scoring of every eligible sheet of every shift against it, in batches, and whether it is still moving. */
export function ScoringRunsPanel({ path, runs, summary }: { path: (s: string) => string | null; runs: Query<ScoringRuns>; summary: Query<ScoringSummary> }) {
  useExamNow(5000);
  const canAct = useCan('results_officer');
  const { run, busy } = useConfirmed();
  const [outcome, setOutcome] = useState<ResumeOutcome | null>(null);
  const rows = runs.data ? [...runs.data.runs].sort((a, b) => b.keyVersion - a.keyVersion) : undefined;
  const keyOf = (v: number) => summary.data?.keyVersions.find((k) => k.version === v);

  const resume = async (r: RescoreRun) => {
    const left = Math.max(0, r.chunksTotal - r.chunksDone);
    const res = await run(
      {
        title: `Check the scoring of key version ${r.keyVersion} again?`,
        confirmLabel: 'Check again',
        body: (
          <p>
            {r.state === 'RUNNING'
              ? `The ${fmtCount(left)} batches that are not done are queued again. A batch is taken once, so one that is already finished is never scored twice.`
              : 'The run is checked: any eligible sheet that has no score at this key version is scored now. A sheet that already has a score is left alone.'}
          </p>
        ),
      },
      () => api<ResumeOutcome>(path('/scoring/rescore')!, { method: 'POST', body: { keyVersion: r.keyVersion } }),
      { errorPrefix: 'Could not check the scoring' },
    );
    if (res.ok) {
      setOutcome(res.value);
      void runs.reload();
      void summary.reload();
    }
  };

  const cols: Array<Col<RescoreRun>> = [
    {
      key: 'v',
      header: 'Answer key',
      cell: (r) => (
        <span className="nowrap">
          <b>Version {r.keyVersion}</b>
          {keyOf(r.keyVersion)?.final ? ' (final)' : ''}
        </span>
      ),
      sort: (r) => r.keyVersion,
    },
    {
      key: 'st',
      header: 'State',
      cell: (r) => <Tag tone={r.state === 'FAILED' ? 'bad' : undefined}>{statusLabel(r.state)}</Tag>,
      sort: (r) => r.state,
    },
    {
      key: 'chunks',
      header: 'Batches of sheets',
      title: 'Sheets are scored in batches; a run is finished when every batch is done',
      cell: (r) => (
        <span className="num">
          {fmtCount(r.chunksDone)} of {fmtCount(r.chunksTotal)}
        </span>
      ),
      sort: (r) => (r.chunksTotal ? r.chunksDone / r.chunksTotal : 0),
      align: 'right',
    },
    {
      key: 'scored',
      header: 'Sheets scored',
      title: 'Sheets that have a score at this key version, of all eligible sheets. Sheets that arrive after the key is published are scored as they are read.',
      cell: (r) => {
        const k = keyOf(r.keyVersion);
        const scored = k ? k.scored : (r.scoredByChunks ?? Math.round((r.total * r.chunksDone) / Math.max(1, r.chunksTotal)));
        const of = k ? k.scored + k.pending : r.total;
        return (
          <span className="num">
            {fmtCount(scored)} <span className="muted">of {fmtCount(of)}</span>
          </span>
        );
      },
      sort: (r) => keyOf(r.keyVersion)?.scored ?? r.scoredByChunks ?? 0,
      align: 'right',
      hide: 'md',
    },
    { key: 'start', header: 'Started', cell: (r) => <Stamp at={r.createdAt} />, sort: (r) => (r.createdAt ? Date.parse(r.createdAt) : null), nowrap: true },
    {
      key: 'progress',
      header: 'Progress',
      title: 'A run that makes no progress for 30 seconds has its unfinished batches queued again automatically',
      cell: (r) => {
        if (r.state !== 'RUNNING') return <span className="muted">{r.completedAt ? 'finished' : '—'}</span>;
        const idle = r.lastProgressAt ? examNowMs() - Date.parse(r.lastProgressAt) : null;
        return idle !== null && idle > STALL_MS ? <Tag tone="warn">No progress for {fmtDur(idle / 1000)}</Tag> : <span>{idle === null ? '—' : 'moving'}</span>;
      },
      nowrap: true,
      hide: 'lg',
    },
  ];

  return (
    <Panel title="Scoring" dense>
      <Note>
        <b>One answer-key version, every shift, all or nothing.</b> Publishing a key version scores every eligible sheet of every shift against it, in batches. If the work is interrupted, the unfinished batches are run again and no sheet is scored twice or missed.
      </Note>
      {outcome ? (
        <div style={{ marginTop: 10 }}>
          <ResultNote title={`Key version ${outcome.keyVersion} checked`} onClose={() => setOutcome(null)}>
            {(outcome.requeuedChunks ?? 0) > 0 ? `${fmtCount(outcome.requeuedChunks)} batches were queued again.` : 'Nothing was left to queue.'}{' '}
            {outcome.audited ? `${fmtCount(outcome.missingScores ?? 0)} eligible sheets had no score and were scored now.` : ''}
          </ResultNote>
        </div>
      ) : null}
      <div style={{ marginTop: 10 }}>
        <DataTable
          label="Scoring of each answer-key version"
          rows={rows}
          columns={cols}
          rowKey={(r) => r.runId}
          error={runs.error}
          onRetry={() => void runs.reload()}
          service="Scoring"
          refreshing={runs.refreshing}
          pageSize={0}
          maxHeight={300}
          emptyTitle="No answer key has been scored yet"
          empty={<p className="dk-sub" style={{ padding: 12 }}>Scoring starts when the first answer key is published. There is nothing to resume.</p>}
          rowActions={
            canAct
              ? (r) => (
                  <Btn size="sm" variant="outline" disabled={busy} onClick={() => void resume(r)} title={r.state === 'RUNNING' ? 'Queue the batches that are not done again' : 'Check the run: score any eligible sheet that has no score'}>
                    {r.state === 'RUNNING' ? 'Resume' : 'Check again'}
                  </Btn>
                )
              : undefined
          }
          actionsHeader="Resume or check this run"
          footer={<span className="muted">Waiting for a score at the latest key: <b className="num">{summary.data ? fmtCount(summary.data.pendingScoring) : '…'}</b> eligible sheets.</span>}
        />
      </div>
    </Panel>
  );
}
