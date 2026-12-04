import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApi, useDocTitle } from '../../lib/hooks';
import { useExam, useExamPath } from '../../lib/exam';
import { Tabs } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, useCan } from './kit';
import { PanelBoundary, noteExamNow, useExamClockSync, useTabParam } from './deskkit/kit';
import { Callout as Alert } from './review/calm';
import { ClockStrip } from './resultsdesk/Clock';
import { ChangesPanel, useSelectionDelta } from './resultsdesk/Changes';
import { DepartmentsPanel } from './resultsdesk/Departments';
import { Explorer } from './resultsdesk/Explorer';
import { NormRunsPanel } from './resultsdesk/NormRuns';
import { PublishGate } from './resultsdesk/Preflight';
import type { ScanBrief } from './resultsdesk/Preflight';
import { RebuildPanel } from './resultsdesk/Rebuild';
import { LedgerPanel, ManifestPanel } from './resultsdesk/Revisions';
import { ScoringRunsPanel } from './resultsdesk/ScoringRuns';
import { SpecsPanel } from './resultsdesk/Specs';
import { StagePanel } from './resultsdesk/Stage';
import { runNumbers } from './resultsdesk/types';
import type { Manifest, NormRunList, Pipeline, ScoringRuns, ScoringSummary, SpecList } from './resultsdesk/types';
import './resultsdesk/resultsdesk.css';

type TabId = 'publication' | 'scoring' | 'revisions' | 'merit';
const TABS = ['publication', 'scoring', 'revisions', 'merit'] as const;
type DetailTab = 'manifest' | 'changes' | 'departments';

/** One revision in full: its manifest, what it changed against the one before, and which departments were told. */
function RevisionDetail({ path, r, all, numbers, onChanged }: { path: (s: string) => string | null; r: Manifest; all: Manifest[]; numbers: Map<string, number>; onChanged: () => void }) {
  const [tab, setTab] = useState<DetailTab>('manifest');
  const sel = useSelectionDelta(path, r);
  const showChanges = !!r.previousRevision;
  const tabs = [
    { id: 'manifest' as const, label: 'Manifest' },
    ...(showChanges ? [{ id: 'changes' as const, label: 'What changed' }] : []),
    { id: 'departments' as const, label: 'Departments notified' },
  ];
  const active = tabs.some((t) => t.id === tab) ? tab : 'manifest';
  return (
    <div className="rd-detail">
      <Tabs<DetailTab> label={`Revision ${r.revision}`} value={active} onChange={setTab} tabs={tabs} />
      <div style={{ marginTop: 12 }}>
        {active === 'manifest' ? (
          <PanelBoundary what="Manifest">
            <ManifestPanel path={path} r={r} all={all} numbers={numbers} onChanged={onChanged} />
          </PanelBoundary>
        ) : active === 'changes' ? (
          <PanelBoundary what="What changed">
            <ChangesPanel path={path} r={r} delta={sel.delta} deltaError={sel.error} deltaLoading={sel.loading} />
          </PanelBoundary>
        ) : (
          <PanelBoundary what="Departments notified">
            <DepartmentsPanel path={path} r={r} delta={sel.delta} />
          </PanelBoundary>
        )}
      </div>
    </div>
  );
}

