import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, apiFull } from '../../lib/api';
import { useExamPath } from '../../lib/exam';
import { asArray, num } from '../../lib/extract';
import { fmtCount, fmtDur, fmtPct } from '../../lib/format';
import { useApi, useDocTitle, useQuery } from '../../lib/hooks';
import { alertLabel, humanise, serviceLabel } from '../../lib/labels';
import { useToast } from '../../lib/toast';
import { Alert, Btn, Empty, Field, KV, Panel, Tabs } from '../../ui/comp';
import { Dialog } from '../../ui/dialog';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, AuditDrawer, Age, Consequences, DataTable, FilterField, KpiRow, PanelBoundary, PanelError, ResultNote, StatusTag, TableLegend, When, fmtLong, plainText, rupees, rupeesShort, useCan, useConfirmed, useCursorList } from './kit';
import type { Col, KpiItem } from './kit';
import './campaigns.css';

/* ------------------------------------------------------------------ what the notifications service says (services/notifications/{routes,views,capacity}.ts) */
interface Plan {
  targets: number;
  windowSeconds: number;
  smsRatePerSec: number;
  waRatePerSec: number;
  safety: number;
  smsCapacity: number;
  waCapacity: number;
  smsShare: number;
  waShare: number;
  smsPlanned: number;
  waPlanned: number;
  smsHeadroom: number;
  waHeadroom: number;
  smsSeconds: number;
  waSeconds: number;
  finishSeconds: number;
  feasible: boolean;
  minimumWindowSeconds: number;
  allSmsSeconds: number;
  overflow: number;
  cost: { smsPaise: number; waPaise: number; totalPaise: number; allSmsPaise: number; allWaPaise: number; savingVsAllWaPaise: number };
  notes?: string[];
}
interface ChannelActual {
  byState: Record<string, number>;
  accepted: number;
  rejections: number;
}
interface Detail {
  id: string;
  revision: number;
  kind: 'RESULT' | 'RESULT_REVISED' | null;
  state: 'COLLECTING' | 'ACTIVE' | 'COMPLETE' | 'WITHDRAWN';
  phase: 'COLLECTING' | 'PLANNING' | 'SENDING' | 'COMPLETE' | 'WITHDRAWN';
  params: { windowSeconds: number; smsRatePerSec: number; waRatePerSec: number; smsReceiptTimeoutSec: number; waReceiptTimeoutSec: number };
  rows: { expected: number | null; seen: number };
  targets: { total: number; planned: number; unplanned: number };
  plan: Plan | null;
  plannedByChannel: Record<string, number>;
  actual: Record<string, ChannelActual>;
  delivered: number;
  reached: number;
  reachedByChannel: Record<string, number>;
  pending: number;
  fallbacks: number;
  vendorRejections: Record<string, number>;
  cost: { pricePaise: Record<string, number>; estimatedPaise: number | null; actualPaise: number; actualByChannelPaise: Record<string, number>; note?: string };
  durations: { publishedAt: string | null; plannedAt: string | null; planningDoneAt: string | null; firstSendAt: string | null; lastSendAt: string | null; completedAt: string | null; elapsedMs: number | null; windowMs: number; withinWindow: boolean | null };
}
interface Unreached {
  notificationId: string;
  candidateId: string;
  plannedChannel: string;
  createdAt: string;
  channels: Array<{ channel: string; state: string; attempts: number }>;
}
interface Alert_ {
  id: string;
  kind: string;
  severity: 'info' | 'warning' | 'critical';
  service: string;
  subject: string;
  message: string;
  ref: Record<string, unknown>;
  createdAt: string;
  ackedBy: string | null;
  ackedAt: string | null;
  smsNotificationId: string | null;
}

const KIND_WORD: Record<string, string> = { RESULT: 'Result', RESULT_REVISED: 'Revised result' };
const PHASE: Record<Detail['phase'], { label: string; tone: 'ok' | 'warn' | 'bad' | 'info' }> = {
  COLLECTING: { label: 'Collecting results', tone: 'info' },
  PLANNING: { label: 'Planning', tone: 'info' },
  SENDING: { label: 'Sending', tone: 'info' },
  COMPLETE: { label: 'Complete', tone: 'info' },
  WITHDRAWN: { label: 'Withdrawn', tone: 'info' },
};
const CHANNEL_WORD: Record<string, string> = { SMS: 'SMS', WHATSAPP: 'WhatsApp', INAPP: 'In-app inbox' };
const DELIVERY_WORD: Record<string, string> = { RESERVED: 'sending', SENT: 'awaiting receipt', UNKNOWN: 'outcome unclear', REJECTED: 'refused by vendor', DELIVERED: 'delivered', FAILED: 'failed', NO_RECEIPT: 'no receipt' };
const sumStates = (a: ChannelActual | undefined, ...states: string[]): number => states.reduce((n, s) => n + (num(a?.byState?.[s]) ?? 0), 0);

