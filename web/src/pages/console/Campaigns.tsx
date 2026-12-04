import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, apiFull } from '../../lib/api';
import { useExamPath } from '../../lib/exam';
import { asArray, num } from '../../lib/extract';
import { fmtCount, fmtDur, fmtPct } from '../../lib/format';
import { useApi, useDocTitle, useQuery } from '../../lib/hooks';
import { useToast } from '../../lib/toast';
import { Alert, Btn, Empty, Field, KV, Meter, Panel, Timeline } from '../../ui/comp';
import type { TimelineItem } from '../../ui/comp';
import { Dialog } from '../../ui/dialog';
import { Icon } from '../../ui/Icon';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, AuditDrawer, Age, Consequences, DataTable, FilterField, KpiRow, PanelError, ResultNote, SegBar, ShortId, StatusTag, TableLegend, When, fmtLong, rupees, rupeesShort, useCan, useConfirmed, useCursorList } from './kit';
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
  PLANNING: { label: 'Planning', tone: 'warn' },
  SENDING: { label: 'Sending', tone: 'warn' },
  COMPLETE: { label: 'Complete', tone: 'ok' },
  WITHDRAWN: { label: 'Withdrawn', tone: 'bad' },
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
        lede="Every notification is sent at most once on each channel. A candidate not reached on SMS is tried on WhatsApp, and last of all placed in the in-app inbox, which always succeeds. Nobody is told twice on the same channel."
        actions={
          canRun ? (
            <Btn icon="plus" onClick={() => setCreate(true)}>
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

      <Ladder d={cur} />

      <Panel title="Campaigns" icon="megaphone" dense actions={q.updatedAt ? <span className="kit-updated">{q.refreshing ? 'updating…' : 'updated just now'}</span> : null}>
        <CampaignList camps={camps} error={q.error} refreshing={q.refreshing} onRetry={() => void q.reload()} sel={sel} onSel={setSel} />
      </Panel>

      {cur ? (
        <CampaignDetail
          key={cur.id}
          d={cur}
          canRun={canRun}
          onNote={setNote}
          onChanged={() => void q.reload()}
        />
      ) : camps && camps.length === 0 ? (
        <Empty icon="megaphone" title="No campaign yet">
          A campaign appears when a result revision is staged and then published; it starts as soon as the revision goes live. {canRun ? 'You can also create one in advance with “New campaign”.' : ''}
        </Empty>
      ) : null}

      <AlertsPanel />
      <NewCampaign open={create} onClose={() => setCreate(false)} existing={camps ?? []} onDone={(n) => { setNote(n); void q.reload(); }} />
    </div>
  );
}

/* ================================================================== the ladder: at most once per channel */

