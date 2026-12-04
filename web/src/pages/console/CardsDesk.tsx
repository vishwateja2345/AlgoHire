import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, api, apiFull } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { asArray } from '../../lib/extract';
import { fmtCount, fmtDay, fmtDur, fmtEta, fmtHm, fmtPct } from '../../lib/format';
import { useApi, useDocTitle, useQuery } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { Alert, Btn, Empty, Field, KV, Meter, Panel } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, AuditDrawer, Consequences, DataTable, KpiRow, PanelError, QPanel, ResultNote, SegBar, ShortId, StatusGuide, StatusTag, TableLegend, When, fmtLong, useCan, useConfirmed } from './kit';
import type { Col, GuideRow } from './kit';
import './cards.css';

/* ------------------------------------------------------------------ what the admit card service says (services/admitcards/routes.ts) */
interface CardRun {
  runId: string;
  kind: 'RELEASE' | 'HEAL';
  healedRunId: string | null;
  state: 'PLANNING' | 'RUNNING' | 'COMPLETED';
  planned: number;
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  pending: number;
  percent: number;
  ratePerSec: number;
  avgRatePerSec: number;
  etaSeconds: number | null;
  etaAt: string | null;
  createdAt: string;
  completedAt: string | null;
  durationMs: number | null;
  requestedBy: string | null;
}
interface CardsSummary {
  cards: Record<'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN', number>;
  live: number;
  queued: { waiting: number; parkedFailed: number; urgentWaiting: number };
  runs: { open: number; total: number };
  queueDepthHint: { renderJobsReady: number | null; renderConsumers: number | null; renderJobsInOutbox: number | null };
}
interface CardVersion {
  version: number;
  status: 'QUEUED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN';
  token: string;
  runId: string | null;
  ordinal: number | null;
  urgent: boolean;
  seat: { centreId: string; shift: number; seatNo: number; ground: boolean; scribe: boolean; assignmentVersion: number };
  photoVersion: number;
  sizeBytes: number | null;
  failCount: number;
  lastError: string | null;
  parkedFailed: boolean;
  createdAt: string | null;
  issuedAt: string | null;
  invalidatedAt: string | null;
  reason: string | null;
}
interface CardHistory {
  candidateId: string;
  candidate: { rollNo: string; status: string; photoVersion: number } | null;
  seat: { centreId: string; shift: number; seatNo: number; ground: boolean; scribe: boolean; assignmentVersion: number; released: boolean } | null;
  liveVersion: number | null;
  versions: CardVersion[];
}
interface Resolved {
  history: CardHistory;
  name: string | null;
  via: 'timeline' | 'allocation';
}

const REASON: Record<string, string> = { SEAT_CHANGED: 'Seat or centre changed', PHOTO_UPDATED: 'Photo updated', WITHDRAWN: 'Application withdrawn', REISSUED: 'Re-issued' };
const reasonText = (r: string | null): string => (r ? (REASON[r] ?? r.toLowerCase().replace(/_/g, ' ')) : '—');
const runState = (r: CardRun): string => (r.state === 'COMPLETED' ? 'Completed' : 'In progress');

