import { useEffect, useMemo } from 'react';
import { fmtCount, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { useExam, useExamPath } from '../../lib/exam';
import { Panel, Tabs } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, PanelError, useCan } from './kit';
import { PanelBoundary, noteExamNow, useExamClockSync, useTabParam } from './deskkit/kit';
import { AttendancePanel } from './review/AttendancePanel';
import type { AttendanceSummary } from './review/AttendancePanel';
import { HubsPanel } from './review/HubsPanel';
import type { HubSummary } from './review/HubsPanel';
import { Workbench } from './review/Workbench';
import { More, Summary } from './review/calm';
import type { SummaryItem } from './review/calm';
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
  const unreadable = s?.sheets.byStatus.UNREADABLE ?? 0;
  const damaged = s?.sheets.byStatus.CORRUPT ?? 0;
  const items: SummaryItem[] = s
    ? [
        { key: 'recv', label: 'Sheets received', value: fmtCount(s.sheets.total) },
        { key: 'read', label: 'Read', value: fmtCount(s.sheets.byStatus.READ ?? 0) },
        { key: 'flag', label: 'Held for review', value: fmtCount(flagged) },
        { key: 'unread', label: 'Could not be read', value: fmtCount(unreadable + damaged) },
        { key: 'void', label: 'Voided', value: fmtCount(s.sheets.voided) },
        { key: 'up', label: 'Uploads in progress', value: fmtCount(s.batches.OPEN ?? 0) },
      ]
    : [];
  const open = s?.coverage.reasons.length ?? 0;

  return (
    <div className="scan-desk">
      <ConsoleHead
        title="Scanning and review"
        lede={`Answer-sheet images arrive from the district hubs. Sheets the machine could not read, or that need a decision, are checked here by people.${exam ? ` ${exam.name}.` : ''}`}
      />
      <ExamGate>
        {canSummary ? (
          <PanelBoundary what="Where scanning stands">
            {summary.error && !s ? (
              <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Answer-sheet scanning" />
            ) : (
              <Panel title="Where scanning stands" dense>
                {s ? (
                  <>
                    <p className="scan-state">
                      <b>{s.coverage.complete ? 'Scanning is complete: nothing is waiting for a machine or a person.' : `Scanning is not complete: ${fmtCount(open)} thing${open === 1 ? ' is' : 's are'} still open.`}</b>{' '}
                      <span className="muted">As of {fmtStamp(s.asOf, true)}.</span>
                    </p>
                    <Summary items={items} label="Scanning at a glance" />
                    {!s.coverage.complete ? (
                      <div style={{ marginTop: 10 }}>
                        <More summary={`What is still open (${fmtCount(open)})`}>
                          <ul className="dk-textlist scan-open">
                            {s.coverage.reasons.map((r) => (
                              <li key={r}>{r}.</li>
                            ))}
                          </ul>
                          <p className="dk-sub" style={{ marginTop: 6 }}>
                            Scoring of the sheets already read carries on. The final normalisation and publication wait until this list is empty.
                          </p>
                        </More>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="skel" style={{ height: 96 }} aria-hidden="true" />
                )}
              </Panel>
            )}
          </PanelBoundary>
        ) : null}

        {tabs.length > 1 ? (
          <Tabs
            label="Scanning desk"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'review', label: unresolved ? `Review queue (${fmtCount(unresolved)})` : 'Review queue' },
              { id: 'hubs', label: 'Hubs and uploads' },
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
            ) : null
          ) : tab === 'hubs' ? (
            <PanelBoundary what="Hubs and uploads">
              {summary.error && !s ? <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Answer-sheet scanning" /> : examId ? <HubsPanel examId={examId} hubs={s?.hubs} /> : null}
            </PanelBoundary>
          ) : (
            <PanelBoundary what="Attendance">
              {summary.error && !s ? <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Answer-sheet scanning" /> : examId ? <AttendancePanel key={examId} examId={examId} summary={s} canApply={canOps} onReview={() => setTab('review')} /> : null}
            </PanelBoundary>
          )}
        </div>
      </ExamGate>
    </div>
  );
}
