import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, apiFull } from '../../lib/api';
import { useExamPath } from '../../lib/exam';
import { asArray, isObj, num } from '../../lib/extract';
import { fmtCount, fmtDur, fmtPct } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { DISTRICTS, districtName } from '../../lib/reference';
import { useSession } from '../../lib/session';
import { useToast } from '../../lib/toast';
import { Alert, Btn, Empty, Field, KV, Meter, Panel, Tabs } from '../../ui/comp';
import { Dialog } from '../../ui/dialog';
import { Icon } from '../../ui/Icon';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, AuditDrawer, Consequences, DataTable, Digest, FilterBar, FilterField, JsonPeek, KpiRow, OpState, PanelError, ResultNote, SearchBox, ShortId, StatusTag, TableLegend, When, errorInfo, fmtLong, useCan, useConfirmed } from './kit';
import type { Col, OpPhase } from './kit';
import './allocation.css';

/* ------------------------------------------------------------------ what the allocation service says (services/allocation/routes.ts) */
interface Slice {
  capacity: number;
  assigned: number;
  free: number;
  utilisation: number;
  ground: { capacity: number; assigned: number };
  scribe: { capacity: number; assigned: number };
}
interface ShiftSlice extends Slice {
  shift: number;
}
interface CentreRow extends Slice {
  centreId: string;
  name: string;
  district: string;
  status: 'ACTIVE' | 'CANCELLED';
  shifts: ShiftSlice[];
}
interface DistrictRow extends Slice {
  district: string;
  name: string;
  centres: number;
  unallocated: number;
  shifts: ShiftSlice[];
}
interface Summary {
  examId: string;
  shifts: number[];
  seed: string | null;
  totals: Slice & { centres: number; activeCentres: number; cancelledCentres: number };
  applicants: { active: number; withdrawn: number; seated: number; unseated: number; unallocated: number; unallocatedNoAccessibleSeat: number; pendingNextRun: number };
  districts: DistrictRow[];
  centres?: CentreRow[];
  runs: { latestFull: { runId: string; outcome: string; inputDigest: string; outputDigest: string; finishedAt: string | null } | null };
}
interface Run {
  runId: string;
  kind: 'FULL' | 'TOPUP' | 'CANCEL_MOVE';
  seed: string;
  replace: boolean;
  state: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  outcome: 'APPLIED' | 'UNCHANGED' | 'REJECTED' | null;
  centreId: string | null;
  reason: string | null;
  requestedBy: string | null;
  inputDigest: string | null;
  outputDigest: string | null;
  stats: Record<string, any> | null;
  error: { status: number; code: string; message: string; details?: Record<string, any> } | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  affected?: number | null;
  moved?: number | null;
  unplaced?: number | null;
}
interface VerifyResult {
  runId: string;
  source: 'snapshot' | 'current-data';
  identical: boolean;
  inputDigest: string | null;
  outputDigest: string | null;
  recomputedInputDigest: string;
  recomputedDigest: string;
  inputChanged?: boolean;
  applicants: number;
}
interface DigestDoc {
  count: number;
  digest: string;
}
interface CardsSummaryLite {
  cards?: Record<string, number>;
  queued?: { urgentWaiting?: number };
}

interface StartedRun {
  id: string;
  kind: 'FULL' | 'TOPUP';
  replace: boolean;
  startedAt: number;
  traceId?: string;
}
type StartRun = (kind: 'FULL' | 'TOPUP', seed: string, replace: boolean) => Promise<void>;
type Tab = 'centres' | 'runs' | 'cancel';
const KIND_LABEL: Record<Run['kind'], string> = { FULL: 'Full allocation', TOPUP: 'Top-up', CANCEL_MOVE: 'Centre cancellation' };
const isOpen = (r: Run): boolean => r.state === 'QUEUED' || r.state === 'RUNNING';
const seatedAt = (c: CentreRow): number => c.shifts.reduce((n, s) => n + s.assigned, 0);
const phaseOf = (r: Run): OpPhase => (r.state === 'COMPLETED' ? 'done' : r.state === 'FAILED' ? 'failed' : r.state === 'RUNNING' ? 'running' : 'queued');