function CardsDeskDesk() {
  useDocTitle('Admit card desk');
  const ex = useExamPath();
  const canAct = useCan('controller');
  const { run: confirm, busy } = useConfirmed();
  const [note, setNote] = useState<{ tone: 'ok' | 'info'; title: string; text: ReactNode; traceId?: string } | null>(null);
  const [detail, setDetail] = useState<CardRun | null>(null);

  const runsQ = useApi<{ runs: CardRun[] }>(ex('/cards/runs'), { pollMs: (d) => (asArray<CardRun>(d, 'runs').some((r) => r.state !== 'COMPLETED') ? 2000 : 10_000) });
  const summaryQ = useApi<CardsSummary>(ex('/cards/summary'), { pollMs: (d) => ((d?.runs?.open ?? 0) > 0 ? 2500 : 10_000) });
  const runs = useMemo(() => (runsQ.data ? asArray<CardRun>(runsQ.data, 'runs') : undefined), [runsQ.data]);
  // the run in progress, else the latest release (a finished heal is not "the release")
  const current = runs ? (runs.find((r) => r.state !== 'COMPLETED') ?? runs.find((r) => r.kind === 'RELEASE') ?? runs[0]) : undefined;
  const s = summaryQ.data;

  const release = () =>
    confirm(
      {
        title: 'Release admit cards?',
        confirmLabel: 'Release admit cards',
        body: (
          <Consequences
            lead="This starts (or resumes) the generation of admit cards for the whole examination."
            items={[
              'A card is planned for every candidate who has a seat and no live card at their current seat and photo, in roll-number order. Generation runs in the background on the render workers.',
              'It is safe to repeat: releasing again only plans what is missing, so it also heals gaps. A run that is already planning is returned instead of starting a second one.',
              'Candidates see their place in the queue and an estimate as soon as their card is queued.',
            ]}
          />
        ),
      },
      async () => {
        const p = ex('/cards/release');
        if (!p) throw new Error('Choose an examination first.');
        return apiFull<{ runId: string; state: string; alreadyPlanning: boolean }>(p, { method: 'POST', body: {} });
      },
      { errorPrefix: 'Could not release the cards' },
    ).then((r) => {
      if (!r.ok) return;
      const d = r.value.data;
      setNote({
        tone: d.alreadyPlanning ? 'info' : 'ok',
        title: d.alreadyPlanning ? 'A release is already in progress' : 'Release started',
        text: d.alreadyPlanning ? <>Run <code>{d.runId.slice(0, 8)}</code> is already planning cards, so no second run was started. Follow it below.</> : <>Run <code>{d.runId.slice(0, 8)}</code> is planning a card for every candidate who needs one; progress appears below.</>,
        traceId: r.value.traceId,
      });
      void runsQ.reload();
      void summaryQ.reload();
    });

  const heal = (run: CardRun) =>
    confirm(
      {
        title: 'Heal this run?',
        confirmLabel: 'Heal run',
        body: (
          <Consequences
            lead={<>Run <b>{run.runId.slice(0, 8)}</b> {run.failed ? `has ${fmtCount(run.failed)} cards that failed for good` : 'is checked for gaps'}.</>}
            items={[
              'Cards that failed permanently are replaced by fresh ones, and every card whose job may have been lost is queued again immediately.',
              'A new HEAL run plans a card for any candidate who is missing one. Nothing is deleted and no valid card is touched.',
              'Safe to repeat.',
            ]}
          />
        ),
      },
      async () => apiFull<{ runId: string; healedRunId: string; replacedFailed: number; requeued: number }>(ex(`/cards/runs/${encodeURIComponent(run.runId)}/heal`) ?? '', { method: 'POST', body: {} }),
      { errorPrefix: 'Could not heal the run' },
    ).then((r) => {
      if (!r.ok) return;
      const d = r.value.data;
      setNote({ tone: 'ok', title: 'Heal started', text: <>HEAL run <code>{d.runId.slice(0, 8)}</code>: {fmtCount(d.replacedFailed)} failed cards replaced, {fmtCount(d.requeued)} queued again.</>, traceId: r.value.traceId });
      void runsQ.reload();
      void summaryQ.reload();
    });

  const kpis = s
    ? [
        { key: 'live', label: 'Live cards', value: fmtCount(s.live), sub: 'queued or issued, one per candidate' },
        { key: 'issued', label: 'Issued', value: fmtCount(s.cards.ISSUED), tone: 'ok' as const, sub: 'valid and downloadable' },
        { key: 'wait', label: 'Waiting', value: fmtCount(s.queued.waiting), sub: `${fmtCount(s.queued.urgentWaiting)} in the priority lane` },
        { key: 'rep', label: 'Replaced', value: fmtCount(s.cards.SUPERSEDED), sub: 'old versions, invalid everywhere' },
        { key: 'wd', label: 'Withdrawn', value: fmtCount(s.cards.WITHDRAWN), sub: 'application withdrawn' },
        { key: 'fail', label: 'Failed', value: fmtCount(s.queued.parkedFailed), tone: s.queued.parkedFailed > 0 ? ('bad' as const) : ('ok' as const), sub: s.queued.parkedFailed > 0 ? 'parked; heal the run' : 'nothing is stuck' },
      ]
    : [];

  return (
    <div className="kit-page cards-page stack">
      <ConsoleHead
        title="Admit card desk"
        lede="Cards are generated in the background, in roll-number order. A card that is replaced or withdrawn stops verifying at once, even before its replacement exists; replacements jump ahead of the bulk run."
        actions={
          canAct ? (
            <Btn icon="ticket" busy={busy} onClick={() => void release()}>
              Release admit cards…
            </Btn>
          ) : null
        }
      />
      {!canAct ? (
        <Alert tone="info" icon="lock">
          You can look up cards and follow the release. Releasing and healing are for the Controller of Examinations.
        </Alert>
      ) : null}
      {note ? (
        <ResultNote tone={note.tone} title={note.title} traceId={note.traceId} onClose={() => setNote(null)}>
          {note.text}
        </ResultNote>
      ) : null}

      {summaryQ.error && !s ? <PanelError error={summaryQ.error} onRetry={() => void summaryQ.reload()} service="Admit card" /> : <KpiRow items={kpis} loading={!s} />}

      <div className="cards-two">
        <QPanel title="Release run" icon="activity" q={runsQ} service="Admit card" dense updated>
          {() => (current ? <RunProgress run={current} summary={s} canAct={canAct} onHeal={() => void heal(current)} /> : <Empty icon="ticket" title="Admit cards have not been released">{canAct ? 'Use “Release admit cards” above once seats are allotted.' : 'The Controller releases the cards once seats are allotted.'}</Empty>)}
        </QPanel>
        <QPanel title="Priority lanes" icon="zap" q={summaryQ} service="Admit card" dense>
          {(d) => <Lanes s={d} />}
        </QPanel>
      </div>

      <Panel title="Card runs" icon="list" dense>
        <RunsTable runs={runs} error={runsQ.error} refreshing={runsQ.refreshing} onRetry={() => void runsQ.reload()} onOpen={setDetail} onHeal={canAct ? (r) => void heal(r) : undefined} />
      </Panel>

      <Lookup />

      <AuditDrawer
        open={!!detail}
        onClose={() => setDetail(null)}
        title={detail ? `${detail.kind === 'HEAL' ? 'Heal run' : 'Release run'} ${detail.runId.slice(0, 8)}` : ''}
        lede={detail ? <>Run <code>{detail.runId}</code></> : undefined}
        data={detail ?? undefined}
        dataLabel="The run as the admit card service reports it"
        facts={
          detail
            ? [
                ['State', <StatusTag key="s" status={runState(detail)} tone={detail.state === 'COMPLETED' ? 'ok' : 'warn'} />],
                ['Cards planned', fmtCount(detail.planned)],
                ['Issued', fmtCount(detail.done)],
                ['Failed for good', fmtCount(detail.failed)],
                ['Still to do', fmtCount(detail.pending)],
                ['Started', <When key="c" at={detail.createdAt} long inline />],
                ['Finished', detail.completedAt ? <When key="f" at={detail.completedAt} long inline /> : 'not yet'],
                ['Asked by', <ShortId key="r" id={detail.requestedBy} label="user id" />],
                ...(detail.healedRunId ? ([['Heals run', <ShortId key="h" id={detail.healedRunId} label="run id" />]] as Array<[ReactNode, ReactNode]>) : []),
              ]
            : undefined
        }
      />
    </div>
  );
}