function CampaignsDesk() {
  useDocTitle('Notification campaigns');
  const ex = useExamPath();
  const canRun = useCan('results_officer');
  const [sel, setSel] = useState<string | null>(null);
  const [create, setCreate] = useState(false);
  const [note, setNote] = useState<{ title: string; text: ReactNode; traceId?: string } | null>(null);

  // the list and every campaign's detail together: there are a handful, and the progress column needs the counts
  const q = useQuery<Detail[]>(
    async (signal) => {
      const base = ex('/notifications/campaigns');
      if (!base) throw new Error('Choose an examination first.');
      const list = asArray<{ id: string }>(await api(base, { signal }), 'campaigns');
      return Promise.all(list.map((c) => api<Detail>(`${base}/${encodeURIComponent(c.id)}`, { signal })));
    },
    [ex('')],
    { pollMs: (d) => (d?.some((c) => c.phase === 'SENDING' || c.phase === 'PLANNING') ? 2000 : 10_000) },
  );
  const camps = useMemo(() => (q.data ? [...q.data].sort((a, b) => b.revision - a.revision) : undefined), [q.data]);
  useEffect(() => {
    if (!camps?.length) return;
    if (!sel || !camps.some((c) => c.id === sel)) setSel((camps.find((c) => c.phase === 'SENDING' || c.phase === 'PLANNING') ?? camps[0]!).id);
  }, [camps, sel]);
  const cur = camps?.find((c) => c.id === sel) ?? null;

  return (
    <div className="kit-page camp-page stack">
      <ConsoleHead
        title="Notification campaigns"
        lede="Each notification goes out at most once on each channel. Nobody is told twice on the same channel."
        actions={
          canRun ? (
            <Btn onClick={() => setCreate(true)}>
              New campaign…
            </Btn>
          ) : null
        }
      />
      {note ? (
        <ResultNote title={note.title} traceId={note.traceId} onClose={() => setNote(null)}>
          {note.text}
        </ResultNote>
      ) : null}

      <Panel title="Campaigns" dense actions={q.updatedAt ? <span className="kit-updated">{q.refreshing ? 'updating…' : 'updated just now'}</span> : null}>
        <CampaignList camps={camps} error={q.error} refreshing={q.refreshing} onRetry={() => void q.reload()} sel={sel} onSel={setSel} />
      </Panel>

      {cur ? (
        <PanelBoundary what="The selected campaign">
          <CampaignDetail key={cur.id} d={cur} canRun={canRun} onNote={setNote} onChanged={() => void q.reload()} />
        </PanelBoundary>
      ) : camps && camps.length === 0 ? (
        <Empty title="No campaign yet">
          A campaign appears when a result revision is staged and then published; it starts as soon as the revision goes live. {canRun ? 'You can also create one in advance with “New campaign”.' : ''}
        </Empty>
      ) : null}

      <PanelBoundary what="Alerts">
        <AlertsPanel />
      </PanelBoundary>
      <NewCampaign open={create} onClose={() => setCreate(false)} existing={camps ?? []} onDone={(n) => { setNote(n); void q.reload(); }} />
    </div>
  );
}

/* ================================================================== the ladder: at most once per channel */

function Ladder({ d }: { d: Detail | null }) {
  const sms = d?.params.smsReceiptTimeoutSec ?? 120;
  const wa = d?.params.waReceiptTimeoutSec ?? 600;
  return (
    <Panel title="How a message reaches a candidate" dense>
      <ol className="camp-ladder">
        <li>
          <b>SMS</b>, once. The vendor takes at most 100 a second and silently drops about 2%.
        </li>
        <li>
          No delivery receipt within {fmtDur(sms)}: <b>WhatsApp</b>, once. More reliable, costs more, receipts arrive late.
        </li>
        <li>
          No delivery receipt within {fmtDur(wa)}: the <b>in-app inbox</b>, which always succeeds.
        </li>
      </ol>
      <p className="muted small" style={{ margin: '10px 0 0' }}>
        A channel is never used twice for one notification. If the vendor refused a message outright, it is tried again (nothing was accepted). If the answer is unclear, for example a time-out after the vendor may have accepted it, we do <b>not</b> send again on that channel: the delivery receipt decides. A candidate counts as reached only on a delivery receipt or an in-app record.
      </p>
    </Panel>
  );
}

/* ================================================================== list */