export default function ResultsDesk() {
  useDocTitle('Results desk');
  const { examId, exam } = useExam();
  const ex = useExamPath();
  useExamClockSync(examId);
  const officer = useCan('results_officer');
  const [tab, setTab] = useTabParam<TabId>(TABS, 'publication');
  const [pick, setPick] = useState<number | null>(null);

  const pipeline = useApi<Pipeline>(ex('/results/pipeline'), { pollMs: (d) => (d?.revisions.some((r) => r.status === 'STAGING' || r.status === 'STAGED') ? 2500 : 6000) });
  const scoring = useApi<ScoringSummary>(ex('/scoring/summary'), { pollMs: (d) => (d?.rescoreRuns.some((r) => r.state === 'RUNNING') ? 3000 : 10_000), enabled: officer });
  const scan = useApi<ScanBrief>(ex('/scanning/summary'), { pollMs: 10_000 });
  const runs = useApi<ScoringRuns>(ex('/scoring/runs'), { pollMs: (d) => (d?.runs.some((r) => r.state === 'RUNNING') ? 3000 : 12_000), enabled: officer && tab === 'scoring' });
  const specs = useApi<SpecList>(ex('/scoring/normalisation/specs'), { enabled: officer });
  const norms = useApi<NormRunList>(ex('/scoring/normalisation/runs'), { pollMs: (d) => (d?.runs.some((r) => r.state === 'RUNNING') ? 2500 : 12_000), enabled: officer });

  const p = pipeline.data;
  useEffect(() => {
    if (p?.now) noteExamNow(p.now);
  }, [p?.now]);

  const manifests = useMemo(() => p?.revisions ?? [], [p]);
  const numbers = useMemo(() => runNumbers(norms.data?.runs), [norms.data]);
  const inFlight = [...manifests].reverse().find((r) => r.status === 'STAGING' || r.status === 'STAGED');
  const live = manifests.find((r) => r.status === 'PUBLISHED');
  const selected = manifests.find((r) => r.revision === pick) ?? inFlight ?? live ?? manifests[manifests.length - 1];

  const openRevision = useCallback(
    (n: number) => {
      setPick(n);
      setTab('revisions');
    },
    [setTab],
  );
  const refresh = useCallback(() => {
    void pipeline.reload();
    void scoring.reload();
    void norms.reload();
  }, [pipeline, scoring, norms]);
  const gotoScoring = useCallback(() => setTab('scoring'), [setTab]);

  return (
    <div className="rd-desk">
      <ConsoleHead title="Results desk" lede={`Prepare the marks, stage a numbered revision, publish it at the announced minute, and correct it in the open when it has to change.${exam ? ` ${exam.name}.` : ''}`} />
      <ExamGate>
        <PanelBoundary what="Clock">
          <ClockStrip pipeline={p} onOpenRevision={openRevision} />
        </PanelBoundary>

        <Tabs<TabId>
          label="Results desk"
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'publication', label: 'Publication' },
            { id: 'scoring', label: 'Scoring and normalisation' },
            { id: 'revisions', label: 'Revisions' },
            { id: 'merit', label: 'Merit list' },
          ]}
        />

        <div className="rd-tab">
          {tab === 'publication' ? (
            <>
              <PanelBoundary what="Publication gate">
                <PublishGate pipeline={p} error={pipeline.error} onRetry={() => void pipeline.reload()} scoring={scoring.data} scan={scan.data} goto={gotoScoring} />
              </PanelBoundary>
              <PanelBoundary what="Stage a revision">
                {officer ? (
                  <StagePanel path={ex} pipeline={p} numbers={numbers} onStaged={refresh} />
                ) : (
                  <Alert tone="info" title="Staging is for the results officer">
                    You can read the gate and every revision here. Only the results officer (or an administrator) stages and withdraws revisions.
                  </Alert>
                )}
              </PanelBoundary>
            </>
          ) : tab === 'scoring' ? (
            <>
              <PanelBoundary what="Scoring">
                <ScoringRunsPanel path={ex} runs={runs} summary={scoring} />
              </PanelBoundary>
              <PanelBoundary what="Normalisation specification">
                <SpecsPanel path={ex} specs={specs} />
              </PanelBoundary>
              <PanelBoundary what="Normalisation runs">
                <NormRunsPanel path={ex} runs={norms} specs={specs} summary={scoring} latestSpec={specs.data?.latestVersion ?? null} numbers={numbers} onStarted={refresh} />
              </PanelBoundary>
            </>
          ) : tab === 'revisions' ? (
            <>
              <PanelBoundary what="Revisions">
                <LedgerPanel rows={p ? manifests : undefined} error={pipeline.error} onRetry={() => void pipeline.reload()} selected={selected?.revision ?? null} onSelect={setPick} />
              </PanelBoundary>
              {selected ? <RevisionDetail key={selected.revision} path={ex} r={selected} all={manifests} numbers={numbers} onChanged={refresh} /> : null}
              <PanelBoundary what="Recovery tool">
                <RebuildPanel path={ex} manifests={manifests} onChanged={refresh} />
              </PanelBoundary>
            </>
          ) : (
            <PanelBoundary what="Merit list">
              <Explorer path={ex} manifests={manifests} gotoRevisions={() => setTab('revisions')} />
            </PanelBoundary>
          )}
        </div>
      </ExamGate>
    </div>
  );
}