/* ================================================================== the run in progress */

/** announce progress to assistive technology every 10%, not every poll */
function useCoarse(percent: number): number {
  const [v, setV] = useState(Math.floor(percent / 10));
  useEffect(() => setV(Math.floor(percent / 10)), [percent]);
  return v * 10;
}

function RunProgress({ run, summary, canAct, onHeal }: { run: CardRun; summary?: CardsSummary; canAct: boolean; onHeal: () => void }) {
  const finished = run.state === 'COMPLETED';
  const coarse = useCoarse(run.percent);
  const parts = summary
    ? [
        { key: 'i', label: 'Issued', value: summary.cards.ISSUED, tone: 'ok' as const },
        { key: 'q', label: 'Waiting', value: summary.queued.waiting, tone: 'warn' as const },
        { key: 'r', label: 'Replaced', value: summary.cards.SUPERSEDED, tone: 'info' as const },
        { key: 'w', label: 'Withdrawn', value: summary.cards.WITHDRAWN, tone: 'mute' as const },
        { key: 'f', label: 'Failed', value: summary.queued.parkedFailed, tone: 'bad' as const },
      ]
    : null;
  return (
    <div className="stack">
      <div>
        <div className="cards-head">
          <div className="cards-big">
            <span className="n num">{fmtCount(run.done)}</span>
            <span className="of"> of {fmtCount(run.total)} cards</span>
          </div>
          <span className="row" style={{ gap: 6 }}>
            <StatusTag status={run.kind === 'HEAL' ? 'Heal run' : 'Release run'} tone="info" />
            <StatusTag status={runState(run)} tone={finished ? 'ok' : 'warn'} />
          </span>
        </div>
        <div className="cards-meter">
          <Meter value={run.total ? (run.done + run.failed) / run.total : 1} tone={finished ? 'ok' : undefined} label={`Cards generated: ${fmtPct(run.percent / 100, 1)}`} />
          <span className="num pc">{run.percent.toFixed(1)}%</span>
        </div>
        <p className="sr-only" role="status" aria-live="polite">
          {finished ? 'The release run is complete.' : `Release run ${coarse} percent done.`}
        </p>
      </div>
      <dl className="cards-facts">
        <div>
          <dt>Speed</dt>
          <dd>{finished ? `${fmtCount(run.avgRatePerSec)} cards/s on average` : run.ratePerSec > 0 ? `${fmtCount(run.ratePerSec)} cards/s` : 'starting…'}</dd>
        </div>
        <div>
          <dt>{finished ? 'Took' : 'Time left'}</dt>
          <dd>
            {finished ? (run.durationMs !== null ? fmtDur(run.durationMs / 1000) : '—') : run.etaSeconds !== null ? fmtEta(run.etaSeconds) : 'estimate follows'}
            {!finished && run.etaSeconds !== null && run.etaAt ? <span className="muted small"> · done about {fmtHm(run.etaAt)} IST</span> : null}
          </dd>
        </div>
        <div>
          <dt>Still to do</dt>
          <dd>{fmtCount(run.pending)} cards</dd>
        </div>
        <div>
          <dt>Failed for good</dt>
          <dd>{run.failed > 0 ? <b style={{ color: 'var(--red-700)' }}>{fmtCount(run.failed)} parked</b> : '0'}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>
            <When at={run.createdAt} inline />
          </dd>
        </div>
      </dl>
      {parts ? (
        <div>
          <h5 className="cards-h5">All cards by state</h5>
          <SegBar label="All admit cards by state" parts={parts} />
        </div>
      ) : null}
      {canAct ? (
        <div className="row">
          <Btn variant="outline" icon="refresh" onClick={onHeal} title="Re-plan what is missing, re-queue what is stuck, replace what failed">
            Heal this run…
          </Btn>
          <span className="muted small">{run.failed > 0 ? `${fmtCount(run.failed)} cards failed after repeated attempts and are parked until someone heals the run.` : 'Heal re-queues lost jobs and fills gaps; it is safe to repeat.'}</span>
        </div>
      ) : null}
    </div>
  );
}