function CampaignList({ camps, error, refreshing, onRetry, sel, onSel }: { camps?: Detail[]; error: unknown; refreshing: boolean; onRetry: () => void; sel: string | null; onSel: (id: string) => void }) {
  const columns: Array<Col<Detail>> = [
    { key: 'rev', header: 'Revision', nowrap: true, sort: (c) => c.revision, csv: (c) => c.revision, cell: (c) => <b>Revision {c.revision}</b> },
    { key: 'kind', header: 'For', nowrap: true, hide: 'md', sort: (c) => c.kind, csv: (c) => c.kind, cell: (c) => (c.kind ? (KIND_WORD[c.kind] ?? humanise(c.kind)) : '—') },
    { key: 'state', header: 'State', nowrap: true, sort: (c) => c.phase, csv: (c) => c.phase, cell: (c) => <StatusTag status={PHASE[c.phase].label} tone={PHASE[c.phase].tone} /> },
    { key: 'targets', header: 'Candidates', align: 'right', nowrap: true, sort: (c) => c.targets.total, csv: (c) => c.targets.total, cell: (c) => <span className="num">{fmtCount(c.targets.total)}</span> },
    { key: 'sms', header: 'On SMS', align: 'right', nowrap: true, hide: 'lg', sort: (c) => c.plannedByChannel.SMS, csv: (c) => c.plannedByChannel.SMS, cell: (c) => <span className="num">{fmtCount(c.plannedByChannel.SMS)}</span> },
    { key: 'wa', header: 'On WhatsApp', align: 'right', nowrap: true, hide: 'lg', sort: (c) => c.plannedByChannel.WHATSAPP, csv: (c) => c.plannedByChannel.WHATSAPP, cell: (c) => <span className="num">{fmtCount(c.plannedByChannel.WHATSAPP)}</span> },
    {
      key: 'prog',
      header: 'Reached',
      align: 'right',
      nowrap: true,
      sort: (c) => (c.targets.total ? c.reached / c.targets.total : 0),
      csv: (c) => c.reached,
      cell: (c) => (
        <span className="num">
          {fmtCount(c.reached)}
          <span className="muted"> · {fmtPct(c.targets.total ? c.reached / c.targets.total : 0, 1)}</span>
        </span>
      ),
    },
    { key: 'pub', header: 'Published', nowrap: true, sort: (c) => c.durations.publishedAt, csv: (c) => c.durations.publishedAt, cell: (c) => (c.durations.publishedAt ? <When at={c.durations.publishedAt} /> : <span className="muted">not yet</span>) },
  ];
  return (
    <>
      <DataTable<Detail>
        label="Notification campaigns"
        rows={camps}
        columns={columns}
        rowKey={(c) => c.id}
        error={error}
        onRetry={onRetry}
        service={serviceLabel('notifications')}
        refreshing={refreshing}
        pageSize={10}
        csv="campaigns"
        onRowClick={(c) => onSel(c.id)}
        selectedKey={sel}
        initialSort={{ key: 'rev', dir: 'desc' }}
        emptyTitle="No campaign yet"
        empty={<Empty title="No campaign yet">A campaign starts when a result revision is published.</Empty>}
      />
      <TableLegend
        items={[
          { term: 'Collecting results', means: 'the revision’s candidates are arriving; nothing is sent before publication' },
          { term: 'Sending', means: 'planned and running; counts below move as receipts arrive' },
          { term: 'Reached', means: 'candidates with a delivery receipt or an in-app record' },
          { term: 'Revised result', means: 'only candidates whose outcome changed are told' },
        ]}
      />
    </>
  );
}

/* ================================================================== one campaign */

type DetailTab = 'delivery' | 'capacity' | 'unreached';

function CampaignDetail({ d, canRun, onNote, onChanged }: { d: Detail; canRun: boolean; onNote: (n: { title: string; text: ReactNode; traceId?: string }) => void; onChanged: () => void }) {
  const ex = useExamPath();
  const { run: confirm, busy } = useConfirmed();
  const [tab, setTab] = useState<DetailTab>('delivery');
  const done = d.phase === 'COMPLETE';
  // two figures; the channel split, the fallbacks and the clock are in the tabs below
  const kpis: KpiItem[] = [
    {
      key: 'r',
      label: 'Candidates reached',
      value: fmtCount(d.reached),
      tone: done && d.pending > 0 ? 'bad' : undefined,
      sub: d.phase === 'COLLECTING' ? `${fmtCount(d.rows.seen)} result rows received so far; nothing is sent before publication` : `of ${fmtCount(d.targets.total)} (${fmtPct(d.targets.total ? d.reached / d.targets.total : 0, 1)}); ${fmtCount(d.pending)} not reached yet`,
    },
    {
      key: 'e',
      label: d.cost.estimatedPaise !== null ? 'Estimated cost of the plan' : 'Cost so far',
      value: rupeesShort(d.cost.estimatedPaise !== null ? d.cost.estimatedPaise : d.cost.actualPaise),
      title: rupees(d.cost.estimatedPaise !== null ? d.cost.estimatedPaise : d.cost.actualPaise),
      sub: d.cost.estimatedPaise !== null ? `${rupees(d.cost.actualPaise)} billed ${done ? 'in total' : 'so far'}: SMS ${rupees(d.cost.actualByChannelPaise.SMS)}, WhatsApp ${rupees(d.cost.actualByChannelPaise.WHATSAPP)}` : 'the estimate is known once the plan is made',
    },
  ];

  const reconcile = () =>
    confirm(
      {
        title: 'Check for missing delivery receipts now?',
        confirmLabel: 'Check now',
        body: (
          <Consequences
            lead="This does immediately what runs by itself every second."
            items={[
              'Messages with no delivery receipt past their time-out move to the next channel (SMS to WhatsApp, WhatsApp to the in-app inbox). A channel already used is never used again.',
              'If every candidate is now reached, the campaign is marked complete (once).',
              'It is safe to repeat.',
            ]}
          />
        ),
      },
      async () => apiFull<{ report: { timedOut?: number; escalatedWhatsapp?: number; escalatedInapp?: number; completed?: unknown[] }; requeued: number; campaign: { state: string } }>(ex(`/notifications/campaigns/${encodeURIComponent(d.id)}/reconcile`) ?? '', { method: 'POST', body: { sweep: false, requeueUnsent: false } }),
      { errorPrefix: 'The check failed' },
    ).then((r) => {
      if (!r.ok) return;
      const rep = r.value.data.report ?? {};
      onNote({
        title: 'Check finished',
        text: `${fmtCount(num(rep.timedOut) ?? 0)} messages passed their time-out: ${fmtCount(num(rep.escalatedWhatsapp) ?? 0)} moved to WhatsApp and ${fmtCount(num(rep.escalatedInapp) ?? 0)} to the in-app inbox. The campaign is ${r.value.data.campaign?.state === 'COMPLETE' ? 'complete' : 'still running'}.`,
        traceId: r.value.traceId,
      });
      onChanged();
    });

  return (
    <div className="stack">
      <div className="spread">
        <h2 className="camp-h2">
          Revision {d.revision} <StatusTag status={PHASE[d.phase].label} tone={PHASE[d.phase].tone} />
        </h2>
        {canRun ? (
          <Btn variant="outline" busy={busy} onClick={() => void reconcile()} disabled={d.phase === 'COLLECTING'} title={d.phase === 'COLLECTING' ? 'Nothing is sent before the revision is published' : 'Check for missing delivery receipts now'}>
            Check receipts now…
          </Btn>
        ) : null}
      </div>
      <KpiRow items={kpis} />
      <Tabs<DetailTab>
        label="Campaign sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'delivery', label: 'Delivery' },
          { id: 'capacity', label: 'Capacity plan' },
          { id: 'unreached', label: d.pending > 0 ? `Candidates not reached (${fmtCount(d.pending)})` : 'Candidates not reached' },
        ]}
      />
      {tab === 'delivery' ? (
        <div className="stack" role="tabpanel" aria-label="Delivery">
          <Ladder d={d} />
          {d.phase === 'COLLECTING' ? null : (
            <>
              <Channels d={d} />
              <ClockTimes d={d} />
            </>
          )}
        </div>
      ) : null}
      {tab === 'capacity' ? (
        <div role="tabpanel" aria-label="Capacity plan">
          <Capacity d={d} />
        </div>
      ) : null}
      {tab === 'unreached' ? (
        <div role="tabpanel" aria-label="Candidates not reached">
          <Unreached d={d} />
        </div>
      ) : null}
    </div>
  );
}