function AllocationDesk() {
  useDocTitle('Allocation desk');
  const ex = useExamPath();
  const { session } = useSession();
  const isAdmin = session?.role === 'admin';
  const [sp, setSp] = useSearchParams();
  const tab: Tab = (['centres', 'runs', 'cancel'] as const).find((t) => t === sp.get('tab')) ?? 'centres';
  const setTab = useCallback(
    (t: Tab) =>
      setSp(
        (prev) => {
          const n = new URLSearchParams(prev);
          n.set('tab', t);
          return n;
        },
        { replace: true },
      ),
    [setSp],
  );

  const summary = useApi<Summary>(ex('/allocation/summary'), { pollMs: 30_000 });
  const runsQ = useApi<{ items: Run[] }>(ex('/allocation/runs?limit=100'), { pollMs: (d) => (asArray<Run>(d, 'items').some(isOpen) ? 1500 : 15_000) });
  const runs = useMemo(() => (runsQ.data ? asArray<Run>(runsQ.data, 'items') : undefined), [runsQ.data]);

  // a run that finishes changes the seats: refresh the figures
  const open = (runs ?? []).filter(isOpen).length;
  const prevOpen = useRef(open);
  useEffect(() => {
    if (prevOpen.current > 0 && open === 0) void summary.reload();
    prevOpen.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const s = summary.data;
  const centres = s?.centres ?? [];
  const [district, setDistrict] = useState('');
  const [status, setStatus] = useState('');
  const [runOpen, setRunOpen] = useState(false);
  const [active, setActive] = useState<StartedRun | null>(null);
  const [demoOpen, setDemoOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);

  const cancelRuns = (runs ?? []).filter((r) => r.kind === 'CANCEL_MOVE');
  const fullDone = (runs ?? []).filter((r) => r.kind === 'FULL' && r.state === 'COMPLETED');

  const kpis = s
    ? [
        { key: 'a', label: 'Applicants', value: fmtCount(s.applicants.active), sub: `${fmtCount(s.applicants.withdrawn)} withdrawn, not counted` },
        { key: 'seated', label: 'Seated', value: fmtCount(s.applicants.seated), tone: 'ok' as const, sub: 'each holds exactly one seat' },
        {
          key: 'unseated',
          label: 'Unseated',
          value: fmtCount(s.applicants.unseated),
          tone: s.applicants.unseated > 0 ? ('sun' as const) : ('ok' as const),
          sub: s.applicants.unseated === 0 ? 'everyone has a seat' : `${fmtCount(s.applicants.pendingNextRun)} waiting for the next run${s.applicants.unallocated ? `, ${fmtCount(s.applicants.unallocated)} reported with no seat` : ''}`,
        },
        { key: 'c', label: 'Centres', value: fmtCount(s.totals.activeCentres), sub: `${s.totals.cancelledCentres} cancelled · ${s.districts.filter((d) => d.centres > 0).length} districts` },
        { key: 'cap', label: 'Capacity', value: fmtCount(s.totals.capacity), sub: `seats over ${s.shifts.length} shifts · ${fmtCount(s.totals.free)} free` },
        { key: 'u', label: 'Utilisation', value: fmtPct(s.totals.utilisation, 1), sub: fullest(centres) },
      ]
    : [];

  const filteredCentres = useMemo(() => centres.filter((c) => (!district || c.district === district) && (!status || c.status === status)), [centres, district, status]);

  const startRun: StartRun = async (kind, seed, replace) => {
    const p = ex('/allocation/runs');
    if (!p) throw new Error('Choose an examination first.');
    const r = await apiFull<{ runId: string }>(p, { method: 'POST', body: { kind, seed: seed.trim() || 'ssrb', replace } });
    setActive({ id: r.data.runId, kind, replace, startedAt: Date.now(), traceId: r.traceId });
    setTab('runs');
    void runsQ.reload();
  };

  const toCancel = (id: string) => {
    setPicked(id);
    setTab('cancel');
  };

  return (
    <div className="kit-page alloc-page stack">
      <ConsoleHead
        title="Allocation desk"
        lede="Seats are allotted by district preference, then by the time of application, with accessibility needs met first. Running the allocation again on the same data must give exactly the same result; the digests below let you check that."
        actions={
          <>
            {isAdmin ? (
              <Btn variant="ghost" icon="sliders" onClick={() => setDemoOpen(true)} title="Demo helper: creates centres for a rehearsal exam">
                Demo: generate centres
              </Btn>
            ) : null}
            <Btn variant="outline" icon="map-pin" onClick={() => setTab('cancel')}>
              Cancel a centre
            </Btn>
            <Btn icon="play" onClick={() => setRunOpen(true)}>
              Run allocation
            </Btn>
          </>
        }
      />

      {summary.error && !s ? <PanelError error={summary.error} onRetry={() => void summary.reload()} service="Allocation" /> : <KpiRow items={kpis} loading={!s} />}

      <Tabs<Tab>
        label="Allocation sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'centres', label: 'Centres and seats', count: s ? s.totals.centres : undefined },
          { id: 'runs', label: 'Runs and determinism', count: runs?.length },
          { id: 'cancel', label: 'Centre cancellation', count: runs ? cancelRuns.length : undefined },
        ]}
      />

      {tab === 'centres' ? (
        <div className="stack" role="tabpanel" aria-label="Centres and seats">
          {s && s.districts.length ? (
            <Panel title="Districts at a glance" icon="grid" dense>
              <DistrictGrid districts={s.districts} centres={centres} selected={district} onPick={setDistrict} />
            </Panel>
          ) : null}
          <Panel title="Centres" icon="building" dense>
            <CentresTable
              centres={s ? filteredCentres : undefined}
              total={centres.length}
              error={summary.error}
              refreshing={summary.refreshing}
              onRetry={() => void summary.reload()}
              onCancel={toCancel}
              onOpen={setPicked}
              filters={
                <FilterBar
                  label="Centre filters"
                  active={!!district || !!status}
                  onReset={() => {
                    setDistrict('');
                    setStatus('');
                  }}
                >
                  <FilterField label="District">
                    {(id) => (
                      <select id={id} value={district} onChange={(e) => setDistrict(e.target.value)}>
                        <option value="">All 30 districts</option>
                        {DISTRICTS.map((d) => (
                          <option key={d.code} value={d.code}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </FilterField>
                  <FilterField label="Status">
                    {(id) => (
                      <select id={id} value={status} onChange={(e) => setStatus(e.target.value)}>
                        <option value="">Active and cancelled</option>
                        <option value="ACTIVE">Active</option>
                        <option value="CANCELLED">Cancelled</option>
                      </select>
                    )}
                  </FilterField>
                </FilterBar>
              }
            />
          </Panel>
        </div>
      ) : null}

      {tab === 'runs' ? (
        <RunsTab runsQ={runsQ} runs={runs} summary={s} fullDone={fullDone} onRun={() => setRunOpen(true)} onSettled={() => void summary.reload()} active={active} onDismissActive={() => setActive(null)} startRun={startRun} />
      ) : null}

      {tab === 'cancel' ? <CancelTab summary={s} centres={centres} runs={runs} cancelRuns={cancelRuns} preselect={picked} onChanged={() => void Promise.all([summary.reload(), runsQ.reload()])} /> : null}

      <RunDialog open={runOpen} onClose={() => setRunOpen(false)} summary={s} onStart={startRun} />
      <DemoDialog open={demoOpen} onClose={() => setDemoOpen(false)} onDone={() => void summary.reload()} />
      <CentreDrawer id={tab === 'centres' ? picked : null} centre={centres.find((c) => c.centreId === picked)} onClose={() => setPicked(null)} onCancel={toCancel} />
    </div>
  );
}

function fullest(centres: CentreRow[]): string {
  let best: { c: CentreRow; sh: ShiftSlice } | null = null;
  for (const c of centres) for (const sh of c.shifts) if (sh.capacity > 0 && (!best || sh.utilisation > best.sh.utilisation)) best = { c, sh };
  return best ? `fullest slot ${fmtPct(best.sh.utilisation, 1)} (${best.c.centreId}, shift ${best.sh.shift}); never above 100%` : 'no slot above 100%';
}

/* ================================================================== districts at a glance */

function DistrictGrid({ districts, centres, selected, onPick }: { districts: DistrictRow[]; centres: CentreRow[]; selected: string; onPick: (code: string) => void }) {
  const live = districts.filter((d) => d.capacity > 0);
  const lo = live.length ? Math.min(...live.map((d) => d.utilisation)) : 0;
  const hi = live.length ? Math.max(...live.map((d) => d.utilisation)) : 1;
  const step = (u: number): number => (hi === lo ? 2 : Math.min(4, Math.floor(((u - lo) / (hi - lo)) * 5)));
  const cancelled = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of centres) if (c.status === 'CANCELLED') m.set(c.district, (m.get(c.district) ?? 0) + 1);
    return m;
  }, [centres]);
  return (
    <div>
      <div className="alloc-heat" role="group" aria-label="Utilisation by district; choose one to filter the centre list">
        {districts.map((d) => {
          const x = cancelled.get(d.district) ?? 0;
          return (
            <button
              key={d.district}
              type="button"
              className={`alloc-tile s${step(d.utilisation)}`}
              aria-pressed={selected === d.district}
              onClick={() => onPick(selected === d.district ? '' : d.district)}
              title={`${d.name}: ${fmtCount(d.assigned)} of ${fmtCount(d.capacity)} seats filled in ${d.centres} centres${d.unallocated ? `; ${d.unallocated} unseated` : ''}${x ? `; ${x} centre cancelled` : ''}`}
            >
              <span className="code">{d.district}</span>
              <span className="nm">{d.name}</span>
              <span className="pc">{fmtPct(d.utilisation, 1)}</span>
              {d.unallocated > 0 || x > 0 ? (
                <span className="flag">
                  {d.unallocated > 0 ? `${d.unallocated} unseated` : ''}
                  {d.unallocated > 0 && x > 0 ? ' · ' : ''}
                  {x > 0 ? `${x} cancelled` : ''}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="alloc-scale" aria-hidden="true">
        <span className="num">{fmtPct(lo, 1)}</span>
        <span className="ramp">
          {[0, 1, 2, 3, 4].map((i) => (
            <i key={i} className={`s${i}`} />
          ))}
        </span>
        <span className="num">{fmtPct(hi, 1)}</span>
        <span className="muted small">seats filled; the scale runs from the emptiest to the fullest district. Choose a district to filter the table.</span>
      </div>
    </div>
  );
}

/* ================================================================== centres */

function Cap({ used, cap }: { used: number; cap: number }) {
  if (cap <= 0) return <span className="muted">—</span>;
  return (
    <span className="num">
      {fmtCount(used)}
      <span className="muted"> / {fmtCount(cap)}</span>
    </span>
  );
}

function CentresTable({ centres, total, error, refreshing, onRetry, onCancel, onOpen, filters }: { centres: CentreRow[] | undefined; total: number; error: unknown; refreshing: boolean; onRetry: () => void; onCancel: (id: string) => void; onOpen: (id: string) => void; filters: ReactNode }) {
  const canAct = useCan('controller');
  const shiftCol = (n: number): Col<CentreRow> => ({
    key: `s${n}`,
    header: `S${n}`,
    title: `Candidates seated in shift ${n}`,
    align: 'right',
    nowrap: true,
    sort: (c) => c.shifts.find((x) => x.shift === n)?.assigned,
    cell: (c) => <span className="num">{fmtCount(c.shifts.find((x) => x.shift === n)?.assigned)}</span>,
  });
  const columns: Array<Col<CentreRow>> = [
    { key: 'id', header: 'Centre', sort: (c) => c.centreId, csvHeader: 'Centre id', mono: true, nowrap: true, cell: (c) => c.centreId },
    { key: 'name', header: 'Name', sort: (c) => c.name, cell: (c) => <span className={c.status === 'CANCELLED' ? 'kit-strike' : undefined}>{c.name}</span> },
    { key: 'district', header: 'District', hide: 'lg', nowrap: true, sort: (c) => districtName(c.district), cell: (c) => districtName(c.district) },
    { key: 'status', header: 'Status', nowrap: true, sort: (c) => c.status, cell: (c) => <StatusTag status={c.status} /> },
    { key: 'seats', header: 'Seats', title: 'Seats per shift (every shift has the same number)', align: 'right', nowrap: true, hide: 'md', sort: (c) => (c.status === 'CANCELLED' ? 0 : (c.shifts[0]?.capacity ?? 0)), csvHeader: 'Seats per shift', cell: (c) => <span className="num">{c.status === 'CANCELLED' ? <span className="muted">0</span> : fmtCount(c.shifts[0]?.capacity)}</span> },
    shiftCol(1),
    shiftCol(2),
    shiftCol(3),
    {
      key: 'util',
      header: 'Utilisation',
      width: 124,
      nowrap: true,
      sort: (c) => (c.capacity > 0 ? c.utilisation : -1),
      csvHeader: 'Utilisation',
      csv: (c) => (c.capacity > 0 ? c.utilisation : ''),
      cell: (c) =>
        c.capacity > 0 ? (
          <span className="alloc-util">
            <Meter value={c.utilisation} tone={c.utilisation >= 0.99 ? 'sun' : undefined} label={`${c.name} utilisation`} />
            <span className="num">{fmtPct(c.utilisation, 1)}</span>
          </span>
        ) : (
          <span className="muted">no capacity</span>
        ),
    },
    {
      key: 'acc',
      header: 'Ground · scribe',
      title: 'Places used / available over all shifts: ground-floor seats on the first line, scribe places on the second',
      align: 'right',
      wrapHead: true,
      sort: (c) => c.ground.assigned,
      csv: (c) => c.ground.assigned,
      csvHeader: 'Ground-floor seats used',
      cell: (c) => (
        <span className="alloc-acc num">
          <Cap used={c.ground.assigned} cap={c.ground.capacity} />
          <Cap used={c.scribe.assigned} cap={c.scribe.capacity} />
        </span>
      ),
    },
    { key: 'gcap', header: 'Ground-floor seats', csvOnly: true, csv: (c) => c.ground.capacity },
    { key: 'sused', header: 'Scribe places used', csvOnly: true, csv: (c) => c.scribe.assigned },
    { key: 'scap', header: 'Scribe places', csvOnly: true, csv: (c) => c.scribe.capacity },
    { key: 'dist', header: 'District', csvOnly: true, csv: (c) => districtName(c.district) },
  ];
  return (
    <>
      <DataTable<CentreRow>
        label="Centres with seats filled per shift"
        rows={centres}
        columns={columns}
        rowKey={(c) => c.centreId}
        error={error}
        onRetry={onRetry}
        service="Allocation"
        refreshing={refreshing}
        totalCount={total}
        search={(c) => `${c.centreId} ${c.name} ${districtName(c.district)} ${c.status}`}
        searchPlaceholder="Find a centre by id, name or district…"
        filters={filters}
        pageSize={25}
        pageSizes={[25, 50, 100]}
        csv="centres-seats"
        onRowClick={(c) => onOpen(c.centreId)}
        rowClass={(c) => (c.status === 'CANCELLED' ? 'kit-dim' : undefined)}
        rowActions={
          canAct
            ? (c) =>
                c.status === 'ACTIVE' ? (
                  <Btn size="sm" variant="ghost" onClick={() => onCancel(c.centreId)} title={`Cancel ${c.name} and move its candidates`}>
                    Cancel…
                  </Btn>
                ) : null
            : undefined
        }
        emptyTitle="No centres yet"
        empty={<Empty icon="building" title="No centres yet">Upload centres with the allocation API (PUT …/allocation/centres). Seats are per shift: every centre has three slots, one per shift.</Empty>}
      />
      <TableLegend
        items={[
          { term: 'S1 S2 S3', means: 'candidates seated in each shift; every shift has the same number of seats' },
          { term: 'Utilisation', means: 'seats filled over all three shifts; the bar turns saffron from 99%' },
          { term: 'Ground · scribe', means: 'places used / available for candidates with that need (ground-floor seats first, scribe places second)' },
          { term: 'Cancelled', means: 'capacity is zero for good; its candidates were moved and nobody else' },
        ]}
      />
    </>
  );
}

function CentreDrawer({ id, centre, onClose, onCancel }: { id: string | null; centre?: CentreRow; onClose: () => void; onCancel: (id: string) => void }) {
  const ex = useExamPath();
  const canAct = useCan('controller');
  const list = useApi<{ items: Array<Record<string, any>> }>(id && centre ? ex(`/allocation/centres?district=${encodeURIComponent(centre.district)}`) : null);
  const detail = asArray<Record<string, any>>(list.data, 'items').find((x) => x.centreId === id);
  return (
    <AuditDrawer
      open={!!id && !!centre}
      onClose={onClose}
      title={centre ? `${centre.centreId} · ${centre.name}` : 'Centre'}
      lede={centre ? `${districtName(centre.district)} district` : undefined}
      facts={
        centre
          ? [
              ['Status', <StatusTag key="s" status={centre.status} />],
              ['Address', detail?.address ?? (list.error ? 'not available' : '…')],
              ['Seats per shift', fmtCount(detail?.seatsPerShift ?? centre.shifts[0]?.capacity)],
              ['Ground-floor seats / scribe places', detail ? `${fmtCount(detail.groundSeats)} / ${fmtCount(detail.scribeSlots)} per shift` : '…'],
              ...(centre.status === 'CANCELLED' ? ([['Cancelled', detail?.cancelledAt ? fmtLong(detail.cancelledAt) : '—'], ['Reason', detail?.cancelReason ?? '—']] as Array<[ReactNode, ReactNode]>) : []),
            ]
          : undefined
      }
      data={detail}
      dataLabel="Centre record from the allocation service"
    >
      {centre ? (
        <>
          <div className="table-wrap">
            <table className="dt dense">
              <thead>
                <tr>
                  <th>Shift</th>
                  <th className="r">Seats</th>
                  <th className="r">Seated</th>
                  <th className="r">Free</th>
                  <th className="r">Ground floor</th>
                  <th className="r">Scribe</th>
                </tr>
              </thead>
              <tbody>
                {centre.shifts.map((x) => (
                  <tr key={x.shift}>
                    <th scope="row">Shift {x.shift}</th>
                    <td className="r">{fmtCount(x.capacity)}</td>
                    <td className="r">{fmtCount(x.assigned)}</td>
                    <td className="r">{fmtCount(x.free)}</td>
                    <td className="r">
                      {fmtCount(x.ground.assigned)} / {fmtCount(x.ground.capacity)}
                    </td>
                    <td className="r">
                      {fmtCount(x.scribe.assigned)} / {fmtCount(x.scribe.capacity)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {canAct && centre.status === 'ACTIVE' ? (
            <div>
              <Btn variant="outline" icon="x-circle" onClick={() => onCancel(centre.centreId)}>
                Cancel this centre…
              </Btn>
            </div>
          ) : null}
        </>
      ) : null}
    </AuditDrawer>
  );
}

/* ================================================================== runs and determinism */

function RunsTab({ runsQ, runs, summary, fullDone, onRun, onSettled, active, onDismissActive, startRun }: { runsQ: ReturnType<typeof useApi<{ items: Run[] }>>; runs: Run[] | undefined; summary?: Summary; fullDone: Run[]; onRun: () => void; onSettled: () => void; active: StartedRun | null; onDismissActive: () => void; startRun: StartRun }) {
  const ex = useExamPath();
  const canAct = useCan('controller');
  const [detail, setDetail] = useState<Run | null>(null);
  const [verifyId, setVerifyId] = useState<string>('');
  const latest = fullDone[0];
  useEffect(() => {
    if (!verifyId && latest) setVerifyId(latest.runId);
  }, [latest, verifyId]);
  const live = detail ? (runs?.find((r) => r.runId === detail.runId) ?? detail) : null;

  const columns: Array<Col<Run>> = [
    { key: 'created', header: 'Started', width: 150, nowrap: true, sort: (r) => r.createdAt, csv: (r) => r.createdAt, cell: (r) => <When at={r.createdAt} /> },
    { key: 'kind', header: 'Run', sort: (r) => r.kind, csv: (r) => r.kind, cell: (r) => (<span><b>{KIND_LABEL[r.kind]}</b>{r.kind === 'CANCEL_MOVE' ? <span className="muted"> · {r.centreId}</span> : null}</span>) },
    {
      key: 'state',
      header: 'Result',
      nowrap: true,
      sort: (r) => stateWord(r),
      csv: (r) => `${r.state}${r.outcome ? ` / ${r.outcome}` : ''}`,
      cell: (r) => <StatusTag status={stateWord(r)} tone={r.state === 'RUNNING' ? 'warn' : r.outcome === 'REJECTED' ? 'bad' : undefined} />,
    },
    { key: 'in', header: 'Input digest', hide: 'lg', csv: (r) => r.inputDigest ?? '', cell: (r) => <Digest value={r.inputDigest} head={8} tail={4} /> },
    { key: 'out', header: 'Output digest', hide: 'md', csv: (r) => r.outputDigest ?? '', cell: (r) => <Digest value={r.outputDigest} head={8} tail={4} /> },
    { key: 'counts', header: 'Seats', align: 'right', nowrap: true, csv: (r) => countsOf(r).text, sort: (r) => countsOf(r).n, cell: (r) => <span className="num">{countsOf(r).text}</span> },
    { key: 'dur', header: 'Took', align: 'right', nowrap: true, hide: 'md', sort: (r) => r.durationMs, csv: (r) => r.durationMs, cell: (r) => <span className="num">{r.durationMs !== null ? fmtDur(r.durationMs / 1000) : '—'}</span> },
  ];

  return (
    <div className="stack" role="tabpanel" aria-label="Runs and determinism">
      {active ? (
        <OpState<Run>
          title={`${KIND_LABEL[active.kind]}${active.replace ? ' (replacing seats)' : ''}`}
          id={active.id}
          startedAt={active.startedAt}
          traceId={active.traceId}
          fetcher={(signal) => api<Run>(ex(`/allocation/runs/${encodeURIComponent(active.id)}`) ?? '', { signal })}
          phase={phaseOf}
          durationMs={(r) => r.durationMs}
          pollMs={1200}
          onSettled={() => {
            void runsQ.reload();
            onSettled();
          }}
          onDismiss={onDismissActive}
          tag={(r) => (r?.outcome === 'REJECTED' ? { label: 'Refused', tone: 'warn' } : undefined)}
          body={(r, ph) =>
            !r || ph === 'queued' || ph === 'running' ? (
              <RunOutcome run={r ?? ({ state: 'QUEUED' } as Run)} />
            ) : (
              <div className="stack-sm">
                <RunOutcome run={r} previous={previousFull(runs ?? [], r)} />
                <RunActions run={r} startRun={startRun} />
              </div>
            )
          }
        />
      ) : null}
      <DeterminismPanel runs={fullDone} value={verifyId} onChange={setVerifyId} startRun={startRun} canAct={canAct} />
      <Panel
        title="Allocation runs"
        icon="activity"
        dense
        actions={
          canAct ? (
            <Btn size="sm" icon="play" onClick={onRun}>
              Run allocation
            </Btn>
          ) : null
        }
      >
        <DataTable<Run>
          label="Allocation runs, newest first"
          rows={runs}
          columns={columns}
          rowKey={(r) => r.runId}
          error={runsQ.error}
          onRetry={() => void runsQ.reload()}
          service="Allocation"
          refreshing={runsQ.refreshing}
          search={(r) => `${r.runId} ${KIND_LABEL[r.kind]} ${r.kind} ${r.state} ${r.outcome ?? ''} ${r.centreId ?? ''} ${r.inputDigest ?? ''} ${r.outputDigest ?? ''}`}
          searchPlaceholder="Find a run by kind, result, centre or digest…"
          pageSize={10}
          pageSizes={[10, 25, 50]}
          csv="allocation-runs"
          onRowClick={setDetail}
          rowActions={(r) => (
            <>
              {r.kind === 'FULL' && r.state === 'COMPLETED' ? (
                <Btn size="sm" variant="ghost" onClick={() => setVerifyId(r.runId)} title="Choose this run in the determinism check above">
                  Verify
                </Btn>
              ) : null}
              <Btn size="sm" variant="ghost" onClick={() => setDetail(r)}>
                Details
              </Btn>
            </>
          )}
          emptyTitle="No allocation has been run yet"
          empty={
            <Empty icon="activity" title="No allocation has been run yet">
              Run a FULL allocation once centres and applicants are in; later runs on the same data will report UNCHANGED.
            </Empty>
          }
        />
        <TableLegend
          items={[
            { term: 'Unchanged', means: 'the recomputed result equals the stored seats; nothing was written and no event was sent' },
            { term: 'Rejected', means: 'a fresh FULL run would change seats; nothing was written (open the run to see by how much)' },
            { term: 'Top-up', means: 'seats only applicants without a seat; nobody who has a seat is moved' },
            { term: 'Digests', means: 'the same input digest must always give the same output digest' },
          ]}
        />
      </Panel>
      {summary && summary.applicants.unallocated > 0 ? <UnseatedPanel count={summary.applicants.unallocated} /> : null}
      <RunDrawer run={live} runs={runs ?? []} onClose={() => setDetail(null)} startRun={async (k, seed, replace) => { await startRun(k, seed, replace); setDetail(null); }} />
    </div>
  );
}

const previousFull = (runs: Run[], r: Run): Run | undefined => runs.filter((x) => x.kind === 'FULL' && x.state === 'COMPLETED' && x.createdAt < r.createdAt)[0];

/** one word for where a run is: queued, in progress, its outcome, or why it failed */
function stateWord(r: Run): string {
  if (r.state === 'RUNNING') return 'In progress';
  if (r.state === 'COMPLETED') return r.outcome ?? 'Completed';
  if (r.state === 'FAILED') return r.outcome === 'REJECTED' ? 'Rejected' : 'Failed';
  return 'Queued';
}

function countsOf(r: Run): { text: string; n: number } {
  const s = r.stats ?? {};
  if (r.kind === 'CANCEL_MOVE') {
    const moved = num(s.moved) ?? num(r.moved);
    return { text: moved !== undefined ? `${fmtCount(moved)} moved` : '—', n: moved ?? -1 };
  }
  if (r.state === 'FAILED') {
    const d = r.error?.details;
    return { text: d ? `would change ${fmtCount((num(d.wouldMove) ?? 0) + (num(d.wouldRelease) ?? 0) + (num(d.wouldInsert) ?? 0))}` : '—', n: -1 };
  }
  const assigned = num(s.assigned);
  if (r.outcome === 'UNCHANGED') return { text: assigned !== undefined ? `${fmtCount(assigned)} same` : 'same', n: assigned ?? -1 };
  return { text: assigned !== undefined ? `${fmtCount(assigned)} seated` : '—', n: assigned ?? -1 };
}

/** Same input must give the same output: recompute a stored run, or compare the digests of two FULL runs. */
function DeterminismPanel({ runs, value, onChange, startRun, canAct }: { runs: Run[]; value: string; onChange: (id: string) => void; startRun: StartRun; canAct: boolean }) {
  const ex = useExamPath();
  const toast = useToast();
  const { run: confirm, busy: confirming } = useConfirmed();
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ v: VerifyResult; traceId?: string; at: number } | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const run = runs.find((r) => r.runId === value);
  const verify = async () => {
    const p = ex(`/allocation/runs/${encodeURIComponent(value)}/verify`);
    if (!p) return;
    setBusy(true);
    setErr(null);
    setRes(null);
    try {
      const r = await apiFull<VerifyResult>(p, { method: 'POST', body: {} });
      setRes({ v: r.data, traceId: r.traceId, at: Date.now() });
    } catch (e) {
      setErr(e);
      toast.error(e, 'Verification failed');
    } finally {
      setBusy(false);
    }
  };
  const again = () =>
    confirm(
      {
        title: 'Run FULL again on today’s data?',
        confirmLabel: 'Run FULL again',
        body: (
          <Consequences
            lead="This repeats the full allocation to prove it is reproducible."
            items={[
              'If nothing changed since the last FULL run, the result is identical: the run reports UNCHANGED, writes nothing, sends no events and shows the same digests.',
              'If applicants or centres changed, the run is refused and shows how many seats would change. Nothing is applied either way.',
            ]}
          />
        ),
      },
      () => startRun('FULL', run?.seed ?? 'ssrb', false),
      { errorPrefix: 'Could not start the run' },
    );
  const [a, b] = [runs[0], runs[1]];
  return (
    <Panel title="Verify determinism" icon="shield-check" dense>
      <div className="alloc-det">
        <div className="stack-sm">
          <p style={{ margin: 0 }}>
            The same applicants, centres and seed must always produce the same seats. Recompute a finished FULL run from the input stored with it and compare the digests; nothing is written.
          </p>
          <div className="stack-sm">
            <Field label="FULL run to recompute">
              {(id) => (
                <select id={id} value={value} onChange={(e) => { onChange(e.target.value); setRes(null); setErr(null); }} disabled={!runs.length}>
                  {runs.length === 0 ? <option value="">No finished FULL run yet</option> : null}
                  {runs.map((r) => (
                    <option key={r.runId} value={r.runId}>
                      {fmtLong(r.createdAt)} · {r.outcome}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <div className="row">
              <Btn icon="check-circle" busy={busy} disabled={!value || !canAct} onClick={() => void verify()}>
                Recompute and compare
              </Btn>
              <Btn variant="outline" icon="refresh" busy={confirming} disabled={!canAct} onClick={() => void again()} title="Run FULL again on today's data; an identical result writes nothing">
                Run FULL again…
              </Btn>
            </div>
          </div>
          {run ? (
            <p className="muted small" style={{ margin: 0 }}>
              Run <code>{run.runId.slice(0, 8)}</code> finished {fmtLong(run.finishedAt)}; seed <code>{run.seed}</code>.
            </p>
          ) : null}
        </div>
        <div className="alloc-det-out" aria-live="polite">
          {err ? <PanelError error={err} service="Allocation" title="The check could not be run" /> : null}
          {res ? <VerifyView res={res.v} traceId={res.traceId} /> : null}
          {!res && !err && a && b && a.inputDigest ? <LastTwo a={a} b={b} /> : null}
          {!res && !err && !(a && b) ? <p className="muted" style={{ margin: 0 }}>The result of the check appears here: the stored digests next to the recomputed ones, and a plain verdict.</p> : null}
        </div>
      </div>
    </Panel>
  );
}

function DigestPair({ title, input, output, tone }: { title: string; input: string | null; output: string | null; tone?: 'ok' | 'bad' }) {
  return (
    <div className={`alloc-dig ${tone ?? ''}`}>
      <h5>{title}</h5>
      <dl>
        <dt>Input digest</dt>
        <dd className="kit-digest">{input ?? '—'}</dd>
        <dt>Output digest</dt>
        <dd className="kit-digest">{output ?? '—'}</dd>
      </dl>
    </div>
  );
}

function VerifyView({ res, traceId }: { res: VerifyResult; traceId?: string }) {
  const same = res.identical;
  return (
    <div className="stack-sm">
      <div className="alloc-compare">
        <DigestPair title="Stored with the run" input={res.inputDigest} output={res.outputDigest} tone={same ? 'ok' : 'bad'} />
        <div className={`alloc-eq ${same ? 'ok' : 'bad'}`} aria-hidden="true">
          {same ? '=' : '≠'}
        </div>
        <DigestPair title="Recomputed now" input={res.recomputedInputDigest} output={res.recomputedDigest} tone={same ? 'ok' : 'bad'} />
      </div>
      {same ? (
        <ResultNote tone="ok" title="IDENTICAL: the same input gave the same output" traceId={traceId}>
          Recomputed from {res.source === 'snapshot' ? 'the input snapshot stored with the run' : 'today’s data'} for {fmtCount(res.applicants)} applicants. The allocation is reproducible.
        </ResultNote>
      ) : (
        <ResultNote tone="bad" title="MISMATCH: the recomputation differs from the stored result" traceId={traceId}>
          {res.inputChanged ? 'Today’s applicants or centres are not the input this run used, so no conclusion can be drawn from this replay; verify against the run’s own stored input.' : 'The same input should never give a different output. Do not run further allocations; report this with the trace id to the platform team.'}
        </ResultNote>
      )}
    </div>
  );
}

function LastTwo({ a, b }: { a: Run; b: Run }) {
  const sameIn = a.inputDigest === b.inputDigest;
  const sameOut = a.outputDigest === b.outputDigest;
  return (
    <div className="stack-sm">
      <p className="small muted" style={{ margin: 0 }}>
        The two latest FULL runs, side by side ({fmtLong(a.createdAt)} and {fmtLong(b.createdAt)}):
      </p>
      <div className="alloc-compare">
        <DigestPair title="Latest FULL run" input={a.inputDigest} output={a.outputDigest} tone={sameIn && sameOut ? 'ok' : undefined} />
        <div className={`alloc-eq ${sameIn && sameOut ? 'ok' : ''}`} aria-hidden="true">
          {sameIn && sameOut ? '=' : '·'}
        </div>
        <DigestPair title="The one before" input={b.inputDigest} output={b.outputDigest} tone={sameIn && sameOut ? 'ok' : undefined} />
      </div>
      <p style={{ margin: 0 }}>
        {sameIn && sameOut ? (
          <>
            <StatusTag status="Identical" tone="ok" /> Same input digest, same output digest: running the allocation again on unchanged data reproduced the seats exactly.
          </>
        ) : sameIn ? (
          <>
            <StatusTag status="Mismatch" tone="bad" /> The input is identical but the outputs differ. This must not happen; report it.
          </>
        ) : (
          <>
            <StatusTag status="Input changed" tone="info" /> The applicants or centres changed between these runs, so a different output is expected.
          </>
        )}
      </p>
    </div>
  );
}

function UnseatedPanel({ count }: { count: number }) {
  const ex = useExamPath();
  const [shown, setShown] = useState(false);
  const q = useApi<{ items: Array<{ candidateId: string; rollNo: string; reason: string; needsGroundFloor: boolean; needsScribe: boolean }> }>(shown ? ex('/allocation/unallocated?limit=200') : null);
  return (
    <Panel title={`Reported with no seat (${fmtCount(count)})`} icon="alert" dense actions={<Btn size="sm" variant="ghost" onClick={() => setShown((v) => !v)}>{shown ? 'Hide list' : 'Show list'}</Btn>}>
      <p style={{ margin: 0 }}>
        A run never drops an applicant silently: those it could not seat are reported with the reason. A later top-up seats them if capacity appears.
      </p>
      {shown ? (
        <div style={{ marginTop: 10 }}>
          <DataTable
            label="Applicants with no seat"
            rows={q.data ? asArray<{ candidateId: string; rollNo: string; reason: string; needsGroundFloor: boolean; needsScribe: boolean }>(q.data, 'items') : undefined}
            error={q.error}
            onRetry={() => void q.reload()}
            service="Allocation"
            rowKey={(r) => r.candidateId}
            pageSize={10}
            csv="unseated-applicants"
            columns={[
              { key: 'roll', header: 'Roll number', mono: true, sort: (r) => r.rollNo, cell: (r) => r.rollNo },
              { key: 'reason', header: 'Why', sort: (r) => r.reason, cell: (r) => (r.reason === 'NO_ACCESSIBLE_SEAT' ? 'No accessible seat is free' : r.reason === 'CAPACITY' ? 'No seat is free anywhere' : r.reason) },
              { key: 'g', header: 'Ground floor', sort: (r) => r.needsGroundFloor, cell: (r) => (r.needsGroundFloor ? 'needed' : '—') },
              { key: 's', header: 'Scribe', sort: (r) => r.needsScribe, cell: (r) => (r.needsScribe ? 'needed' : '—') },
            ]}
          />
        </div>
      ) : null}
    </Panel>
  );
}

/* ---------------------------------------------------------------- one run, in detail (also the diff preview of a rejected FULL run) */

function RunDrawer({ run, runs, onClose, startRun }: { run: Run | null; runs: Run[]; onClose: () => void; startRun: StartRun }) {
  if (!run) return <AuditDrawer open={false} onClose={onClose} title="" />;
  return (
    <AuditDrawer
      open
      onClose={onClose}
      title={`${KIND_LABEL[run.kind]}${run.kind === 'CANCEL_MOVE' ? ` · ${run.centreId}` : ''}`}
      lede={<>Run <code>{run.runId}</code></>}
      facts={[
        ['Result', <StatusTag key="s" status={stateWord(run)} tone={run.state === 'RUNNING' ? 'warn' : run.outcome === 'REJECTED' ? 'bad' : undefined} />],
        ['Started', <When key="c" at={run.createdAt} long inline />],
        ['Finished', run.finishedAt ? <When key="f" at={run.finishedAt} long inline /> : 'not yet'],
        ['Took', run.durationMs !== null ? fmtDur(run.durationMs / 1000) : '—'],
        ['Asked by', <ShortId key="r" id={run.requestedBy} n={8} label="user id" />],
        ['Seed', <code key="sd">{run.seed}</code>],
        ...(run.kind === 'CANCEL_MOVE' ? ([['Reason', run.reason ?? '—']] as Array<[ReactNode, ReactNode]>) : []),
        ['Attempts', run.attempts],
      ]}
      data={run}
      dataLabel="The run as the allocation service stored it"
    >
      <RunOutcome run={run} previous={previousFull(runs, run)} />
      <RunActions run={run} startRun={startRun} />
    </AuditDrawer>
  );
}

/** For a FULL run that was refused: the two ways forward, each behind its own confirmation. */
function RunActions({ run, startRun }: { run: Run; startRun: StartRun }) {
  const canAct = useCan('controller');
  const { run: confirm, busy } = useConfirmed();
  const d = run.error?.details;
  if (run.state !== 'FAILED' || run.error?.code !== 'ALLOCATION_WOULD_CHANGE' || !canAct) return null;
  const move = num(d?.wouldMove) ?? 0;
  const add = num(d?.wouldInsert) ?? 0;
  const topup = () =>
    confirm(
      {
        title: 'Run a top-up instead?',
        confirmLabel: 'Run top-up',
        body: <Consequences items={[`Seats the applicants who have no seat (about ${fmtCount(add)}) into free seats.`, 'Nobody who already has a seat is moved, so no existing admit card is re-issued.']} />,
      },
      () => startRun('TOPUP', run.seed, false),
      { errorPrefix: 'Could not start the top-up' },
    );
  const apply = () =>
    confirm(
      {
        title: 'Apply this change to the seats?',
        tone: 'danger',
        confirmLabel: `Move ${fmtCount(move)} candidates`,
        body: (
          <Consequences
            lead="A fresh FULL allocation will overwrite the stored seats where they differ:"
            items={[
              <>
                <b>{fmtCount(move)}</b> candidates get a different seat and <b>{fmtCount(add)}</b> are newly seated; <b>{fmtCount(num(d?.unchanged) ?? 0)}</b> keep theirs.
              </>,
              'Each moved candidate’s admit card is re-issued, the old card stops verifying at once, and each is notified once.',
              'The allocation is recomputed when the run starts, so these numbers can differ slightly if applicants changed in the meantime.',
              'If you only need to seat the new applicants, run a top-up instead: it moves nobody.',
            ]}
          />
        ),
      },
      () => startRun('FULL', run.seed, true),
      { errorPrefix: 'Could not start the run' },
    );
  return (
    <div className="row">
      <Btn variant="outline" icon="plus" busy={busy} onClick={() => void topup()}>
        Run top-up instead
      </Btn>
      <Btn variant="danger" icon="swap" busy={busy} onClick={() => void apply()}>
        Apply this change…
      </Btn>
    </div>
  );
}

/** What a run did, in plain words; for a refused FULL run, exactly what it would have changed. */
function RunOutcome({ run, previous }: { run: Run; previous?: Run }) {
  const s = run.stats ?? {};
  if (run.state === 'QUEUED' || run.state === 'RUNNING') {
    return <Alert tone="info" title={run.state === 'QUEUED' ? 'Waiting for a worker' : 'In progress'}>{run.state === 'QUEUED' ? 'Nothing has changed yet.' : 'The run works inside one transaction: if the worker stops halfway, nothing is applied and the run starts again with the same result.'}</Alert>;
  }
  if (run.state === 'FAILED') {
    const d = run.error?.details;
    if (run.error?.code === 'ALLOCATION_WOULD_CHANGE' && d) {
      const rows: Array<[ReactNode, ReactNode]> = [
        ['Newly seated', fmtCount(num(d.wouldInsert) ?? 0)],
        ['Would move to another seat', fmtCount(num(d.wouldMove) ?? 0)],
        ['Would be released', fmtCount(num(d.wouldRelease) ?? 0)],
        ['Keep the identical seat', fmtCount(num(d.unchanged) ?? 0)],
      ];
      return (
        <div className="stack-sm">
          <Alert tone="warn" title="Nothing was written: a fresh allocation would change seats that exist">
            FULL never overwrites seats on its own. This is the preview of what it would do; decide whether you want that, or seat only the new applicants with a top-up.
          </Alert>
          <KV items={rows} table />
          <div className="muted small">
            Would-be output digest: <Digest value={typeof d.outputDigest === 'string' ? d.outputDigest : null} />
          </div>
        </div>
      );
    }
    return (
      <Alert tone="bad" title="The run failed">
        {run.error?.message ?? 'No reason was recorded.'} {run.error?.code ? <code>{run.error.code}</code> : null}
      </Alert>
    );
  }
  if (run.kind === 'CANCEL_MOVE') return <CancelFacts run={run} />;
  const rounds = Array.isArray(s.rounds) ? (s.rounds as number[]) : null;
  const written = isObj(s.written) ? s.written : null;
  const same = previous && previous.inputDigest === run.inputDigest;
  return (
    <div className="stack-sm">
      {run.outcome === 'UNCHANGED' ? (
        <Alert tone="ok" title="Unchanged: the result equals the stored seats">
          Nothing was written and no event was sent.
        </Alert>
      ) : (
        <Alert tone="ok" title="Applied">
          {run.kind === 'TOPUP' ? `${fmtCount(num(s.assigned) ?? 0)} applicants were seated; nobody else was touched.` : `Seats written: ${written ? `${fmtCount(num(written.inserted) ?? 0)} new, ${fmtCount(num(written.moved) ?? 0)} moved, ${fmtCount(num(written.released) ?? 0)} released` : 'see the raw record'}.`}
        </Alert>
      )}
      {previous && run.kind === 'FULL' ? (
        <p style={{ margin: 0 }}>
          {same ? (
            run.outputDigest === previous.outputDigest ? (
              <>
                <StatusTag status="Identical" tone="ok" /> Same input and same output digest as the FULL run before it: the allocation is reproducible.
              </>
            ) : (
              <>
                <StatusTag status="Mismatch" tone="bad" /> Same input as the FULL run before it but a different output. Report this.
              </>
            )
          ) : (
            <>
              <StatusTag status="Input changed" tone="info" /> The input differs from the FULL run before it, so a different output is expected.
            </>
          )}
        </p>
      ) : null}
      <KV
        table
        items={[
          ['Applicants', fmtCount(num(s.applicants))],
          ['Seated', fmtCount(num(s.assigned))],
          ['Reported with no seat', fmtCount(num(s.unallocated))],
          ['Placed by the fallback round', fmtCount(num(s.fallback))],
          ['Accessibility lane', isObj(s.lane) ? `${fmtCount(num(s.lane.assigned))} of ${fmtCount(num(s.lane.applicants))} seated first${num(s.lane.unmet) ? `, ${fmtCount(num(s.lane.unmet))} unmet` : ''}` : '—'],
          ['Input digest', <Digest key="i" value={run.inputDigest} head={16} tail={8} />],
          ['Output digest', <Digest key="o" value={run.outputDigest} head={16} tail={8} />],
        ]}
      />
      {rounds ? (
        <div className="table-wrap">
          <table className="dt dense">
            <thead>
              <tr>
                <th>Placed in round</th>
                <th className="r">Candidates</th>
              </tr>
            </thead>
            <tbody>
              {['1st preference district', '2nd preference district', '3rd preference district', 'Fallback: the district with most free seats'].map((l, i) => (
                <tr key={l}>
                  <td>{l}</td>
                  <td className="r">{fmtCount(rounds[i])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

function CancelFacts({ run }: { run: Run }) {
  const s = run.stats ?? {};
  const rows: Array<[ReactNode, ReactNode]> = [
    ['Candidates at the centre', fmtCount(num(s.affected))],
    ['Moved', fmtCount(num(s.moved))],
    ['Same shift, another centre of the district', fmtCount(num(s.sameShift))],
    ['Same district, another shift', fmtCount(num(s.sameDistrict))],
    ['Another preferred district', fmtCount(num(s.otherPreference))],
    ['Fallback district', fmtCount(num(s.fallback))],
    ['Could not be placed', fmtCount(num(s.unplaced))],
  ];
  return <KV items={rows} table />;
}

/* ---------------------------------------------------------------- start a run */

function RunDialog({ open, onClose, summary, onStart }: { open: boolean; onClose: () => void; summary?: Summary; onStart: StartRun }) {
  const toast = useToast();
  const [kind, setKind] = useState<'FULL' | 'TOPUP'>('FULL');
  const [seed, setSeed] = useState('ssrb');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setKind(summary && summary.applicants.pendingNextRun > 0 ? 'TOPUP' : 'FULL');
  }, [open, summary]);
  const a = summary?.applicants;
  const submit = async () => {
    setBusy(true);
    try {
      await onStart(kind, seed, false);
      onClose();
    } catch (e) {
      toast.error(e, 'Could not start the run');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Run allocation"
      actions={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Cancel
          </Btn>
          <Btn icon="play" busy={busy} onClick={() => void submit()}>
            {kind === 'FULL' ? 'Run FULL allocation' : 'Run top-up'}
          </Btn>
        </>
      }
    >
      <div className="stack">
        <fieldset className="alloc-kinds">
          <legend>What to run</legend>
          <label className="radio">
            <input type="radio" name="kind" checked={kind === 'TOPUP'} onChange={() => setKind('TOPUP')} />
            <span>
              <b>Top-up</b>: seat only the applicants who have no seat
              <span className="muted block">
                {a ? `${fmtCount(a.unseated)} ${a.unseated === 1 ? 'applicant has' : 'applicants have'} no seat; ${fmtCount(summary!.totals.free)} seats are free. ` : ''}Nobody who has a seat is moved and no admit card is re-issued.
              </span>
            </span>
          </label>
          <label className="radio">
            <input type="radio" name="kind" checked={kind === 'FULL'} onChange={() => setKind('FULL')} />
            <span>
              <b>Full allocation</b>: recompute everyone’s seat from scratch
              <span className="muted block">If the result equals the stored seats, nothing is written (unchanged). If it would change any seat, the run is refused and nothing is written; the refusal shows how many seats would change, and you decide what to do next.</span>
            </span>
          </label>
        </fieldset>
        <Field label="Tie-break seed" hint="Part of the input. The same data and seed always give the same seats; leave it as it is unless the Board has set a different seed.">
          <input value={seed} onChange={(e) => setSeed(e.target.value)} maxLength={64} className="mono" />
        </Field>
        <Alert tone="info">A worker carries the run out in one transaction. Follow it on the next screen: if the worker stops halfway, nothing is applied and the run restarts with the same result.</Alert>
      </div>
    </Dialog>
  );
}

/* ---------------------------------------------------------------- demo helper (admin) */

function DemoDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const ex = useExamPath();
  const toast = useToast();
  const [f, setF] = useState({ seed: 'ssrb', centres: '450', districts: '30', minSeats: '200', maxSeats: '1200', target: '' });
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ data: unknown; traceId?: string } | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((p) => ({ ...p, [k]: e.target.value }));
  const submit = async () => {
    const p = ex('/allocation/centres/generate');
    if (!p) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = { seed: f.seed.trim() || 'ssrb', centres: Number(f.centres), districts: Number(f.districts), minSeats: Number(f.minSeats), maxSeats: Number(f.maxSeats) };
      if (f.target.trim()) body.targetCandidates = Number(f.target);
      const r = await apiFull(p, { method: 'POST', body });
      setOut({ data: r.data, traceId: r.traceId });
      onDone();
    } catch (e) {
      toast.error(e, 'Could not generate centres');
    } finally {
      setBusy(false);
    }
  };
  const d = isObj(out?.data) ? out!.data : null;
  return (
    <Dialog
      open={open}
      onClose={() => {
        setOut(null);
        onClose();
      }}
      title="Demo helper: generate centres"
      actions={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Close
          </Btn>
          <Btn icon="sliders" busy={busy} onClick={() => void submit()}>
            Generate
          </Btn>
        </>
      }
    >
      <div className="stack">
        <Alert tone="warn" title="For rehearsals only">
          Creates or updates demo centres C-001… with random seats. The same settings always give the same centres, so repeating it changes nothing. Do not use it on a live examination.
        </Alert>
        <div className="fgrid">
          <Field label="Seed">
            <input value={f.seed} onChange={set('seed')} className="mono" />
          </Field>
          <Field label="Centres">
            <input type="number" min={1} max={2000} value={f.centres} onChange={set('centres')} />
          </Field>
          <Field label="Districts">
            <input type="number" min={1} max={30} value={f.districts} onChange={set('districts')} />
          </Field>
          <Field label="Seats per shift, fewest">
            <input type="number" min={1} value={f.minSeats} onChange={set('minSeats')} />
          </Field>
          <Field label="Seats per shift, most">
            <input type="number" min={1} value={f.maxSeats} onChange={set('maxSeats')} />
          </Field>
          <Field label="Target candidates" hint="Optional: scales seats to about 1.06 × this number.">
            <input type="number" min={1} value={f.target} onChange={set('target')} />
          </Field>
        </div>
        {out ? (
          <ResultNote title="Centres generated" traceId={out.traceId}>
            {d ? `${fmtCount(num(d.total) ?? num(d.centres))} centres: ${fmtCount(num(d.created))} new, ${fmtCount(num(d.updated))} updated, ${fmtCount(num(d.unchanged))} unchanged. Total capacity ${fmtCount(num(d.totalCapacity))} seats over all shifts.` : 'Done.'}
            <JsonPeek data={out.data} />
          </ResultNote>
        ) : null}
      </div>
    </Dialog>
  );
}

/* ================================================================== centre cancellation */

interface ActiveOp {
  id: string;
  centreId: string;
  name: string;
  affected: number;
  seatedBefore: number;
  reason: string;
  startedAt: number;
  before: DigestDoc | null;
  baseline: { superseded: number } | null;
  traceId?: string;
  created: boolean;
}

function CancelTab({ summary, centres, runs, cancelRuns, preselect, onChanged }: { summary?: Summary; centres: CentreRow[]; runs?: Run[]; cancelRuns: Run[]; preselect: string | null; onChanged: () => void }) {
  const ex = useExamPath();
  const { run: confirm, busy } = useConfirmed();
  const toast = useToast();
  const canAct = useCan('controller');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string>(preselect ?? '');
  const [op, setOp] = useState<ActiveOp | null>(null);
  useEffect(() => {
    if (preselect) setSel(preselect);
  }, [preselect]);

  const activeCentres = centres.filter((c) => c.status === 'ACTIVE');
  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return activeCentres.filter((c) => !t || `${c.centreId} ${c.name} ${districtName(c.district)}`.toLowerCase().includes(t));
  }, [activeCentres, q]);
  const centre = centres.find((c) => c.centreId === sel);
  const here = centre ? seatedAt(centre) : 0;
  const elsewhere = centre
    ? [1, 2, 3].map((n) => ({
        shift: n,
        free: activeCentres.filter((c) => c.district === centre.district && c.centreId !== centre.centreId).reduce((x, c) => x + (c.shifts.find((s) => s.shift === n)?.free ?? 0), 0),
        here: centre.shifts.find((s) => s.shift === n)?.assigned ?? 0,
      }))
    : [];
  const freeInDistrict = elsewhere.reduce((a, b) => a + b.free, 0);

  const start = async () => {
    if (!centre) return;
    const base = ex('/allocation');
    if (!base) return;
    const r = await confirm(
      {
        title: `Cancel ${centre.centreId} and move ${fmtCount(here)} candidates?`,
        tone: 'danger',
        confirmLabel: `Cancel centre and move ${fmtCount(here)}`,
        input: { label: 'Reason (kept with the cancellation and shown in the history)', required: true, multiline: true, placeholder: 'For example: building declared unsafe on inspection' },
        body: (
          <Consequences
            lead={
              <>
                <b>
                  {centre.name} ({centre.centreId})
                </b>{' '}
                will be marked CANCELLED. Its capacity becomes zero for good and this cannot be undone.
              </>
            }
            items={[
              <>
                <b>{fmtCount(here)}</b> candidates are seated there. <b>Only those {fmtCount(here)} move</b>: first anyone who needs a ground-floor seat or a scribe, then by time of application. Everyone else keeps the identical seat.
              </>,
              'They go to the same shift in another centre of the district, then to another shift there, then to their other preferred districts, then to the fallback district. Anyone who cannot be placed is reported, never dropped.',
              'Each moved candidate’s admit card is re-issued, the old card stops verifying at once, and each candidate is notified once.',
            ]}
          />
        ),
      },
      async (reason) => {
        const before = await api<DigestDoc>(`${base}/assignments/digest?excludeCentreId=${encodeURIComponent(centre.centreId)}`).catch(() => null);
        const cards = await api<CardsSummaryLite>(ex('/cards/summary') ?? '').catch(() => null);
        const res = await apiFull<{ operationId: string; created: boolean }>(`${base}/centres/${encodeURIComponent(centre.centreId)}/cancel`, { method: 'POST', body: { reason } });
        return { res, before, cards, reason };
      },
      { errorPrefix: 'Could not cancel the centre' },
    );
    if (!r.ok) return;
    const { res, before, cards, reason } = r.value;
    setOp({
      id: res.data.operationId,
      centreId: centre.centreId,
      name: centre.name,
      affected: here,
      seatedBefore: summary?.applicants.seated ?? 0,
      reason,
      startedAt: Date.now(),
      before,
      baseline: cards ? { superseded: num(cards.cards?.SUPERSEDED) ?? 0 } : null,
      traceId: res.traceId,
      created: res.data.created,
    });
    if (!res.data.created) toast.info('This centre already has a cancellation operation; showing it.');
    setSel('');
    onChanged();
  };

  return (
    <div className="stack" role="tabpanel" aria-label="Centre cancellation">
      {op ? (
        <CancelTracker
          op={op}
          onSettled={onChanged}
          onDismiss={() => setOp(null)}
          ex={ex}
        />
      ) : null}
      <Panel title="Cancel a centre" icon="x-circle" dense>
        {!canAct ? (
          <Alert tone="info" icon="lock">Only the Controller of Examinations can cancel a centre.</Alert>
        ) : !summary ? (
          <p className="muted">Loading centres…</p>
        ) : (
          <div className="alloc-cancel">
            <div className="stack-sm">
              <SearchBox block value={q} onChange={setQ} placeholder="Search active centres by id, name or district…" label="Search centres to cancel" />
              <label className="sr-only" htmlFor="alloc-centre-list">
                Centre to cancel
              </label>
              <select id="alloc-centre-list" className="alloc-list" size={7} value={sel} onChange={(e) => setSel(e.target.value)}>
                {matches.slice(0, 80).map((c) => (
                  <option key={c.centreId} value={c.centreId}>
                    {c.centreId} · {c.name} · {fmtCount(seatedAt(c))} seated
                  </option>
                ))}
              </select>
              <span className="muted small">{matches.length > 80 ? `Showing 80 of ${fmtCount(matches.length)} matches; type to narrow them.` : `${fmtCount(matches.length)} active ${matches.length === 1 ? 'centre' : 'centres'}.`}</span>
            </div>
            <div className="stack-sm">
              {centre ? (
                <>
                  <h4 style={{ margin: 0 }}>
                    {centre.centreId} · {centre.name}
                  </h4>
                  <KV
                    table
                    items={[
                      ['District', districtName(centre.district)],
                      ['Candidates seated here', <b key="n">{fmtCount(here)}</b>],
                      ['Per shift', centre.shifts.map((s) => `S${s.shift} ${fmtCount(s.assigned)}`).join(' · ')],
                      ['Accessibility', `${fmtCount(centre.ground.assigned)} ground-floor · ${fmtCount(centre.scribe.assigned)} scribe (moved first)`],
                      ['Free seats elsewhere in the district', `${fmtCount(freeInDistrict)} (${elsewhere.map((e) => `S${e.shift} ${fmtCount(e.free)}`).join(' · ')})`],
                    ]}
                  />
                  {freeInDistrict < here ? (
                    <Alert tone="warn" title="The district cannot take everyone">
                      About {fmtCount(here - freeInDistrict)} candidates will go to their other preferred districts, then to the fallback district, and any who cannot be placed will be reported.
                    </Alert>
                  ) : (
                    <Alert tone="info">The district has enough free seats; most candidates stay in the same shift.</Alert>
                  )}
                  <div>
                    <Btn variant="danger" icon="x-circle" busy={busy} onClick={() => void start()}>
                      Cancel this centre…
                    </Btn>
                  </div>
                </>
              ) : (
                <Empty icon="map-pin" title="Choose a centre">
                  Select the centre from the list. You will see how many candidates would move before anything happens; nothing changes until you confirm.
                </Empty>
              )}
            </div>
          </div>
        )}
      </Panel>
      <Panel title="Centre cancellation history" icon="history" dense>
        <CancelHistory runs={runs} cancelRuns={cancelRuns} centres={centres} />
      </Panel>
    </div>
  );
}

function CancelHistory({ runs, cancelRuns, centres }: { runs?: Run[]; cancelRuns: Run[]; centres: CentreRow[] }) {
  const [detail, setDetail] = useState<Run | null>(null);
  const nameOf = (id: string | null) => centres.find((c) => c.centreId === id)?.name ?? '';
  const columns: Array<Col<Run>> = [
    { key: 'when', header: 'When', width: 150, sort: (r) => r.createdAt, csv: (r) => r.createdAt, cell: (r) => <When at={r.finishedAt ?? r.createdAt} /> },
    { key: 'centre', header: 'Centre', sort: (r) => r.centreId, csv: (r) => `${r.centreId} ${nameOf(r.centreId)}`, cell: (r) => (<span><code>{r.centreId}</code> {nameOf(r.centreId)}</span>) },
    { key: 'reason', header: 'Reason', hide: 'lg', csv: (r) => r.reason ?? '', cell: (r) => <span className="alloc-clip" title={r.reason ?? ''}>{r.reason ?? '—'}</span> },
    { key: 'state', header: 'State', nowrap: true, sort: (r) => r.state, csv: (r) => r.state, cell: (r) => <StatusTag status={r.state === 'RUNNING' ? 'In progress' : r.state} tone={r.state === 'RUNNING' ? 'warn' : undefined} /> },
    { key: 'aff', header: 'Candidates', align: 'right', nowrap: true, sort: (r) => num(r.stats?.affected) ?? r.affected, csv: (r) => num(r.stats?.affected) ?? r.affected, cell: (r) => <span className="num">{fmtCount(num(r.stats?.affected) ?? r.affected)}</span> },
    { key: 'moved', header: 'Moved', align: 'right', nowrap: true, sort: (r) => num(r.stats?.moved) ?? r.moved, csv: (r) => num(r.stats?.moved) ?? r.moved, cell: (r) => <span className="num">{fmtCount(num(r.stats?.moved) ?? r.moved)}</span> },
    { key: 'unp', header: 'Unplaced', align: 'right', nowrap: true, sort: (r) => num(r.stats?.unplaced) ?? r.unplaced, csv: (r) => num(r.stats?.unplaced) ?? r.unplaced, cell: (r) => <span className="num">{fmtCount(num(r.stats?.unplaced) ?? r.unplaced)}</span> },
    { key: 'where', header: 'Where they went', hide: 'md', cell: (r) => (r.stats ? `same shift ${fmtCount(num(r.stats.sameShift))} · same district ${fmtCount(num(r.stats.sameDistrict))} · other district ${fmtCount(num(r.stats.otherPreference) ?? 0)}${num(r.stats.fallback) ? ` · fallback ${fmtCount(num(r.stats.fallback))}` : ''}` : '—') },
  ];
  return (
    <>
      <DataTable<Run>
        label="Centre cancellations"
        rows={runs ? cancelRuns : undefined}
        columns={columns}
        rowKey={(r) => r.runId}
        pageSize={10}
        csv="centre-cancellations"
        onRowClick={setDetail}
        rowActions={(r) => (
          <Btn size="sm" variant="ghost" icon="eye" onClick={() => setDetail(r)}>
            Details
          </Btn>
        )}
        emptyTitle="No centre has been cancelled"
        empty={<Empty icon="history" title="No centre has been cancelled">When a centre is cancelled it appears here with how many candidates moved and where they went.</Empty>}
      />
      <TableLegend items={[{ term: 'Candidates', means: 'seated at the centre when it was cancelled; only they move' }, { term: 'Unplaced', means: 'could not be seated anywhere; reported, and a top-up seats them when seats appear' }]} />
      <AuditDrawer open={!!detail} onClose={() => setDetail(null)} title={detail ? `Cancellation of ${detail.centreId}` : ''} lede={detail ? <>Operation <code>{detail.runId}</code></> : undefined} facts={detail ? [['Reason', detail.reason ?? '—'], ['Asked by', <ShortId key="a" id={detail.requestedBy} label="user id" />], ['State', <StatusTag key="s" status={detail.state} />], ['Finished', detail.finishedAt ? fmtLong(detail.finishedAt) : '—']] : undefined} data={detail ?? undefined} dataLabel="The operation as stored">
        {detail ? <CancelFacts run={detail} /> : null}
      </AuditDrawer>
    </>
  );
}

/** The operation tracker of a cancellation: moved, untouched (with proof), unplaced, and the cards and messages that follow. */
function CancelTracker({ op, onSettled, onDismiss, ex }: { op: ActiveOp; onSettled: () => void; onDismiss: () => void; ex: (s: string) => string | null }) {
  return (
    <OpState<Run>
      title={`Cancelling ${op.centreId} · ${op.name}`}
      id={op.id}
      startedAt={op.startedAt}
      traceId={op.traceId}
      fetcher={(signal) => api<Run>(ex(`/allocation/operations/${encodeURIComponent(op.id)}`) ?? '', { signal })}
      phase={phaseOf}
      durationMs={(r) => r.durationMs}
      onSettled={onSettled}
      onDismiss={onDismiss}
      pollMs={1200}
      body={(r, ph) => {
        if (!r || ph === 'queued') return <p style={{ margin: 0 }}>Waiting for a worker. Nothing has changed: the centre is still active and nobody has moved. Reason recorded: “{op.reason}”.</p>;
        if (ph === 'running') return <p style={{ margin: 0 }}>Moving the {fmtCount(op.affected)} candidates in one transaction. If the worker stops halfway, nothing is applied and the move restarts with the same result.</p>;
        if (ph === 'failed') return <Alert tone="bad" title="The cancellation failed; nothing was changed">{r.error?.message ?? 'No reason was recorded.'}</Alert>;
        return <CancelResult op={op} run={r} ex={ex} />;
      }}
    />
  );
}

function CancelResult({ op, run, ex }: { op: ActiveOp; run: Run; ex: (s: string) => string | null }) {
  const s = run.stats ?? {};
  const moved = num(s.moved) ?? 0;
  const affected = num(s.affected) ?? op.affected;
  const unplaced = num(s.unplaced) ?? 0;
  const untouched = Math.max(0, op.seatedBefore - affected);

  // proof that nobody else was disturbed: the digest of everybody outside the centre, before, equals the digest of everybody the operation did not move, after
  const after = useApi<DigestDoc>(ex(`/allocation/assignments/digest?excludeRunId=${encodeURIComponent(run.runId)}`));
  const proven = op.before && after.data ? op.before.digest === after.data.digest && op.before.count === after.data.count : null;

  // what follows downstream: cards re-issued, messages sent
  const settled = useRef(false);
  const cards = useApi<CardsSummaryLite>(ex('/cards/summary'), {
    pollMs: (d) => {
      const done = (num(d?.cards?.SUPERSEDED) ?? 0) - (op.baseline?.superseded ?? 0) >= moved && (num(d?.queued?.urgentWaiting) ?? 0) < 25;
      if (done) settled.current = true;
      return settled.current ? null : 2000;
    },
  });
  const notes = useApi<{ notifications?: { byKind?: Record<string, Record<string, number>> } }>(ex('/notifications/summary'), { pollMs: 5000 });
  const invalidated = cards.data ? Math.max(0, (num(cards.data.cards?.SUPERSEDED) ?? 0) - (op.baseline?.superseded ?? 0)) : null;
  const notified = notes.data ? Object.values(notes.data.notifications?.byKind?.CARD_REISSUED ?? {}).reduce((a, b) => a + b, 0) : null;

  return (
    <div className="stack">
      <div className="alloc-result">
        <div className="big ok">
          <span className="n num">{fmtCount(moved)}</span>
          <span className="l">moved</span>
          <span className="m">of {fmtCount(affected)} seated at {op.centreId}</span>
        </div>
        <div className="big">
          <span className="n num">{fmtCount(untouched)}</span>
          <span className="l">untouched</span>
          <span className="m">everyone else keeps the identical seat</span>
        </div>
        <div className={`big ${unplaced > 0 ? 'warn' : ''}`}>
          <span className="n num">{fmtCount(unplaced)}</span>
          <span className="l">unplaced</span>
          <span className="m">{unplaced > 0 ? 'reported; a top-up seats them when seats appear' : 'everyone found a seat'}</span>
        </div>
      </div>
      <div className="alloc-result-cols">
        <div className="stack-sm">
          <h5 className="alloc-h5">Where the {fmtCount(moved)} went</h5>
          <KV
            table
            items={[
              ['Same shift, another centre of the district', fmtCount(num(s.sameShift))],
              ['Same district, another shift', fmtCount(num(s.sameDistrict))],
              ['Another preferred district', fmtCount(num(s.otherPreference))],
              ['Fallback district', fmtCount(num(s.fallback))],
            ]}
          />
        </div>
        <div className="stack-sm">
          <h5 className="alloc-h5">Proof that nobody else moved</h5>
          {after.error && !after.data ? (
            <p className="muted small" style={{ margin: 0 }}>The digest of the other seats could not be read just now.</p>
          ) : proven === null ? (
            <p className="muted small" style={{ margin: 0 }}>{op.before ? 'Reading the digest of the other seats…' : 'The digest before the cancellation was not taken, so no before/after comparison is available.'}</p>
          ) : (
            <>
              <KV
                table
                items={[
                  ['Others before', <span key="b"><b className="num">{fmtCount(op.before!.count)}</b> seats · <Digest value={op.before!.digest} head={10} tail={4} /></span>],
                  ['Others after', <span key="a"><b className="num">{fmtCount(after.data!.count)}</b> seats · <Digest value={after.data!.digest} head={10} tail={4} /></span>],
                ]}
              />
              <p style={{ margin: 0 }}>{proven ? <><StatusTag status="Identical" tone="ok" /> The seats of everyone outside the centre are byte-identical before and after.</> : <><StatusTag status="Mismatch" tone="bad" /> The other seats changed while this ran. Another operation may have run at the same time; check the run list.</>}</p>
            </>
          )}
        </div>
      </div>
      <div className="stack-sm">
        <h5 className="alloc-h5">What follows downstream</h5>
        <div className="alloc-follow">
          <Follow
            label="Old admit cards invalidated"
            have={invalidated}
            of={moved}
            error={cards.error && !cards.data ? cards.error : null}
            service="Admit-card service"
            note={cards.data ? `${fmtCount(num(cards.data.queued?.urgentWaiting))} new cards waiting in the priority lane` : undefined}
          />
          <Follow label="Candidates told about their new card" have={notified} of={moved} error={notes.error && !notes.data ? notes.error : null} service="Notifications" note="each candidate is notified once per card version" />
        </div>
      </div>
      <JsonPeek data={run} label="The operation as the allocation service stored it" />
    </div>
  );
}

function Follow({ label, have, of, error, service, note }: { label: string; have: number | null; of: number; error: unknown; service: string; note?: string }) {
  if (error) {
    const e = errorInfo(error);
    return (
      <div className="alloc-fol">
        <b>{label}</b>
        <span className="muted small">{e.kind === 'forbidden' ? `Not visible to your role; the ${service.toLowerCase()} desk shows it.` : `${service} unavailable; it will catch up when it is back.`}</span>
      </div>
    );
  }
  const v = have === null ? null : Math.min(have, of);
  return (
    <div className="alloc-fol">
      <b>{label}</b>
      <span className="num">{v === null ? 'reading…' : `${fmtCount(v)} of ${fmtCount(of)}`}</span>
      {v !== null && of > 0 ? <Meter value={v / of} tone={v >= of ? 'ok' : undefined} label={label} /> : null}
      {note ? <span className="muted small">{note}</span> : null}
    </div>
  );
}



export default function Allocation() {
  return (
    <ExamGate>
      <AllocationDesk />
    </ExamGate>
  );
}