function Lanes({ s }: { s: CardsSummary }) {
  const bulk = Math.max(0, s.queued.waiting - s.queued.urgentWaiting);
  const hint = s.queueDepthHint;
  return (
    <div className="stack-sm">
      <div className="table-wrap">
        <table className="dt dense cards-lanes">
          <thead>
            <tr>
              <th>Lane</th>
              <th className="r">Priority</th>
              <th className="r">Waiting</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">
                Re-issues
                <small>seat or photo changed; jumps ahead of the bulk run</small>
              </th>
              <td className="r">9</td>
              <td className="r">
                <b>{fmtCount(s.queued.urgentWaiting)}</b>
              </td>
            </tr>
            <tr>
              <th scope="row">
                Bulk release
                <small>the roll-number run</small>
              </th>
              <td className="r">1</td>
              <td className="r">
                <b>{fmtCount(bulk)}</b>
              </td>
            </tr>
            <tr>
              <th scope="row">
                Parked
                <small>failed for good; waits for a heal</small>
              </th>
              <td className="r">—</td>
              <td className="r">
                <b style={s.queued.parkedFailed > 0 ? { color: 'var(--red-700)' } : undefined}>{fmtCount(s.queued.parkedFailed)}</b>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        {hint.renderConsumers !== null && hint.renderConsumers !== undefined ? `${fmtCount(hint.renderConsumers)} render workers are listening; ` : ''}
        {hint.renderJobsReady !== null && hint.renderJobsReady !== undefined ? `${fmtCount(hint.renderJobsReady)} render jobs are ready (about 100 cards each).` : 'the queue depth is not available right now.'}
      </p>
    </div>
  );
}