const tm = (s: number): string => `${fmtCount(s)} s`;

function Capacity({ d }: { d: Detail }) {
  const p = d.plan;
  const rows = (
    <>
      {p ? (
        <>
          <div className="camp-math">
            <div className="line">
              <span className="lab">SMS lane</span>
              <span className="eq">
                <b className="num">{fmtCount(p.smsRatePerSec)}</b> messages a second × <b className="num">{tm(p.windowSeconds)}</b> = <b className="num">{fmtCount(p.smsCapacity)}</b> SMS in the window
              </span>
            </div>
            <div className="line">
              <span className="lab" />
              <span className="eq">
                × {p.safety} safety margin = <b className="num">{fmtCount(p.smsShare)}</b> planned on SMS
              </span>
            </div>
            <div className="line">
              <span className="lab">WhatsApp lane</span>
              <span className="eq">
                the other <b className="num">{fmtCount(p.waPlanned)}</b> of {fmtCount(p.targets)} candidates; the lane ({fmtCount(p.waRatePerSec)} a second × {tm(p.windowSeconds)} × {p.safety}) can carry <b className="num">{fmtCount(p.waShare)}</b>
              </span>
            </div>
            <div className="line">
              <span className="lab">Finishes in</span>
              <span className="eq">
                SMS <b className="num">{tm(p.smsSeconds)}</b> · WhatsApp <b className="num">{tm(p.waSeconds)}</b> — {p.feasible ? <>inside the <b>{tm(p.windowSeconds)}</b> window</> : <b style={{ color: 'var(--red-700)' }}>not inside the {tm(p.windowSeconds)} window</b>}
              </span>
            </div>
          </div>
          {!p.feasible ? (
            <Alert tone="warn" title="The window is too short for this audience">
              Even with both lanes full, {fmtCount(p.overflow)} candidates will not be reached inside {tm(p.windowSeconds)}. The campaign still runs, SMS first, and finishes late; a window of at least {tm(p.minimumWindowSeconds)} would fit.
            </Alert>
          ) : null}
          <p style={{ margin: 0 }}>
            Estimated cost <b className="num">{rupees(p.cost.totalPaise)}</b>: SMS {rupees(p.cost.smsPaise)}, WhatsApp {rupees(p.cost.waPaise)}. A message costs {rupees(d.cost.pricePaise.SMS)} on SMS and {rupees(d.cost.pricePaise.WHATSAPP)} on WhatsApp, which is why SMS takes as many candidates as its rate allows and WhatsApp only the rest.
          </p>
        </>
      ) : (
        <p className="muted" style={{ margin: 0 }}>
          The capacity plan is made when the revision is published, from the number of candidates to tell: SMS carries what its rate allows inside the window, WhatsApp the rest.
        </p>
      )}
    </>
  );
  return (
    <Panel title="Capacity: SMS first, then WhatsApp" dense>
      <div className="stack-sm">{rows}</div>
    </Panel>
  );
}

