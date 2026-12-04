import { useEffect, useMemo } from 'react';
import { fmtCount, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { useExam, useExamPath } from '../../lib/exam';
import { Alert, Panel, Tabs } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { KpiRow, PanelError, useCan } from './kit';
import type { KpiItem } from './kit';
import { CheckRow, PanelBoundary, noteExamNow, useExamClockSync, useTabParam } from './deskkit/kit';
import { AttendancePanel } from './review/AttendancePanel';
import type { AttendanceSummary } from './review/AttendancePanel';
import { HubsPanel } from './review/HubsPanel';
import type { HubSummary } from './review/HubsPanel';
import { Workbench } from './review/Workbench';
import { KINDS } from './review/types';
import type { ReviewKind } from './review/types';
import './scanning.css';

interface ScanSummary extends AttendanceSummary {
  examId: string;
  asOf: string;
  sheets: { total: number; byStatus: Record<string, number>; voided: number };
  review: { openByKind: Record<string, number>; byKind: Record<string, { open: number; claimed: number; resolved: number }> };
  batches: Record<string, number>;
  hubs: HubSummary[];
  coverage: AttendanceSummary['coverage'] & { complete: boolean; reasons: string[]; presentCount: number; absentCount: number; sheetsStored: number; unreadableOpen: number; corruptOpen: number; conflictOpen: number; notAllocatedOpen: number };
}

type TabId = 'review' | 'hubs' | 'attendance';

export default function Scanning() {
  useDocTitle('Scanning and review');
  const { examId, exam } = useExam();
  const ex = useExamPath();
  useExamClockSync(examId);
  const canSummary = useCan('scanning_ops', 'results_officer');
  const canOps = useCan('scanning_ops');
  const summary = useApi<ScanSummary>(ex('/scanning/summary'), { pollMs: 6000, enabled: canSummary });
  const s = summary.data;
  useEffect(() => {
    if (s?.asOf) noteExamNow(s.asOf);
  }, [s?.asOf]);

  const tabs = useMemo(() => (canOps ? (['review', 'hubs', 'attendance'] as const) : (['review'] as const)), [canOps]);
  const [tab, setTab] = useTabParam<TabId>(tabs, 'review');

  const counts = useMemo<Partial<Record<ReviewKind, number>> | null>(() => (s ? Object.fromEntries(KINDS.map((k) => [k, s.review.openByKind[k] ?? 0])) : null), [s]);
  const unresolved = counts ? KINDS.reduce((n, k) => n + (counts[k] ?? 0), 0) : null;

  const flagged = s ? (s.review.openByKind.ABSENT_CONFLICT ?? 0) + (s.review.openByKind.CONFLICTING_UPLOAD ?? 0) + (s.review.openByKind.NOT_ALLOCATED ?? 0) : 0;
  const kpis: KpiItem[] = s
    ? [
        { key: 'recv', label: 'Sheets received', value: fmtCount(s.sheets.total), sub: `${fmtCount(s.coverage.presentCount)} candidates present` },
        { key: 'read', label: 'Read', value: fmtCount(s.sheets.byStatus.READ ?? 0), sub: 'by machine or by a person', tone: 'ok' },
        { key: 'flag', label: 'Flagged', value: fmtCount(flagged), sub: 'absent, conflicting or no seat', tone: flagged ? 'sun' : undefined },
        { key: 'unread', label: 'Unreadable', value: fmtCount(s.sheets.byStatus.UNREADABLE ?? 0), sub: `${fmtCount(s.sheets.byStatus.CORRUPT ?? 0)} corrupt`, tone: (s.sheets.byStatus.UNREADABLE ?? 0) + (s.sheets.byStatus.CORRUPT ?? 0) ? 'bad' : undefined },
        { key: 'void', label: 'Voided', value: fmtCount(s.sheets.voided), sub: 'left out of scoring for good' },
        { key: 'up', label: 'Uploads in progress', value: fmtCount(s.batches.OPEN ?? 0), sub: `${fmtCount(s.batches.COMPLETE ?? 0)} batches complete`, tone: s.batches.OPEN ? 'sun' : 'ok' },
      ]
    : [];

  return (
    <div className="scan-desk">
      <ConsoleHead
        title="Scanning and review"
        lede={`Answer-sheet images arrive from the district hubs; sheets the machine cannot read, or that need a decision, are reviewed here by people.${exam ? ` ${exam.shortName || exam.name}.` : ''}`}
      />

      {canSummary ? (
        <PanelBoundary what="Key figures">
          {summary.error && !s ? <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Scanning" /> : <KpiRow items={kpis} loading={!s} />}
        </PanelBoundary>
      ) : null}

      {canSummary && s ? (
        <PanelBoundary what="Finality check">
          <Panel title="Finality check" icon="shield-check" dense className="scan-final">
            <ul className="dk-checks">
              <CheckRow ok={s.coverage.complete} title={s.coverage.complete ? 'Scanning is complete: nothing is waiting for a machine or a person' : `Scanning is not complete: ${fmtCount(s.coverage.reasons.length)} thing${s.coverage.reasons.length === 1 ? '' : 's'} still open`}>
                {s.coverage.complete ? (
                  <>Every present candidate has a read sheet. As of {fmtStamp(s.asOf, true)}.</>
                ) : (
                  <>
                    <ul className="dk-textlist">
                      {s.coverage.reasons.map((r) => (
                        <li key={r}>{r}.</li>
                      ))}
                    </ul>
                    Scoring of machine-read sheets carries on. The final normalisation and publication wait until this list is empty.
                  </>
                )}
              </CheckRow>
            </ul>
          </Panel>
        </PanelBoundary>
      ) : null}

      {tabs.length > 1 ? (
        <Tabs
          label="Scanning desk"
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'review', label: 'Review queue', count: unresolved ?? undefined },
            { id: 'hubs', label: 'Hubs and uploads', count: s?.hubs.length },
            { id: 'attendance', label: 'Attendance' },
          ]}
        />
      ) : null}

      <div className="scan-tab">
        {tab === 'review' ? (
          examId ? (
            <PanelBoundary what="Review queue">
              <Workbench examId={examId} counts={counts} onChanged={() => void summary.reload()} />
            </PanelBoundary>
          ) : (
            <Alert tone="info">Choose an examination to see its review queue.</Alert>
          )
        ) : tab === 'hubs' ? (
          <PanelBoundary what="Hubs and uploads">
            {summary.error && !s ? <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Scanning" /> : examId ? <HubsPanel examId={examId} hubs={s?.hubs} /> : null}
          </PanelBoundary>
        ) : (
          <PanelBoundary what="Attendance">
            {summary.error && !s ? <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Scanning" /> : examId ? <AttendancePanel examId={examId} summary={s} canApply={canOps} onReview={() => setTab('review')} /> : null}
          </PanelBoundary>
        )}
      </div>
    </div>
  );
}