/* ================================================================== runs */

function RunsTable({ runs, error, refreshing, onRetry, onOpen, onHeal }: { runs?: CardRun[]; error: unknown; refreshing: boolean; onRetry: () => void; onOpen: (r: CardRun) => void; onHeal?: (r: CardRun) => void }) {
  const columns: Array<Col<CardRun>> = [
    { key: 'id', header: 'Run', csvHeader: 'Run id', sort: (r) => r.runId, csv: (r) => r.runId, cell: (r) => (<span className="cards-runid"><ShortId id={r.runId} label="run id" /><span className="cards-kind-md muted small">{r.kind === 'HEAL' ? 'Heal run' : 'Release run'}</span></span>) },
    { key: 'kind', header: 'Kind', nowrap: true, hide: 'md', sort: (r) => r.kind, csv: (r) => r.kind, cell: (r) => <StatusTag status={r.kind === 'HEAL' ? 'Heal' : 'Release'} tone="info" /> },
    { key: 'state', header: 'State', nowrap: true, sort: (r) => r.state, csv: (r) => r.state, cell: (r) => <StatusTag status={runState(r)} tone={r.state === 'COMPLETED' ? 'ok' : 'warn'} /> },
    { key: 'issued', header: 'Issued / planned', align: 'right', nowrap: true, sort: (r) => r.done, csvHeader: 'Issued', csv: (r) => r.done, cell: (r) => (<span className="num">{fmtCount(r.done)}<span className="muted"> / {fmtCount(r.planned)}</span></span>) },
    { key: 'planned', header: 'Planned', csvOnly: true, csv: (r) => r.planned },
    { key: 'failed', header: 'Failed', align: 'right', nowrap: true, sort: (r) => r.failed, csv: (r) => r.failed, cell: (r) => <span className="num" style={r.failed ? { color: 'var(--red-700)', fontWeight: 700 } : undefined}>{fmtCount(r.failed)}</span> },
    { key: 'pct', header: 'Done', width: 112, nowrap: true, hide: 'md', sort: (r) => r.percent, csv: (r) => r.percent, cell: (r) => (<span className="cards-pct"><Meter value={r.percent / 100} tone={r.state === 'COMPLETED' ? 'ok' : undefined} label={`${r.percent}% done`} /><span className="num">{r.percent.toFixed(0)}%</span></span>) },
    { key: 'rate', header: 'Speed', align: 'right', nowrap: true, hide: 'lg', sort: (r) => (r.state === 'COMPLETED' ? r.avgRatePerSec : r.ratePerSec), csv: (r) => (r.state === 'COMPLETED' ? r.avgRatePerSec : r.ratePerSec), cell: (r) => <span className="num">{fmtCount(r.state === 'COMPLETED' ? r.avgRatePerSec : r.ratePerSec)}/s</span> },
    { key: 'when', header: 'Started', nowrap: true, sort: (r) => r.createdAt, csv: (r) => r.createdAt, cell: (r) => <When at={r.createdAt} /> },
    { key: 'took', header: 'Took', align: 'right', nowrap: true, hide: 'lg', sort: (r) => r.durationMs, csv: (r) => r.durationMs, cell: (r) => <span className="num">{r.durationMs !== null ? fmtDur(r.durationMs / 1000) : '—'}</span> },
  ];
  return (
    <>
      <DataTable<CardRun>
        label="Admit card runs, newest first"
        rows={runs}
        columns={columns}
        rowKey={(r) => r.runId}
        error={error}
        onRetry={onRetry}
        service="Admit card"
        refreshing={refreshing}
        pageSize={10}
        csv="admit-card-runs"
        onRowClick={onOpen}
        rowActions={(r) => (
          <>
            {onHeal && (r.failed > 0 || r.state !== 'COMPLETED') ? (
              <Btn size="sm" variant="ghost" onClick={() => onHeal(r)}>
                Heal…
              </Btn>
            ) : null}
            <Btn size="sm" variant="ghost" onClick={() => onOpen(r)}>
              Details
            </Btn>
          </>
        )}
        emptyTitle="No card run yet"
        empty={<Empty icon="ticket" title="No card run yet">Releasing admit cards starts the first run.</Empty>}
      />
      <TableLegend
        items={[
          { term: 'Release', means: 'plans a card for everyone with a seat and no live card, in roll-number order' },
          { term: 'Heal', means: 'plans what is missing, re-queues lost jobs and replaces cards that failed for good' },
          { term: 'Failed', means: 'parked after repeated attempts; a heal gives them a fresh card' },
        ]}
      />
    </>
  );
}