function Channels({ d }: { d: Detail }) {
  const ch = (c: string) => d.actual[c];
  const row = (c: 'SMS' | 'WHATSAPP') => {
    const a = ch(c);
    return (
      <tr key={c}>
        <th scope="row">{CHANNEL_WORD[c]}</th>
        <td className="r">{fmtCount(d.plannedByChannel[c] ?? 0)}</td>
        <td className="r">{fmtCount(a?.accepted ?? 0)}</td>
        <td className="r">{fmtCount(sumStates(a, 'DELIVERED'))}</td>
        <td className="r">{fmtCount(sumStates(a, 'RESERVED', 'SENT', 'UNKNOWN'))}</td>
        <td className="r">{fmtCount(sumStates(a, 'NO_RECEIPT', 'FAILED'))}</td>
        <td className="r">{fmtCount(a?.rejections ?? 0)}</td>
      </tr>
    );
  };
  return (
    <Panel title="Messages by channel" dense>
      <div className="stack-sm">
        <div className="table-wrap">
          <table className="dt dense camp-chan">
            <caption className="sr-only">Messages per channel and delivery state</caption>
            <thead>
              <tr>
                <th>Channel</th>
                <th className="r">Planned</th>
                <th className="r">Accepted</th>
                <th className="r">Delivered</th>
                <th className="r">Awaiting receipt</th>
                <th className="r">Moved on</th>
                <th className="r">Refused</th>
              </tr>
            </thead>
            <tbody>
              {row('SMS')}
              {row('WHATSAPP')}
              <tr>
                <th scope="row">{CHANNEL_WORD.INAPP}</th>
                <td className="r">—</td>
                <td className="r">—</td>
                <td className="r">{fmtCount(d.reachedByChannel.INAPP ?? 0)}</td>
                <td className="r">—</td>
                <td className="r">—</td>
                <td className="r">—</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p style={{ margin: 0 }}>
          <b className="num">{fmtCount(d.fallbacks)}</b> candidates needed a second or third channel; <b className="num">{fmtCount(d.pending)}</b> have not been reached yet.
        </p>
        <TableLegend
          items={[
            { term: 'Accepted', means: 'the vendor said yes; only these are billed' },
            { term: 'Awaiting receipt', means: 'sent, no delivery receipt yet' },
            { term: 'Moved on', means: 'no receipt before the time-out, or the vendor reported a failure: the candidate went to the next channel' },
            { term: 'Refused', means: 'the vendor said no before accepting (over its limit or out of service); tried again, nothing was sent' },
          ]}
        />
      </div>
    </Panel>
  );
}

function ClockTimes({ d }: { d: Detail }) {
  const t = d.durations;
  const windowEnd = t.publishedAt ? new Date(Date.parse(t.publishedAt) + t.windowMs).toISOString() : null;
  const rows: Array<[ReactNode, ReactNode]> = [];
  const add = (label: string, when: string | null, more?: string) => {
    if (when)
      rows.push([
        label,
        <span key={label}>
          {fmtLong(when, true)}
          {more ? <span className="muted"> · {more}</span> : null}
        </span>,
      ]);
  };
  add('Result published', t.publishedAt);
  add('Plan made', t.planningDoneAt, d.plan ? `${fmtCount(d.plan.smsPlanned)} on SMS, ${fmtCount(d.plan.waPlanned)} on WhatsApp` : undefined);
  add('First message sent', t.firstSendAt);
  add('Latest message sent', t.lastSendAt);
  add('Every candidate reached', t.completedAt, t.withinWindow === null ? undefined : t.withinWindow ? 'inside the delivery window' : 'later than the delivery window');
  return (
    <Panel title="Clock times" dense>
      {rows.length ? <KV items={rows} table /> : <p className="muted" style={{ margin: 0 }}>Times appear once the revision is published.</p>}
      {windowEnd ? (
        <p className="muted small" style={{ margin: '12px 0 0' }}>
          Delivery window: {fmtDur(t.windowMs / 1000)}, closing {fmtLong(windowEnd)}.{t.elapsedMs !== null ? ` ${d.phase === 'COMPLETE' ? 'Took' : 'Running for'} ${fmtDur(t.elapsedMs / 1000)}.` : ''}
        </p>
      ) : null}
    </Panel>
  );
}

/* ---------------------------------------------------------------- the candidates who are not reached yet */

