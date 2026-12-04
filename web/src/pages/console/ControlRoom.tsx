import { useCallback, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useExam } from '../../lib/exam';
import { fmtHms, fmtStamp } from '../../lib/format';
import { useDocTitle } from '../../lib/hooks';
import { useTechnicalNames } from '../../lib/labels';
import { useSession } from '../../lib/session';
import { Icon } from '../../ui/Icon';
import './control.css';
import { useAttention, useFreshness } from './control/attention';
import type { TabId } from './control/attention';
import Checks from './control/Checks';
import Components from './control/Components';
import { ControlProvider, useControl } from './control/data';
import Overview from './control/Overview';
import PanelBoundary from './control/PanelBoundary';
import { Check } from './control/parts';
import Tools, { TOOLS } from './control/Tools';
import type { ToolId } from './control/Tools';
import WorkQueues from './control/WorkQueues';

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'components', label: 'Components' },
  { id: 'queues', label: 'Work queues' },
  { id: 'checks', label: 'Integrity checks' },
  { id: 'tools', label: 'Diagnostics' },
];

function useRoute() {
  const [sp, setSp] = useSearchParams();
  const { hash } = useLocation();
  const trace = Boolean(sp.get('trace')) || hash === '#trace';
  const tab: TabId = trace ? 'tools' : (TABS.find((t) => t.id === sp.get('tab'))?.id ?? 'overview');
  const tool: ToolId = trace ? 'trace' : (TOOLS.find((t) => t.id === sp.get('tool'))?.id ?? 'trace');
  const go = useCallback((nextTab: TabId, nextTool?: ToolId) => {
    setSp((prev) => {
      const next = new URLSearchParams(prev);
      for (const key of ['trace', 'tool', 'component', 'queue']) next.delete(key);
      next.set('tab', nextTab);
      if (nextTab === 'tools') next.set('tool', nextTool ?? 'trace');
      return next;
    }, { preventScrollReset: true });
  }, [setSp]);
  return { tab, tool, go };
}

function Page({ tab, tool, go }: ReturnType<typeof useRoute>) {
  const { exam, refreshAll } = useControl();
  const { error: examError, loading: loadingExam, reload: reloadExams } = useExam();
  const att = useAttention();
  const fresh = useFreshness();
  const [tech, setTech] = useTechnicalNames();
  const [refreshing, setRefreshing] = useState(false);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const active = TABS.find((entry) => entry.id === tab)!;
  const refresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshAll(), examError ? reloadExams() : undefined]);
    } finally {
      setRefreshing(false);
    }
  };
  const move = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    switch (e.key) {
      case 'ArrowRight': next = (index + 1) % TABS.length; break;
      case 'ArrowLeft': next = (index + TABS.length - 1) % TABS.length; break;
      case 'Home': next = 0; break;
      case 'End': next = TABS.length - 1; break;
      default: return;
    }
    e.preventDefault();
    tabs.current[next]?.focus();
    go(TABS[next]!.id);
  };
  return (
    <div className="ctl">
      <header className="ctl-head">
        <div>
          <h1>Control room</h1>
          <p>{exam?.name ?? (examError ? 'Examination list unavailable' : loadingExam ? 'Loading examination…' : 'No examination selected')}</p>
        </div>
        <button type="button" className="btn sm outline ctl-refresh" onClick={() => void refresh()} disabled={refreshing}>
          <Icon name="refresh" size={16} /> {refreshing ? 'Refreshing…' : 'Refresh now'}
        </button>
      </header>
      <div className="ctl-reading">
        <span className={att.level === 'bad' ? 'ctl-bad' : att.level === 'warn' ? 'ctl-warn' : undefined} role="status">
          {att.sentence}
        </span>
        {fresh.at && <span className="ctl-upd">
          {fresh.stale ? 'Last known reading' : 'Updated'}{' '}
          <time dateTime={new Date(fresh.at).toISOString()} title={fmtStamp(fresh.at, true)}>{fresh.stale ? fmtStamp(fresh.at, true) : `${fmtHms(fresh.at)} IST`}</time>
        </span>}
      </div>
      <div className="tabs ctl-tabs" role="tablist" aria-label="Control room sections">
        {TABS.map((t, i) => (
          <button key={t.id} ref={(el) => { tabs.current[i] = el; }} role="tab" type="button" id={`ctl-tab-${t.id}`} tabIndex={t.id === tab ? 0 : -1} aria-selected={t.id === tab} aria-controls="ctl-panel" onKeyDown={(e) => move(e, i)} onClick={() => go(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="ctl-panel" id="ctl-panel" role="tabpanel" tabIndex={0} aria-labelledby={`ctl-tab-${tab}`}>
        {tab !== 'overview' && <div className="ctl-display-options"><Check checked={tech} onChange={setTech}>Show technical names</Check></div>}
        <PanelBoundary key={tab} name={active.label.toLowerCase()}>
          {tab === 'overview' ? <Overview go={go} /> : tab === 'components' ? <Components /> : tab === 'queues' ? <WorkQueues /> : tab === 'checks' ? <Checks /> : <Tools tool={tool} setTool={(t) => go('tools', t)} />}
        </PanelBoundary>
      </div>
    </div>
  );
}

export default function ControlRoom() {
  useDocTitle('Control room');
  const { examId } = useExam();
  const { session } = useSession();
  const route = useRoute();
  return (
    <ControlProvider key={JSON.stringify([session?.sub, examId])} tab={route.tab}>
      <Page {...route} />
    </ControlProvider>
  );
}