/* ================================================================== look up one candidate's cards */

const ROLL = /^[A-Za-z0-9-]{3,24}$/;

function Lookup() {
  const ex = useExamPath();
  const { exam } = useExam();
  const { session } = useSession();
  const [sp, setSp] = useSearchParams();
  const roll = (sp.get('roll') ?? '').trim().toUpperCase();
  const [text, setText] = useState(roll);
  const [bad, setBad] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setText(roll), [roll]);

  const q = useQuery<Resolved>(
    async (signal) => {
      const examPath = ex('');
      if (!examPath) throw new Error('Choose an examination first.');
      let candidateId: string | null = null;
      let name: string | null = null;
      let via: Resolved['via'] = 'allocation';
      const byTimeline = async () => {
        const t = await api<{ candidate?: { candidateId?: string; name?: string } }>(`${examPath}/timeline/${encodeURIComponent(roll)}?limit=1`, { signal });
        return t?.candidate ? { id: t.candidate.candidateId ?? null, name: t.candidate.name ?? null } : null;
      };
      const byAllocation = async () => {
        const a = await api<{ items?: Array<{ candidateId?: string }> }>(`${examPath}/allocation/assignments?rollNo=${encodeURIComponent(roll)}&limit=1`, { signal });
        const id = asArray<{ candidateId?: string }>(a, 'items')[0]?.candidateId ?? null;
        return id ? { id, name: null } : null;
      };
      // the helpdesk reads masked data (the timeline); the controller reads the seat list (the roll number is the only key staff share)
      const tries = session?.role === 'helpdesk' ? [byTimeline] : [byAllocation, byTimeline];
      let missing = false;
      let forbidden: unknown = null;
      for (const t of tries) {
        try {
          const r = await t();
          if (r?.id) {
            candidateId = r.id;
            name = r.name;
            via = t === byTimeline ? 'timeline' : 'allocation';
            break;
          }
          missing = true;
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) missing = true;
          else if (e instanceof ApiError && e.status === 403) forbidden = e;
          else throw e;
        }
      }
      if (!candidateId) throw missing || !forbidden ? new ApiError(404, 'NOT_FOUND', 'No candidate with this roll number has a seat or an admit card yet.') : forbidden;
      const history = await api<CardHistory>(`${examPath}/cards/candidates/${encodeURIComponent(candidateId)}`, { signal });
      return { history, name, via };
    },
    [roll, ex('')],
    { enabled: ROLL.test(roll) && !!ex('') },
  );

  // centre names for the versions (a card stores the centre id only)
  const centres = useApi<{ items: Array<{ centreId: string; name: string; district: string }> }>(q.data ? ex('/allocation/centres?limit=5000') : null);
  const centreName = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of asArray<{ centreId: string; name: string }>(centres.data, 'items')) m.set(c.centreId, c.name);
    return (id: string) => m.get(id) ?? id;
  }, [centres.data]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = text.trim().toUpperCase();
    if (!ROLL.test(v)) {
      setBad('A roll number is letters and digits, for example SG26000123.');
      input.current?.focus();
      return;
    }
    setBad(null);
    setSp(
      (prev) => {
        const n = new URLSearchParams(prev);
        n.set('roll', v);
        return n;
      },
      { replace: false },
    );
  };

  const shiftLabel = (n: number): string => {
    const sh = exam?.shifts.find((x) => x.id === n);
    return sh ? `${sh.label}, ${fmtDay(`${sh.date}T00:00:00+05:30`)}, ${sh.startTime}` : `Shift ${n}`;
  };

  return (
    <Panel title="Look up a candidate’s admit cards" icon="search" dense>
      <div className="stack">
        <form className="cards-lookup" onSubmit={submit}>
          <Field label="Roll number" error={bad ?? undefined}>
            {(id) => <input id={id} ref={input} className="mono" value={text} onChange={(e) => setText(e.target.value.toUpperCase())} placeholder="SG26000123" autoComplete="off" spellCheck={false} maxLength={24} />}
          </Field>
          <Btn type="submit" icon="search" busy={q.loading}>
            Look up
          </Btn>
        </form>
        {!roll ? (
          <p className="muted" style={{ margin: 0 }}>
            Enter a roll number. You will see the live card, the earlier versions and the seat each one named. There is no manual re-issue: a card is replaced by itself when the seat or photo changes, and stuck cards are re-queued with a heal.
          </p>
        ) : q.loading ? (
          <p className="muted" style={{ margin: 0 }}>Looking up {roll}…</p>
        ) : q.error && !q.data ? (
          <PanelError error={q.error} service="Admit card" missing="No card for this roll number" onRetry={() => void q.reload()} />
        ) : q.data ? (
          <History r={q.data} roll={roll} centreName={centreName} shiftLabel={shiftLabel} />
        ) : null}
      </div>
    </Panel>
  );
}