function Unreached({ d }: { d: Detail }) {
  const ex = useExamPath();
  const [open, setOpen] = useState(false);
  const base = ex(`/notifications/campaigns/${encodeURIComponent(d.id)}/unreached`);
  const list = useCursorList<Unreached, string>(
    async (cursor, signal) => {
      const r = await api<{ unreached: Unreached[]; nextCursor: string | null }>(`${base}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal });
      return { items: asArray<Unreached>(r, 'unreached'), next: r?.nextCursor ?? null };
    },
    [d.id, d.pending > 0],
    { enabled: open && !!base },
  );
  const columns: Array<Col<Unreached>> = [
    { key: 'plan', header: 'Planned on', nowrap: true, sort: (u) => u.plannedChannel, csv: (u) => u.plannedChannel, cell: (u) => CHANNEL_WORD[u.plannedChannel] ?? u.plannedChannel },
    { key: 'tried', header: 'Tried so far', csv: (u) => u.channels.map((c) => `${c.channel}:${c.state}`).join(' > '), cell: (u) => <Tried u={u} /> },
    { key: 'since', header: 'Waiting since', nowrap: true, sort: (u) => u.createdAt, csv: (u) => u.createdAt, cell: (u) => <When at={u.createdAt} /> },
    { key: 'cand', header: 'Candidate', csvOnly: true, csvHeader: 'Candidate id', csv: (u) => u.candidateId },
    { key: 'n', header: 'Notification', csvOnly: true, csvHeader: 'Notification id', csv: (u) => u.notificationId },
  ];
  return (
    <Panel
      title="Candidates not reached yet"
      dense
      actions={
        d.phase === 'COLLECTING' || d.pending === 0 ? null : (
          <Btn size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide the list' : `Show the ${fmtCount(d.pending)}`}
          </Btn>
        )
      }
    >
      <div className="stack-sm">
        <p style={{ margin: 0 }}>
          {d.phase === 'COLLECTING' ? (
            'Nobody is waiting yet: nothing is sent before the revision is published.'
          ) : d.pending === 0 ? (
            <>
              <b>Everyone reached.</b> Every candidate has a delivery receipt or an in-app record.
            </>
          ) : (
            <>
              <b>{fmtCount(d.pending)}</b> candidates have no receipt yet. They are not forgotten: each moves to the next channel when its time-out passes, and the in-app inbox is the last step.
            </>
          )}
        </p>
        <CandidateLookup d={d} />
        {open && d.pending > 0 ? (
          <DataTable<Unreached>
            label="Candidates not reached yet"
            rows={list.rows}
            columns={columns}
            rowKey={(u) => u.notificationId}
            error={list.error}
            onRetry={() => void list.reload()}
            service={serviceLabel('notifications')}
            refreshing={list.refreshing}
            pageSize={20}
            csv="not-reached"
            more={{ hasMore: list.hasMore, loading: list.loadingMore, error: list.moreError, onMore: () => void list.loadMore() }}
            emptyTitle="Everyone has been reached"
          />
        ) : null}
      </div>
    </Panel>
  );
}

function Tried({ u }: { u: Unreached }) {
  if (!u.channels.length) return <span className="muted">not attempted yet</span>;
  return (
    <span className="camp-tried">
      {u.channels.map((c, i) => (
        <span key={c.channel}>
          {i > 0 ? <span className="muted">then </span> : null}{CHANNEL_WORD[c.channel] ?? c.channel}: <i>{DELIVERY_WORD[c.state] ?? 'in progress'}</i>
          {c.attempts > 1 ? ` (${c.attempts} attempts)` : ''}
        </span>
      ))}
    </span>
  );
}

/** a roll number looks like SG26000123; a candidate reference is a long mix of hexadecimal digits and hyphens */
const ROLL_LIKE = /^[A-Za-z]{2,}\d{4,}$/;

/** the staff API lists deliveries for candidates not reached yet; a candidate who was reached has nothing left to look up here */
function CandidateLookup({ d }: { d: Detail }) {
  const ex = useExamPath();
  const hintId = useId();
  const [v, setV] = useState('');
  const [state, setState] = useState<{ kind: 'idle' } | { kind: 'busy'; scanned: number } | { kind: 'found'; u: Unreached } | { kind: 'none'; scanned: number; all: boolean } | { kind: 'note'; text: string } | { kind: 'error'; e: unknown }>({ kind: 'idle' });
  const typed = v.trim();
  const search = async () => {
    const base = ex(`/notifications/campaigns/${encodeURIComponent(d.id)}/unreached`);
    if (!base || !typed) return;
    if (d.phase === 'COLLECTING') return setState({ kind: 'note', text: 'Nothing has been sent yet: messages go out only once the revision is published.' });
    let want = typed.toLowerCase();
    setState({ kind: 'busy', scanned: 0 });
    try {
      if (ROLL_LIKE.test(typed)) {
        // the helpdesk (and an administrator) can turn a roll number into the candidate; other roles paste a reference
        try {
          const t = await api<{ candidate?: { candidateId?: string } }>(ex(`/timeline/${encodeURIComponent(typed.toUpperCase())}?limit=1`) ?? '');
          if (!t?.candidate?.candidateId) return setState({ kind: 'note', text: 'No candidate holds that roll number.' });
          want = t.candidate.candidateId.toLowerCase();
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) return setState({ kind: 'note', text: 'No candidate holds that roll number. Check the digits with the caller.' });
          if (e instanceof ApiError && e.status === 403) return setState({ kind: 'note', text: 'Your role cannot look a candidate up by roll number. Ask the helpdesk, or paste a candidate reference copied from another desk.' });
          throw e;
        }
      }
      let cursor: string | null = null;
      let scanned = 0;
      for (let page = 0; page < 20; page++) {
        const r: { unreached: Unreached[]; nextCursor: string | null } = await api(`${base}?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        const rows = asArray<Unreached>(r, 'unreached');
        scanned += rows.length;
        const hit = rows.find((u) => u.candidateId.toLowerCase() === want || u.notificationId.toLowerCase() === want || u.candidateId.toLowerCase().startsWith(want));
        if (hit) return setState({ kind: 'found', u: hit });
        cursor = r.nextCursor;
        setState({ kind: 'busy', scanned });
        if (!cursor) return setState({ kind: 'none', scanned, all: true });
      }
      setState({ kind: 'none', scanned, all: false });
    } catch (e) {
      setState({ kind: 'error', e });
    }
  };
  return (
    <div className="camp-find">
      <form
        className="camp-find-form"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <Field label="Look up one candidate">{(id) => <input id={id} className="mono" value={v} onChange={(e) => setV(e.target.value)} placeholder="roll number" spellCheck={false} aria-describedby={hintId} />}</Field>
        <Btn type="submit" variant="outline" disabled={!typed || state.kind === 'busy'}>
          Find
        </Btn>
      </form>
      <p id={hintId} className="muted small camp-find-hint">A roll number, for example SG26000123. A role that cannot look up roll numbers pastes a candidate reference copied from another desk.</p>
      <div aria-live="polite">
        {state.kind === 'busy' ? <p className="muted small">Looking through the candidates not reached yet… {fmtCount(state.scanned)} read.</p> : null}
        {state.kind === 'found' ? (
          <div className="camp-found">
            <b>Not reached yet.</b> Planned on {CHANNEL_WORD[state.u.plannedChannel] ?? state.u.plannedChannel}; so far: <Tried u={state.u} />. The next channel is tried automatically when the time-out passes.
          </div>
        ) : null}
        {state.kind === 'note' ? <p className="muted small">{state.text}</p> : null}
        {state.kind === 'none' ? (
          <p className="muted small">
            {state.all ? <>Not among the {fmtCount(state.scanned)} candidates still waiting: this candidate was reached (their messages are in their own inbox) or is not part of this campaign.</> : <>Not found among the first {fmtCount(state.scanned)} candidates still waiting; the list is longer, so narrow the search.</>}
          </p>
        ) : null}
        {state.kind === 'error' ? <PanelError error={state.e} service={serviceLabel('notifications')} /> : null}
      </div>
    </div>
  );
}