function Ladder({ d }: { d: Detail | null }) {
  const sms = d?.params.smsReceiptTimeoutSec ?? 120;
  const wa = d?.params.waReceiptTimeoutSec ?? 600;
  const by = d?.reachedByChannel ?? {};
  return (
    <Panel title="How a message reaches a candidate" icon="send" dense>
      <ol className="camp-ladder">
        <li>
          <span className="step">1</span>
          <div>
            <b>SMS</b>
            <span className="muted small">sent once; 100 a second at most, and about 2% are dropped without a word</span>
            {d ? <span className="reach">{fmtCount(by.SMS ?? 0)} reached</span> : null}
          </div>
        </li>
        <li className="arrow" aria-hidden="true">
          <Icon name="arrow-right" size={18} />
          <span>no receipt in {fmtDur(sms)}</span>
        </li>
        <li>
          <span className="step">2</span>
          <div>
            <b>WhatsApp</b>
            <span className="muted small">sent once; more reliable, costs more, receipts arrive late</span>
            {d ? <span className="reach">{fmtCount(by.WHATSAPP ?? 0)} reached</span> : null}
          </div>
        </li>
        <li className="arrow" aria-hidden="true">
          <Icon name="arrow-right" size={18} />
          <span>no receipt in {fmtDur(wa)}</span>
        </li>
        <li>
          <span className="step">3</span>
          <div>
            <b>In-app inbox</b>
            <span className="muted small">always succeeds; the guaranteed last step</span>
            {d ? <span className="reach">{fmtCount(by.INAPP ?? 0)} placed</span> : null}
          </div>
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
    { key: 'kind', header: 'For', nowrap: true, hide: 'md', sort: (c) => c.kind, csv: (c) => c.kind, cell: (c) => (c.kind ? (KIND_WORD[c.kind] ?? c.kind) : '—') },
    { key: 'state', header: 'State', nowrap: true, sort: (c) => c.phase, csv: (c) => c.phase, cell: (c) => <StatusTag status={PHASE[c.phase].label} tone={PHASE[c.phase].tone} /> },
    { key: 'targets', header: 'Candidates', align: 'right', nowrap: true, sort: (c) => c.targets.total, csv: (c) => c.targets.total, cell: (c) => <span className="num">{fmtCount(c.targets.total)}</span> },
    { key: 'sms', header: 'On SMS', align: 'right', nowrap: true, hide: 'lg', sort: (c) => c.plannedByChannel.SMS, csv: (c) => c.plannedByChannel.SMS, cell: (c) => <span className="num">{fmtCount(c.plannedByChannel.SMS)}</span> },
    { key: 'wa', header: 'On WhatsApp', align: 'right', nowrap: true, hide: 'lg', sort: (c) => c.plannedByChannel.WHATSAPP, csv: (c) => c.plannedByChannel.WHATSAPP, cell: (c) => <span className="num">{fmtCount(c.plannedByChannel.WHATSAPP)}</span> },
    {
      key: 'prog',
      header: 'Reached',
      width: 170,
      nowrap: true,
      sort: (c) => (c.targets.total ? c.reached / c.targets.total : 0),
      csv: (c) => c.reached,
      cell: (c) => (
        <span className="camp-prog">
          <Meter value={c.targets.total ? c.reached / c.targets.total : 0} tone={c.phase === 'COMPLETE' ? 'ok' : undefined} label={`Revision ${c.revision}: reached`} />
          <span className="num">{fmtPct(c.targets.total ? c.reached / c.targets.total : 0, 1)}</span>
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
        service="Notifications"
        refreshing={refreshing}
        pageSize={10}
        csv="campaigns"
        onRowClick={(c) => onSel(c.id)}
        selectedKey={sel}
        initialSort={{ key: 'rev', dir: 'desc' }}
        emptyTitle="No campaign yet"
        empty={<Empty icon="megaphone" title="No campaign yet">A campaign starts when a result revision is published.</Empty>}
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

function CampaignDetail({ d, canRun, onNote, onChanged }: { d: Detail; canRun: boolean; onNote: (n: { title: string; text: ReactNode; traceId?: string }) => void; onChanged: () => void }) {
  const ex = useExamPath();
  const { run: confirm, busy } = useConfirmed();
  const done = d.phase === 'COMPLETE';
  const kpis: KpiItem[] = [
    { key: 't', label: 'Candidates', value: fmtCount(d.targets.total), sub: d.phase === 'COLLECTING' ? `${fmtCount(d.rows.seen)} result rows received so far` : `${fmtCount(d.targets.planned)} planned` },
    { key: 'r', label: 'Reached', value: fmtCount(d.reached), tone: done ? 'ok' : undefined, sub: d.targets.total ? `${fmtPct(d.reached / d.targets.total, 1)} of candidates` : '—' },
    { key: 'p', label: 'Not reached yet', value: fmtCount(d.pending), tone: d.pending > 0 && done ? 'bad' : d.pending > 0 ? 'sun' : 'ok', sub: done ? (d.pending > 0 ? 'must be zero when complete' : 'everyone reached') : 'still inside the ladder' },
    { key: 'f', label: 'Fallbacks used', value: fmtCount(d.fallbacks), sub: 'needed a second channel' },
    { key: 'e', label: 'Estimated cost', value: rupeesShort(d.cost.estimatedPaise), title: rupees(d.cost.estimatedPaise), sub: d.cost.estimatedPaise !== null ? `${rupees(d.cost.estimatedPaise)} for the plan` : 'known once planned' },
    { key: 'a', label: 'Cost so far', value: rupeesShort(d.cost.actualPaise), title: rupees(d.cost.actualPaise), sub: `${rupees(d.cost.actualPaise)}: SMS ${rupees(d.cost.actualByChannelPaise.SMS)}, WhatsApp ${rupees(d.cost.actualByChannelPaise.WHATSAPP)}` },
  ];

  const reconcile = () =>
    confirm(
      {
        title: 'Run the receipt reconciler now?',
        confirmLabel: 'Reconcile now',
        body: (
          <Consequences
            lead="This does what the background loop does every second, immediately."
            items={[
              'Deliveries with no receipt past their time-out move to the next channel (SMS to WhatsApp, WhatsApp to the in-app inbox). A channel already used is never used again.',
              'If every candidate is now reached, the campaign is completed (once).',
              'It is safe to repeat.',
            ]}
          />
        ),
      },
      async () => apiFull<{ report: { timedOut?: number; escalatedWhatsapp?: number; escalatedInapp?: number; completed?: unknown[] }; requeued: number; campaign: { state: string } }>(ex(`/notifications/campaigns/${encodeURIComponent(d.id)}/reconcile`) ?? '', { method: 'POST', body: { sweep: false, requeueUnsent: false } }),
      { errorPrefix: 'Reconcile failed' },
    ).then((r) => {
      if (!r.ok) return;
      const rep = r.value.data.report ?? {};
      onNote({
        title: 'Reconciler ran',
        text: `${fmtCount(num(rep.timedOut) ?? 0)} deliveries passed their time-out: ${fmtCount(num(rep.escalatedWhatsapp) ?? 0)} moved to WhatsApp and ${fmtCount(num(rep.escalatedInapp) ?? 0)} to the in-app inbox. The campaign is ${r.value.data.campaign?.state === 'COMPLETE' ? 'complete' : 'still running'}.`,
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
          <Btn variant="outline" icon="refresh" busy={busy} onClick={() => void reconcile()} disabled={d.phase === 'COLLECTING'} title={d.phase === 'COLLECTING' ? 'Nothing is sent before the revision is published' : 'Run the receipt reconciler now'}>
            Reconcile now…
          </Btn>
        ) : null}
      </div>
      <KpiRow items={kpis} />
      <div className="camp-two">
        <Capacity d={d} />
        <ClockTimes d={d} />
      </div>
      <Channels d={d} />
      <Unreached d={d} />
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
          <div className="table-wrap">
            <table className="dt dense">
              <caption className="sr-only">Cost and time of the options considered</caption>
              <thead>
                <tr>
                  <th>Option</th>
                  <th className="r">Time</th>
                  <th className="r">Cost</th>
                  <th>Fits the window</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Everything on SMS</td>
                  <td className="r">{fmtDur(p.allSmsSeconds)}</td>
                  <td className="r">{rupees(p.cost.allSmsPaise)}</td>
                  <td>{p.allSmsSeconds <= p.windowSeconds ? 'yes' : 'no'}</td>
                </tr>
                <tr className="hl">
                  <td>
                    <b>This plan</b>: split by capacity
                  </td>
                  <td className="r">{fmtDur(p.finishSeconds)}</td>
                  <td className="r">{rupees(p.cost.totalPaise)}</td>
                  <td>{p.feasible ? 'yes' : 'no'}</td>
                </tr>
                <tr>
                  <td>Everything on WhatsApp</td>
                  <td className="r">{fmtDur(Math.ceil(p.targets / p.waRatePerSec))}</td>
                  <td className="r">{rupees(p.cost.allWaPaise)}</td>
                  <td>{Math.ceil(p.targets / p.waRatePerSec) <= p.windowSeconds ? 'yes' : 'no'}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="muted small" style={{ margin: 0 }}>
            Prices: SMS {rupees(d.cost.pricePaise.SMS)}, WhatsApp {rupees(d.cost.pricePaise.WHATSAPP)} a message. The split costs {rupees(p.cost.totalPaise - p.cost.allSmsPaise)} more than SMS alone but is the cheapest way to keep the window; it is {rupees(p.cost.savingVsAllWaPaise)} cheaper than WhatsApp alone.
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
    <Panel title="Capacity: SMS first, then WhatsApp" icon="sliders" dense>
      <div className="stack-sm">{rows}</div>
    </Panel>
  );
}

function Channels({ d }: { d: Detail }) {
  const ch = (c: string) => d.actual[c];
  const parts = [
    { key: 'sms', label: 'SMS', value: d.reachedByChannel.SMS ?? 0, tone: 'info' as const },
    { key: 'wa', label: 'WhatsApp', value: d.reachedByChannel.WHATSAPP ?? 0, tone: 'ok' as const },
    { key: 'app', label: 'In-app inbox', value: d.reachedByChannel.INAPP ?? 0, tone: 'mute' as const },
    { key: 'not', label: 'Not reached yet', value: d.pending, tone: 'warn' as const },
  ];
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
    <Panel title="By channel" icon="radio" dense>
      <div className="stack-sm">
        <SegBar label="Where the candidates were reached" parts={parts} total={Math.max(d.targets.total, 1)} />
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
        <TableLegend
          items={[
            { term: 'Accepted', means: 'the vendor said yes (202); only these are billed' },
            { term: 'Awaiting receipt', means: 'sent, no receipt yet' },
            { term: 'Moved on', means: 'no receipt before the time-out, or the vendor reported a failure: the candidate went to the next channel' },
            { term: 'Refused', means: 'the vendor said no before accepting (rate limit or outage); retried, nothing was sent' },
          ]}
        />
      </div>
    </Panel>
  );
}

function ClockTimes({ d }: { d: Detail }) {
  const t = d.durations;
  const windowEnd = t.publishedAt ? new Date(Date.parse(t.publishedAt) + t.windowMs).toISOString() : null;
  const items: TimelineItem[] = [];
  const add = (when: string | null, what: string, more?: string, state: TimelineItem['state'] = 'done') => {
    if (when) items.push({ when: fmtLong(when, true), what, more, state });
  };
  add(t.publishedAt, 'Result published', 'The campaign could only start now: rows alone are invisible and nothing is sent before this.');
  add(t.planningDoneAt, 'Plan made', d.plan ? `${fmtCount(d.plan.smsPlanned)} on SMS, ${fmtCount(d.plan.waPlanned)} on WhatsApp.` : undefined);
  add(t.firstSendAt, 'First message sent');
  add(t.lastSendAt, d.phase === 'COMPLETE' ? 'Last primary message sent' : 'Latest message sent', undefined, d.phase === 'COMPLETE' ? 'done' : 'now');
  add(t.completedAt, 'Every candidate reached', t.withinWindow === null ? undefined : t.withinWindow ? 'Inside the delivery window.' : 'Later than the delivery window.');
  return (
    <Panel title="Clock times" icon="clock" dense>
      {items.length ? <Timeline items={items} /> : <p className="muted" style={{ margin: 0 }}>Times appear once the revision is published.</p>}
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
    { key: 'cand', header: 'Candidate', csvHeader: 'Candidate id', csv: (u) => u.candidateId, cell: (u) => <ShortId id={u.candidateId} n={10} label="candidate id" /> },
    { key: 'n', header: 'Notification', hide: 'md', csv: (u) => u.notificationId, cell: (u) => <ShortId id={u.notificationId} label="notification id" /> },
    { key: 'plan', header: 'Planned on', nowrap: true, sort: (u) => u.plannedChannel, csv: (u) => u.plannedChannel, cell: (u) => CHANNEL_WORD[u.plannedChannel] ?? u.plannedChannel },
    { key: 'tried', header: 'Tried so far', csv: (u) => u.channels.map((c) => `${c.channel}:${c.state}`).join(' > '), cell: (u) => <Tried u={u} /> },
  ];
  return (
    <Panel
      title="Candidates not reached yet"
      icon="users"
      dense
      actions={
        d.phase === 'COLLECTING' || d.pending === 0 ? null : (
          <Btn size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide list' : `Show ${fmtCount(d.pending)}`}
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
              <StatusTag status="Everyone reached" tone="ok" /> Every candidate has a delivery receipt or an in-app record.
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
            service="Notifications"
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
          {i > 0 ? <Icon name="arrow-right" size={12} /> : null} {CHANNEL_WORD[c.channel] ?? c.channel}: <i>{DELIVERY_WORD[c.state] ?? c.state.toLowerCase()}</i>
          {c.attempts > 1 ? ` (${c.attempts} attempts)` : ''}
        </span>
      ))}
    </span>
  );
}

/** the staff API lists deliveries for candidates not reached yet; a candidate who was reached has nothing left to look up here */
function CandidateLookup({ d }: { d: Detail }) {
  const ex = useExamPath();
  const [v, setV] = useState('');
  const [state, setState] = useState<{ kind: 'idle' } | { kind: 'busy'; scanned: number } | { kind: 'found'; u: Unreached } | { kind: 'none'; scanned: number; all: boolean } | { kind: 'error'; e: unknown }>({ kind: 'idle' });
  const key = v.trim().toLowerCase();
  const search = async () => {
    const base = ex(`/notifications/campaigns/${encodeURIComponent(d.id)}/unreached`);
    if (!base || !key) return;
    let cursor: string | null = null;
    let scanned = 0;
    setState({ kind: 'busy', scanned: 0 });
    try {
      for (let page = 0; page < 20; page++) {
        const r: { unreached: Unreached[]; nextCursor: string | null } = await api(`${base}?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        const rows = asArray<Unreached>(r, 'unreached');
        scanned += rows.length;
        const hit = rows.find((u) => u.candidateId.toLowerCase() === key || u.notificationId.toLowerCase() === key || u.candidateId.toLowerCase().startsWith(key));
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
        <Field label="Look up one candidate" hint="A candidate id (or the first characters of it), or a notification id.">
          {(id) => <input id={id} className="mono" value={v} onChange={(e) => setV(e.target.value)} placeholder="candidate id" spellCheck={false} />}
        </Field>
        <Btn type="submit" variant="outline" icon="search" disabled={!key || state.kind === 'busy'}>
          Find
        </Btn>
      </form>
      <div aria-live="polite">
        {state.kind === 'busy' ? <p className="muted small">Looking through the candidates not reached yet… {fmtCount(state.scanned)} read.</p> : null}
        {state.kind === 'found' ? (
          <div className="camp-found">
            <b>Not reached yet.</b> Planned on {CHANNEL_WORD[state.u.plannedChannel] ?? state.u.plannedChannel}; so far: <Tried u={state.u} />. The next channel is tried automatically when the time-out passes.
          </div>
        ) : null}
        {state.kind === 'none' ? (
          <p className="muted small">
            {state.all ? <>Not among the {fmtCount(state.scanned)} candidates still waiting: this candidate was reached (their messages are in their own inbox) or is not part of this campaign.</> : <>Not found among the first {fmtCount(state.scanned)} candidates still waiting; the list is longer, so narrow the search with more of the id.</>}
          </p>
        ) : null}
        {state.kind === 'error' ? <PanelError error={state.e} service="Notifications" /> : null}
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
    { key: 'sev', header: 'Severity', nowrap: true, sort: (a) => ({ critical: 0, warning: 1, info: 2 })[a.severity], csv: (a) => a.severity, cell: (a) => <StatusTag status={a.severity === 'critical' ? 'Critical' : a.severity === 'warning' ? 'Warning' : 'Info'} tone={a.severity === 'critical' ? 'bad' : a.severity === 'warning' ? 'warn' : 'info'} /> },
    { key: 'at', header: 'Raised', nowrap: true, sort: (a) => a.createdAt, csv: (a) => a.createdAt, cell: (a) => <When at={a.createdAt} /> },
    { key: 'svc', header: 'Service', nowrap: true, hide: 'md', sort: (a) => a.service, csv: (a) => a.service, cell: (a) => a.service },
    { key: 'sub', header: 'What', csv: (a) => `${a.subject}: ${a.message}`, cell: (a) => (<span><b>{a.subject}</b><br /><span className="muted small camp-clip">{a.message}</span></span>) },
    { key: 'st', header: 'State', nowrap: true, sort: (a) => (a.ackedBy ? 1 : 0), csv: (a) => (a.ackedBy ? 'acknowledged' : 'open'), cell: (a) => (a.ackedBy ? <span><StatusTag status="Acknowledged" tone="ok" /> <span className="muted small"><ShortId id={a.ackedBy} n={6} label="user id" /></span></span> : <span><StatusTag status="Open" tone="warn" /> <span className="muted small"><Age since={a.createdAt} prefix="" /></span></span>) },
  ];
  return (
    <Panel title="Alerts" icon="bell" dense>
      <DataTable<Alert_>
        label="Operator alerts, newest first"
        rows={rows}
        columns={columns}
        rowKey={(a) => a.id}
        error={q.error}
        onRetry={() => void q.reload()}
        service="Notifications"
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
        empty={<Empty icon="bell" title={filter === 'open' ? 'No open alert' : 'No alert'}>Services raise an alert when something needs a person: a payment in dispute, a card that cannot be generated, applicants with no seat. Critical ones also send an SMS to the on-call contact.</Empty>}
      />
      <TableLegend items={[{ term: 'Critical', means: 'also sent by SMS to the on-call contact, once' }, { term: 'Acknowledged', means: 'a person has seen it; your name and the time are recorded' }]} />
      <AuditDrawer
        open={!!detail}
        onClose={() => setDetail(null)}
        title={detail?.subject ?? ''}
        lede={detail ? <>{detail.service} · {detail.kind}</> : undefined}
        data={detail ?? undefined}
        dataLabel="The alert as stored"
        facts={
          detail
            ? [
                ['Severity', <StatusTag key="s" status={detail.severity} tone={detail.severity === 'critical' ? 'bad' : detail.severity === 'warning' ? 'warn' : 'info'} />],
                ['Raised', <When key="r" at={detail.createdAt} long inline />],
                ['What happened', detail.message],
                ['State', detail.ackedBy ? <span key="a">Acknowledged <When at={detail.ackedAt} inline /> by <ShortId id={detail.ackedBy} label="user id" /></span> : <span key="o">Open for <Age since={detail.createdAt} prefix="" /></span>],
                ...(detail.smsNotificationId ? ([['On-call SMS', <ShortId key="n" id={detail.smsNotificationId} label="notification id" />]] as Array<[ReactNode, ReactNode]>) : []),
              ]
            : undefined
        }
      />
    </Panel>
  );
}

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
          <Btn icon="check" busy={busy} disabled={!Number.isInteger(rev) || rev < 1} onClick={() => void submit()}>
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