function qrSays(v: CardVersion, live: number | null, centre: string, shift: string): ReactNode {
  switch (v.status) {
    case 'ISSUED':
      return (
        <>
          <b>Genuine.</b> {centre}, {shift}, seat {v.seat.seatNo}.
        </>
      );
    case 'SUPERSEDED':
      return (
        <>
          <b>Replaced</b> {v.invalidatedAt ? <>on {fmtLong(v.invalidatedAt)} </> : null}({reasonText(v.reason).toLowerCase()}). Do not admit with this card{live ? <>; the live card is version {live}</> : null}.
        </>
      );
    case 'WITHDRAWN':
      return (
        <>
          <b>Cancelled</b> {v.invalidatedAt ? <>on {fmtLong(v.invalidatedAt)}</> : null}. Do not admit.
        </>
      );
    default:
      return <>Not valid yet: the card is still being generated, so its QR code is not recognised.</>;
  }
}

function History({ r, roll, centreName, shiftLabel }: { r: Resolved; roll: string; centreName: (id: string) => string; shiftLabel: (n: number) => string }) {
  const h = r.history;
  const live = h.versions.find((v) => v.status === 'ISSUED' || v.status === 'QUEUED');
  const guide: GuideRow[] = [
    { status: 'Valid', tone: 'ok', means: 'The card is generated and is the one the QR code vouches for.', next: 'Tell the candidate to download and print it from the candidate corner.', current: live?.status === 'ISSUED' },
    { status: 'Queued', tone: 'warn', means: 'The card is waiting to be generated. Its QR code is not recognised until it is issued.', next: 'Quote the queue position and time estimate from the helpdesk desk; nothing for the candidate to do.', current: live?.status === 'QUEUED' },
    { status: 'Superseded', tone: 'bad', means: 'A newer version replaced it (seat, centre or photo changed). Its QR code already shows “replaced”.', next: 'The candidate must use the live version; do not accept the old printout.' },
    { status: 'Withdrawn', tone: 'bad', means: 'The application was withdrawn, so the card is cancelled.', next: 'Do not admit; the candidate contacts the helpline.' },
  ];
  const columns: Array<Col<CardVersion>> = [
    { key: 'v', header: 'Version', nowrap: true, sort: (v) => v.version, csv: (v) => v.version, cell: (v) => <b>v{v.version}{v.version === h.liveVersion ? <span className="muted"> · live</span> : null}</b> },
    { key: 'st', header: 'Status', nowrap: true, sort: (v) => v.status, csv: (v) => v.status, cell: (v) => <StatusTag status={v.status === 'ISSUED' ? 'Valid' : v.status} tone={v.status === 'ISSUED' ? 'ok' : undefined} /> },
    { key: 'qr', header: 'What its QR code says now', csv: (v) => (v.status === 'ISSUED' ? 'Genuine' : v.status === 'SUPERSEDED' ? 'Replaced' : v.status === 'WITHDRAWN' ? 'Cancelled' : 'Not valid yet'), cell: (v) => <span className="cards-qr">{qrSays(v, h.liveVersion, centreName(v.seat.centreId), shiftLabel(v.seat.shift))}</span> },
    { key: 'why', header: 'Why it changed', hide: 'md', csv: (v) => reasonText(v.reason), cell: (v) => (v.status === 'SUPERSEDED' || v.status === 'WITHDRAWN' ? reasonText(v.reason) : v.urgent ? 'Re-issue (priority lane)' : '—') },
    { key: 'seat', header: 'Centre · shift · seat', csv: (v) => `${v.seat.centreId} ${centreName(v.seat.centreId)} shift ${v.seat.shift} seat ${v.seat.seatNo}`, cell: (v) => (<span><code>{v.seat.centreId}</code> {centreName(v.seat.centreId)}<br /><span className="muted small">{shiftLabel(v.seat.shift)} · seat {v.seat.seatNo}{v.seat.ground ? ' · ground floor' : ''}{v.seat.scribe ? ' · scribe' : ''}</span></span>) },
    { key: 'issued', header: 'Issued', nowrap: true, sort: (v) => v.issuedAt, csv: (v) => v.issuedAt, cell: (v) => (v.issuedAt ? <When at={v.issuedAt} /> : <span className="muted">not yet</span>) },
    { key: 'tok', header: 'QR token', hide: 'lg', csv: (v) => v.token, cell: (v) => (<span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}><ShortId id={v.token} n={10} label="QR token" /><Link to={`/v/${encodeURIComponent(v.token)}`} className="small" title="Open the public check a verifier sees when scanning the QR code">check</Link></span>) },
  ];
  return (
    <div className="stack">
      <div className="cards-who">
        <div>
          <span className="k">Roll number</span>
          <b className="mono">{roll}</b>
        </div>
        <div>
          <span className="k">Candidate</span>
          <b>{r.name ?? <span className="muted">not shown at this desk</span>}</b>
        </div>
        <div>
          <span className="k">Live card</span>
          <b>{h.liveVersion ? `version ${h.liveVersion}` : 'none'}</b>
        </div>
        <div>
          <span className="k">Current seat</span>
          <b>{h.seat ? `${centreName(h.seat.centreId)}, ${shiftLabel(h.seat.shift)}, seat ${h.seat.seatNo}` : 'no seat'}</b>
        </div>
      </div>
      <DataTable<CardVersion>
        label={`Admit card versions of ${roll}, newest first`}
        rows={h.versions}
        columns={columns}
        rowKey={(v) => String(v.version)}
        pageSize={0}
        csv={`admit-cards-${roll}`}
        emptyTitle="No admit card exists for this candidate"
        empty={<Empty icon="ticket" title="No admit card yet">The candidate is known but no card has been planned. If the cards were released, a heal plans the missing ones.</Empty>}
        rowClass={(v) => (v.status === 'SUPERSEDED' || v.status === 'WITHDRAWN' ? 'kit-dim' : undefined)}
      />
      <details className="cards-guide">
        <summary>What each status means and what to tell the candidate</summary>
        <StatusGuide rows={guide} label="Admit card statuses" />
      </details>
    </div>
  );
}



export default function CardsDesk() {
  return (
    <ExamGate>
      <CardsDeskDesk />
    </ExamGate>
  );
}