/* ================================================================== alerts */

function AlertsPanel() {
  const ex = useExamPath();
  const toast = useToast();
  const { run: confirm } = useConfirmed();
  const canAck = useCan('controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert');
  const [filter, setFilter] = useState<'all' | 'open' | 'acked'>('open');
  const [detail, setDetail] = useState<Alert_ | null>(null);
  const q = useApi<{ alerts: Alert_[] }>(ex(`/notifications/alerts?state=${filter}&limit=200`), { pollMs: 10_000 });
  const rows = q.data ? asArray<Alert_>(q.data, 'alerts') : undefined;
  const ack = (a: Alert_) =>
    confirm(
      {
        title: 'Acknowledge this alert?',
        confirmLabel: 'Acknowledge',
        body: <Consequences items={['Your name and the time are recorded against the alert.', 'It leaves the open list; it stays in the history and can be read at any time.']} />,
      },
      async () => api<{ acked: boolean }>(ex(`/notifications/alerts/${encodeURIComponent(a.id)}/ack`) ?? '', { method: 'POST', body: {} }),
      { errorPrefix: 'Could not acknowledge' },
    ).then((r) => {
      if (r.ok) {
        toast.ok('Alert acknowledged');
        void q.reload();
      }
    });
  const columns: Array<Col<Alert_>> = [
    { key: 'sev', header: 'Importance', nowrap: true, sort: (a) => ({ critical: 0, warning: 1, info: 2 })[a.severity], csv: (a) => a.severity, cell: (a) => <StatusTag status={SEVERITY_WORD[a.severity]} tone={a.severity === 'critical' ? 'bad' : a.severity === 'warning' ? 'warn' : 'info'} /> },
    { key: 'at', header: 'Raised', nowrap: true, sort: (a) => a.createdAt, csv: (a) => a.createdAt, cell: (a) => <When at={a.createdAt} /> },
    { key: 'svc', header: 'From', nowrap: true, hide: 'md', sort: (a) => serviceLabel(a.service), csv: (a) => a.service, cell: (a) => serviceLabel(a.service) },
    { key: 'sub', header: 'What', csv: (a) => `${a.kind}: ${a.subject}: ${a.message}`, cell: (a) => (<span><b>{alertLabel(a.kind)}</b><br /><span className="muted small camp-clip" title={plainText(a.message)}>{plainText(a.message)}</span></span>) },
    { key: 'st', header: 'State', nowrap: true, sort: (a) => (a.ackedBy ? 1 : 0), csv: (a) => (a.ackedBy ? 'acknowledged' : 'open'), cell: (a) => (a.ackedBy ? <StatusTag status="Acknowledged" /> : <span><StatusTag status="Open" /> <span className="muted small"><Age since={a.createdAt} prefix="" /></span></span>) },
  ];
  return (
    <Panel title="Alerts" dense>
      <DataTable<Alert_>
        label="Operator alerts, newest first"
        rows={rows}
        columns={columns}
        rowKey={(a) => a.id}
        error={q.error}
        onRetry={() => void q.reload()}
        service={serviceLabel('notifications')}
        refreshing={q.refreshing}
        pageSize={10}
        csv="alerts"
        initialSort={{ key: 'at', dir: 'desc' }}
        onRowClick={setDetail}
        filters={
          <FilterField label="Show">
            {(id) => (
              <select id={id} value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
                <option value="open">Open alerts</option>
                <option value="acked">Acknowledged</option>
                <option value="all">All</option>
              </select>
            )}
          </FilterField>
        }
        rowActions={(a) =>
          !a.ackedBy ? (
            <Btn size="sm" variant="outline" disabled={!canAck} onClick={() => void ack(a)} title={canAck ? 'Acknowledge this alert' : 'Your role cannot acknowledge alerts'}>
              Acknowledge…
            </Btn>
          ) : null
        }
        emptyTitle={filter === 'open' ? 'No open alert' : 'No alert'}
        empty={<Empty title={filter === 'open' ? 'No open alert' : 'No alert'}>An alert appears when something needs a person: a payment in dispute, a card that cannot be produced, applicants with no seat. Urgent ones also send an SMS to the on-call contact.</Empty>}
      />
      <TableLegend items={[{ term: 'Urgent', means: 'also sent by SMS to the on-call contact, once' }, { term: 'Acknowledged', means: 'a person has seen it; their name and the time are recorded' }]} />
      <AuditDrawer
        open={!!detail}
        onClose={() => setDetail(null)}
        title={detail ? alertLabel(detail.kind) : ''}
        lede={detail ? <>From {serviceLabel(detail.service)}</> : undefined}
        data={detail ?? undefined}
        dataLabel="The alert as stored"
        facts={
          detail
            ? [
                ['Importance', <StatusTag key="s" status={SEVERITY_WORD[detail.severity]} tone={detail.severity === 'critical' ? 'bad' : detail.severity === 'warning' ? 'warn' : 'info'} />],
                ['Raised', <When key="r" at={detail.createdAt} long inline />],
                ['What happened', plainText(detail.message)],
                ['State', detail.ackedBy ? <span key="a">Acknowledged <When at={detail.ackedAt} inline /></span> : <span key="o">Open for <Age since={detail.createdAt} prefix="" /></span>],
                ...(detail.smsNotificationId ? ([['On-call SMS', 'sent once to the on-call contact']] as Array<[ReactNode, ReactNode]>) : []),
              ]
            : undefined
        }
      />
    </Panel>
  );
}

