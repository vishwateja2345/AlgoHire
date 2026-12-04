import { useMemo } from 'react';
import { fmtCount } from '../../lib/format';
import { useExam, useExamPath } from '../../lib/exam';
import { useApi, useDocTitle } from '../../lib/hooks';
import { Tabs } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { PanelError, useCan } from './kit';
import { PanelBoundary, useExamClockSync, useTabParam } from './deskkit/kit';
import { Callout, Note } from './review/calm';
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
  const ob = objections.data;
  const reload = () => {
    void versions.reload();
    void objections.reload();
    void scoring.reload();
  };

  return (
    <div className="keys-desk">
      <ConsoleHead
        title="Answer keys and objections"
        lede={`Subject experts publish the key, decide objections and finalise the version results are built on.${exam ? ` ${exam.shortName || exam.name}.` : ''}`}
      />

      <PanelBoundary what="Key status">
        {versions.data && latest ? (
          <p className="ky-status">
            {!fin ? (
              <>
                <b>No version is final yet.</b> Results cannot be published until one is.
              </>
            ) : fin.version === latest.version ? (
              <>
                <b>Version {fin.version} is final.</b> Results are built on it.
              </>
            ) : (
              <span className="ky-amber">
                <b>Version {fin.version} is final, but version {latest.version} is newer.</b> Results built on version {fin.version} are out of date.
              </span>
            )}
          </p>
        ) : !versions.error && !versions.data ? (
          <div className="skel" style={{ height: 22, maxWidth: 420 }} />
        ) : null}
      </PanelBoundary>
      {versions.error && !versions.data ? <PanelError error={versions.error} onRetry={() => void versions.reload()} service="Answer keys" /> : null}
      {sc?.pendingScoring && latest ? (
        <Note title="Scoring is catching up with the latest key">
          {fmtCount(sc.pendingScoring)} eligible sheets are not scored against version {latest.version} yet
          {run?.state === 'RUNNING' ? ` (${fmtCount(run.chunksDone)} of ${fmtCount(run.chunksTotal)} parts done)` : ''}; results cannot be built until every sheet is. This updates by itself.
        </Note>
      ) : null}

      <Tabs
        label="Answer keys desk"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'versions', label: list.length ? `Versions (${list.length})` : 'Versions' },
          { id: 'publish', label: 'Publish a revision' },
          { id: 'objections', label: ob?.byStatus.FILED ? `Objections (${fmtCount(ob.byStatus.FILED)} to decide)` : 'Objections' },
        ]}
      />

      <div className="keys-tab">
        {tab === 'versions' ? (
          <PanelBoundary what="Versions">
            <VersionsPanel path={ex} versions={list} latest={latest?.version ?? null} contested={ob?.mostContested} filedCount={ob?.byStatus.FILED} onChanged={reload} />
          </PanelBoundary>
        ) : tab === 'publish' ? (
          <PanelBoundary what="Publish a revision">
            {canEdit ? (
              <PublishForm path={ex} latest={latest} feePaise={fee} filedTotal={ob?.byStatus.FILED} onPublished={reload} />
            ) : (
              <Callout title="Publishing is for subject experts">
                You can read every version and diff here. Only a subject expert (or an administrator) may publish a revision or finalise a version.
              </Callout>
            )}
          </PanelBoundary>
        ) : (
          <PanelBoundary what="Objections">
            <ObjectionsPanel
              path={ex}
              summary={ob}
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
    </div>
  );
}
