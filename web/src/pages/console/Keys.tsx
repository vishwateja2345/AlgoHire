import { useMemo } from 'react';
import { fmtCount } from '../../lib/format';
import { useExam, useExamPath } from '../../lib/exam';
import { useApi, useDocTitle } from '../../lib/hooks';
import { Alert, Tabs } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { KpiRow, PanelError, StatusTag, useCan } from './kit';
import type { KpiItem } from './kit';
import { PanelBoundary, Stamp, useExamClockSync, useTabParam } from './deskkit/kit';
import { ObjectionsPanel } from './keysdesk/ObjectionsPanel';
import { PublishForm } from './keysdesk/PublishForm';
import { VersionsPanel } from './keysdesk/VersionsPanel';
import type { ObjSummary, ScoringSummary, VersionsResp } from './keysdesk/types';
import './keys.css';

type TabId = 'versions' | 'publish' | 'objections';
const TABS = ['versions', 'publish', 'objections'] as const;

export default function Keys() {
  useDocTitle('Answer keys');
  const { examId, exam } = useExam();
  const ex = useExamPath();
  useExamClockSync(examId);
  const canEdit = useCan('key_expert');
  const [tab, setTab] = useTabParam<TabId>(TABS, 'versions');

  const versions = useApi<VersionsResp>(ex('/keys/versions'), { pollMs: 15_000 });
  const objections = useApi<ObjSummary>(ex('/objections/summary'), { pollMs: 15_000 });
  const scoring = useApi<ScoringSummary>(ex('/scoring/summary'), { pollMs: (d) => (d?.pendingScoring ? 3000 : 15_000) });

  const list = useMemo(() => versions.data?.versions ?? [], [versions.data]);
  const latest = list[list.length - 1];
  const fin = list.filter((v) => v.finalisedAt || v.final).pop();
  const fee = exam?.objectionFeePaise ?? 10_000;
  const sc = scoring.data;
  const run = sc?.rescoreRuns.find((r) => r.keyVersion === latest?.version);

  const kpis: KpiItem[] = [
    {
      key: 'latest',
      label: 'Latest version',
      value: latest ? `Version ${latest.version}` : 'None yet',
      sub: latest ? (
        <span>
          {latest.status === 'PROVISIONAL' ? 'Provisional' : 'Revised'}, published <Stamp at={latest.publishedAt} inline />
        </span>
      ) : (
        'No key published'
      ),
    },
    { key: 'final', label: 'Final version', value: fin ? `Version ${fin.version}` : 'Not set', sub: fin ? (fin.version === latest?.version ? 'It is the latest' : `Version ${latest?.version} is newer`) : 'Results cannot be published yet', tone: fin ? (fin.version === latest?.version ? 'ok' : 'sun') : 'bad' },
    {
      key: 'obj',
      label: 'Objections',
      value: objections.data ? fmtCount(objections.data.total) : objections.error ? '—' : '…',
      sub: objections.data ? `${fmtCount(objections.data.byStatus.FILED)} filed · ${fmtCount(objections.data.byStatus.UPHELD)} upheld · ${fmtCount(objections.data.byStatus.REJECTED)} rejected` : 'Summary unavailable',
    },
    {
      key: 'score',
      label: 'Re-scoring the latest key',
      value: run ? (run.state === 'RUNNING' ? `${run.chunksDone} of ${run.chunksTotal} chunks` : run.state === 'SCORED' ? 'Normalising' : 'Complete') : sc ? '—' : scoring.error ? '—' : '…',
      sub: sc ? (sc.pendingScoring ? `${fmtCount(sc.pendingScoring)} sheets not yet scored` : 'Every eligible sheet is scored') : 'Scoring status unavailable',
      tone: run?.state === 'RUNNING' ? 'sun' : run ? 'ok' : undefined,
    },
  ];

  return (
    <div className="keys-desk">
      <ConsoleHead
        title="Answer keys and objections"
        lede={`Subject experts publish the key, decide objections and finalise the version results are built on.${exam ? ` ${exam.shortName || exam.name}.` : ''}`}
      />

      <PanelBoundary what="Key figures">
        <KpiRow items={kpis} loading={!versions.data && !versions.error} />
      </PanelBoundary>
      {versions.error && !versions.data ? <PanelError error={versions.error} onRetry={() => void versions.reload()} service="Keys" /> : null}
      {sc?.pendingScoring && latest ? (
        <Alert tone="warn" icon="hourglass" title="Scoring is catching up with the latest key">
          {fmtCount(sc.pendingScoring)} eligible sheets are not scored against version {latest.version} yet; results cannot be built until every sheet is. This strip updates by itself.
        </Alert>
      ) : null}

      <Tabs
        label="Answer keys desk"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'versions', label: 'Versions', count: list.length || undefined },
          { id: 'publish', label: 'Publish a revision' },
          {
            id: 'objections',
            label: (
              <>
                Objections{objections.data?.byStatus.FILED ? <span className="count">{fmtCount(objections.data.byStatus.FILED)}</span> : null}
              </>
            ),
          },
        ]}
      />

      <div className="keys-tab">
        {tab === 'versions' ? (
          <PanelBoundary what="Versions">
            <VersionsPanel
              path={ex}
              versions={list}
              latest={latest?.version ?? null}
              contested={objections.data?.mostContested}
              filedCount={objections.data?.byStatus.FILED}
              onChanged={() => {
                void versions.reload();
                void objections.reload();
                void scoring.reload();
              }}
            />
          </PanelBoundary>
        ) : tab === 'publish' ? (
          <PanelBoundary what="Publish a revision">
            {canEdit ? (
              <PublishForm
                path={ex}
                latest={latest}
                feePaise={fee}
                onPublished={() => {
                  void versions.reload();
                  void objections.reload();
                  void scoring.reload();
                }}
              />
            ) : (
              <Alert tone="info" icon="lock" title="Publishing is for subject experts">
                You can read every version and diff here. Only a subject expert (or an administrator) may publish a revision or finalise a version.
              </Alert>
            )}
          </PanelBoundary>
        ) : (
          <PanelBoundary what="Objections">
            <ObjectionsPanel
              path={ex}
              summary={objections.data}
              error={objections.error}
              onRetry={() => void objections.reload()}
              latest={latest}
              feePaise={fee}
              onChanged={() => {
                void versions.reload();
                void objections.reload();
              }}
            />
          </PanelBoundary>
        )}
      </div>
      {latest ? (
        <p className="dk-sub">
          Status key: <StatusTag status="PROVISIONAL" tone="warn" /> open to objections · <StatusTag status="REVISED" tone="info" /> built on an earlier version · <StatusTag status="FINAL" tone="ok" /> results are built on it.
        </p>
      ) : null}
    </div>
  );
}