const SEVERITY_WORD: Record<Alert_['severity'], string> = { critical: 'Urgent', warning: 'Needs attention', info: 'For information' };

/* ================================================================== create or configure a campaign */

function NewCampaign({ open, onClose, existing, onDone }: { open: boolean; onClose: () => void; existing: Detail[]; onDone: (n: { title: string; text: ReactNode; traceId?: string }) => void }) {
  const ex = useExamPath();
  const toast = useToast();
  const [f, setF] = useState({ revision: '', kind: '', windowSeconds: '', smsRate: '', waRate: '', smsTimeout: '', waTimeout: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setF({ revision: String(Math.max(0, ...existing.map((c) => c.revision)) + 1), kind: '', windowSeconds: '', smsRate: '', waRate: '', smsTimeout: '', waTimeout: '' });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((p) => ({ ...p, [k]: e.target.value }));
  const rev = Number(f.revision);
  const was = existing.find((c) => c.revision === rev);
  const optional = (s: string): number | undefined => (s.trim() === '' ? undefined : Number(s));
  const submit = async () => {
    const p = ex('/notifications/campaigns');
    if (!p || !Number.isInteger(rev) || rev < 1) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = { revision: rev };
      if (f.kind) body.kind = f.kind;
      const w = optional(f.windowSeconds);
      if (w !== undefined) body.windowSeconds = w;
      for (const [k, key] of [['smsRate', 'smsRatePerSec'], ['waRate', 'waRatePerSec'], ['smsTimeout', 'smsReceiptTimeoutSec'], ['waTimeout', 'waReceiptTimeoutSec']] as const) {
        const n = optional(f[k]);
        if (n !== undefined) body[key] = n;
      }
      const r = await apiFull<{ created: boolean; campaign: { id: string; revision: number } }>(p, { method: 'POST', body });
      onDone({ title: r.data.created ? `Campaign for revision ${rev} created` : `Campaign for revision ${rev} updated`, text: 'It does not send by itself: nothing is sent until the revision is published. Window and rates only take effect before planning; receipt time-outs apply at once.', traceId: r.traceId });
      onClose();
    } catch (e) {
      toast.error(e, 'Could not save the campaign');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New campaign"
      actions={
        <>
          <Btn variant="ghost" onClick={onClose}>
            Cancel
          </Btn>
          <Btn busy={busy} disabled={!Number.isInteger(rev) || rev < 1} onClick={() => void submit()}>
            {was ? 'Update campaign' : 'Create campaign'}
          </Btn>
        </>
      }
    >
      <div className="stack">
        <Alert tone="info" title="It never sends by itself">
          This sets up the campaign of a result revision, or changes one that exists. Nothing is sent until that revision is published; a revision that was never announced stays invisible and nobody is told.
        </Alert>
        <div className="fgrid">
          <Field label="Result revision" required hint={was ? `Revision ${rev} already has a campaign: this updates it.` : undefined}>
            <input type="number" min={1} value={f.revision} onChange={set('revision')} />
          </Field>
          <Field label="Who is told" hint="Leave on automatic: revision 1 tells everybody, later ones only candidates whose outcome changed.">
            {(id) => (
              <select id={id} value={f.kind} onChange={set('kind')}>
                <option value="">Decided at publication</option>
                <option value="RESULT">Everybody (result)</option>
                <option value="RESULT_REVISED">Only candidates whose outcome changed</option>
              </select>
            )}
          </Field>
          <Field label="Delivery window (seconds)" hint="Default 1,800. The plan splits SMS and WhatsApp to finish inside it.">
            <input type="number" min={1} value={f.windowSeconds} onChange={set('windowSeconds')} placeholder="1800" />
          </Field>
          <Field label="SMS vendor cap (a second)" hint="Default 100.">
            <input type="number" min={1} value={f.smsRate} onChange={set('smsRate')} placeholder="100" />
          </Field>
          <Field label="WhatsApp cap (a second)" hint="Default 500.">
            <input type="number" min={1} value={f.waRate} onChange={set('waRate')} placeholder="500" />
          </Field>
          <Field label="SMS receipt time-out (s)" hint="No receipt after this long: try WhatsApp. Default 120.">
            <input type="number" min={1} value={f.smsTimeout} onChange={set('smsTimeout')} placeholder="120" />
          </Field>
          <Field label="WhatsApp receipt time-out (s)" hint="No receipt after this long: in-app inbox. Default 600.">
            <input type="number" min={1} value={f.waTimeout} onChange={set('waTimeout')} placeholder="600" />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}



export default function Campaigns() {
  return (
    <ExamGate>
      <CampaignsDesk />
    </ExamGate>
  );
}
