import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, apiFull } from '../../lib/api';
import { useExamPath } from '../../lib/exam';
import { asArray, num } from '../../lib/extract';
import { fmtCount } from '../../lib/format';
import { useApi, useDebounced, useDocTitle } from '../../lib/hooks';
import { eventLabel, serviceLabel, statusLabel } from '../../lib/labels';
import { Alert, Btn, Empty, Field, KV, Panel, Tabs, Timeline } from '../../ui/comp';
import type { TimelineItem } from '../../ui/comp';
import { ConsoleHead } from '../../ui/shell';
import { ExamGate, AuditDrawer, Age, Consequences, CopyRef, DataTable, FilterBar, FilterField, PanelBoundary, PanelError, QPanel, ResultNote, StatusTag, TableLegend, When, errorInfo, fmtLong, plainText, rupees, useConfirmed, useCursorList } from './kit';
import type { Col } from './kit';
import './finance.css';

/* ------------------------------------------------------------------ what the payments service says (services/payments/queries.ts) */
interface Money4 {
  chargedPaise: number;
  refundedPaise: number;
  netPaise: number;
  waivers: number;
}
interface PaySummary {
  policy: { version: number; amountPaise: number; objectionFeePaise: number; waiverCategories: string[] } | null;
  intents: { byPurposeAndStatus: Record<string, Record<string, number>> };
  ledger: {
    byKind: Array<{ purpose: string; kind: string; reason: string | null; count: number; totalPaise: number }>;
    examFee: Money4;
    objectionFee: Money4;
    chargedPaise: number;
    refundedPaise: number;
    netPaise: number;
  };
  refunds: { byStatus: Record<string, { count: number; paise: number }>; byReason: Array<{ reason: string; status: string; count: number; paise: number }> };
  disputes: { open: number };
  callbacks: { received: number; deliveries: number; duplicateDeliveries: number; unresolvedSuccessClaims: number };
}
interface LedgerEntry {
  candidateId: string;
  id: string;
  seq: number;
  intentId: string;
  kind: 'CHARGE' | 'REFUND' | 'WAIVER';
  amountPaise: number;
  ref: string;
  purpose: 'EXAM_FEE' | 'OBJECTION_FEE';
  refId: string | null;
  reason: string | null;
  createdAt: string;
  gatewayRef?: string | null;
  meta?: Record<string, any>;
}
interface IntentView {
  id: string;
  purpose: string;
  refId: string | null;
  status: string;
  amountPaise: number;
  attempt: number;
  orderId: string | null;
  checkoutUrl: string | null;
  capturedAmountPaise: number | null;
  failReason: string | null;
  createdAt: string;
  capturedAt: string | null;
  message?: string;
}
interface Dispute {
  intent: IntentView;
  candidateId: string;
  detail: string | null;
  successCallbacks: number;
  since: string;
}
interface Refund {
  refundRef: string;
  reason: string;
  purpose: string;
  refId: string | null;
  objectionId: string | null;
  amountPaise: number;
  status: 'PENDING' | 'PROCESSED' | 'REJECTED';
  requestedAt: string;
  processedAt: string | null;
  candidateId?: string;
  intentId?: string | null;
  gatewayRefundId?: string | null;
  attempts?: number;
  lastError?: string | null;
}
interface IntentDetail {
  intent: IntentView;
  ledger: LedgerEntry[];
  refunds: Refund[];
  callbacks?: Array<{ eventId: string; type: string; orderId: string | null; receivedAt: string; deliveries: number; resolvedAt: string | null }>;
  gatewayStatus?: string | null;
  verifyAttempts?: number;
  disputeDetail?: string | null;
}
interface Policy {
  version: number;
  amountPaise: number;
  objectionFeePaise: number;
  waiverCategories: string[];
  source: string | null;
  createdAt: string | null;
}

type Tab = 'ledger' | 'disputes' | 'refunds' | 'policy' | 'payment';
const PURPOSE: Record<string, string> = { EXAM_FEE: 'Exam fee', OBJECTION_FEE: 'Objection fee' };
const REASON: Record<string, string> = { DUPLICATE_CHARGE: 'Duplicate charge', OBJECTION_UPHELD: 'Objection upheld' };
const reasonText = (r: string | null | undefined): string => (r ? (REASON[r] ?? r.replace(/_/g, ' ').toLowerCase()) : '—');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** waiver categories are written the way the application form names them */
const humanCategory = (c: string): string => ({ BPL: 'Below poverty line', PWD: 'Person with disability', EX_SERVICEMAN: 'Ex-serviceman' } as Record<string, string>)[c] ?? c.replace(/_/g, ' ').toLowerCase().replace(/^./, (x) => x.toUpperCase());
/** who published a policy version: the exam set-up, or the finance desk */
const policySource = (s: string | null): string => (!s ? '—' : s.startsWith('finance:') ? 'The finance desk' : eventLabel(s));

/** sum the `count` of ledger groups that match */
const countOf = (s: PaySummary, f: (k: PaySummary['ledger']['byKind'][number]) => boolean): number => s.ledger.byKind.filter(f).reduce((n, k) => n + k.count, 0);
const intentsOf = (s: PaySummary, purpose: string, status: string): number => num(s.intents.byPurposeAndStatus[purpose]?.[status]) ?? 0;

function FinanceDesk() {
  useDocTitle('Finance desk');
  const ex = useExamPath();
  const { run: confirm, busy: confirming } = useConfirmed();
  const [tab, setTab] = useState<Tab>('ledger');
  const [intentId, setIntentId] = useState<string | null>(null);
  const [candidate, setCandidate] = useState('');
  const [note, setNote] = useState<{ tone: 'ok' | 'warn' | 'info'; title: string; text: ReactNode; traceId?: string } | null>(null);

  const summaryQ = useApi<PaySummary>(ex('/payments/summary'), { pollMs: 15_000 });
  const disputesQ = useApi<{ disputes: Dispute[] }>(ex('/payments/disputes'), { pollMs: 15_000 });
  const s = summaryQ.data;
  const disputes = useMemo(() => (disputesQ.data ? asArray<Dispute>(disputesQ.data, 'disputes') : undefined), [disputesQ.data]);

  const reconcile = () =>
    confirm(
      {
        title: 'Check with the payment gateway now?',
        confirmLabel: 'Check now',
        body: (
          <Consequences
            lead="This asks the payment gateway about everything that is waiting, without waiting for the usual 20-second delay."
            items={[
              'Every payment still waiting for the gateway, every confirmation message not yet accounted for and every pending refund is queued for checking.',
              'Nothing is recorded as paid on a confirmation message alone: money is recorded only where the gateway’s own status check confirms it.',
              'It is safe to repeat. The same check also runs by itself every few seconds.',
            ]}
          />
        ),
      },
      async () => apiFull<{ examId: string; verify: number; callbacks: number; refunds: number }>(ex('/payments/reconcile') ?? '', { method: 'POST', body: {} }),
      { errorPrefix: 'The check failed' },
    ).then((r) => {
      if (!r.ok) return;
      const d = r.value.data;
      setNote({
        tone: 'ok',
        title: 'Check started',
        text: `${fmtCount(num(d.verify) ?? 0)} payments, ${fmtCount(num(d.callbacks) ?? 0)} unresolved confirmations and ${fmtCount(num(d.refunds) ?? 0)} pending refunds were queued for checking. The figures below update as the gateway answers.`,
        traceId: r.value.traceId,
      });
      window.setTimeout(() => {
        void summaryQ.reload();
        void disputesQ.reload();
      }, 2500);
    });

  const showCandidate = (candidateId: string) => {
    setCandidate(candidateId);
    setIntentId(null);
    setTab('ledger');
  };

  return (
    <div className="kit-page fin-page stack">
      <ConsoleHead
        title="Finance desk"
        lede="A payment counts only when the gateway’s own status check confirms it. The ledger only grows: no line is ever edited."
        actions={
          <Btn busy={confirming} onClick={() => void reconcile()}>
            Check with the gateway…
          </Btn>
        }
      />
      {note ? (
        <ResultNote tone={note.tone} title={note.title} traceId={note.traceId} onClose={() => setNote(null)}>
          {note.text}
        </ResultNote>
      ) : null}
      {summaryQ.error && !s ? <PanelError error={summaryQ.error} onRetry={() => void summaryQ.reload()} service={serviceLabel('payments')} /> : null}
      {s ? (
        <PanelBoundary what="Ledger cross-checks">
          <Integrity s={s} />
        </PanelBoundary>
      ) : null}

      <Tabs<Tab>
        label="Finance sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'ledger', label: 'Ledger' },
          { id: 'disputes', label: disputes?.length ? `Disputes (${disputes.length})` : 'Disputes' },
          { id: 'refunds', label: 'Refunds' },
          { id: 'policy', label: 'Fee policy' },
          { id: 'payment', label: 'Find a payment' },
        ]}
      />
      <PanelBoundary what={TAB_NAME[tab]}>
        {tab === 'ledger' ? <LedgerTab onOpen={setIntentId} candidate={candidate} onClearCandidate={() => setCandidate('')} /> : null}
        {tab === 'disputes' ? (
          <DisputesTab
            q={disputesQ}
            disputes={disputes}
            onResolved={() => {
              void disputesQ.reload();
              void summaryQ.reload();
            }}
            onOpen={setIntentId}
          />
        ) : null}
        {tab === 'refunds' ? <RefundsTab onOpen={setIntentId} /> : null}
        {tab === 'policy' ? <PolicyTab onPublished={() => void summaryQ.reload()} /> : null}
        {tab === 'payment' ? <FindPayment onOpen={setIntentId} /> : null}
      </PanelBoundary>

      <IntentDrawer id={intentId} onClose={() => setIntentId(null)} onShowCandidate={showCandidate} />
    </div>
  );
}

const TAB_NAME: Record<Tab, string> = { ledger: 'The ledger', disputes: 'Disputes', refunds: 'Refunds', policy: 'The fee policy', payment: 'Payment details' };

/* ================================================================== exactly one charge, exactly one refund */

function Integrity({ s }: { s: PaySummary }) {
  const captured = intentsOf(s, 'EXAM_FEE', 'CAPTURED');
  const dup = intentsOf(s, 'EXAM_FEE', 'DUPLICATE');
  const waived = intentsOf(s, 'EXAM_FEE', 'WAIVED');
  const charges = countOf(s, (k) => k.purpose === 'EXAM_FEE' && k.kind === 'CHARGE');
  const dupRefunds = countOf(s, (k) => k.purpose === 'EXAM_FEE' && k.kind === 'REFUND' && k.reason === 'DUPLICATE_CHARGE');
  const waiverLines = countOf(s, (k) => k.kind === 'WAIVER');
  const refundLines = countOf(s, (k) => k.kind === 'REFUND');
  const processed = s.refunds.byStatus.PROCESSED?.count ?? 0;
  const pendingRefunds = s.refunds.byStatus.PENDING?.count ?? 0;
  const objCharges = countOf(s, (k) => k.purpose === 'OBJECTION_FEE' && k.kind === 'CHARGE');
  const objCaptured = intentsOf(s, 'OBJECTION_FEE', 'CAPTURED');
  const moneyOk = s.ledger.chargedPaise - s.ledger.refundedPaise === s.ledger.netPaise;
  const waiverByCat = s.ledger.byKind.filter((k) => k.kind === 'WAIVER' && k.reason).map((k) => `${humanCategory(k.reason!)} ${fmtCount(k.count)}`);
  const pending = ['EXAM_FEE', 'OBJECTION_FEE'].reduce((n, p) => n + intentsOf(s, p, 'PENDING') + intentsOf(s, p, 'CREATED'), 0);

  interface Row {
    key: string;
    what: string;
    left: ReactNode;
    right: ReactNode;
    ok: boolean;
    note?: string;
  }
  const many = (n: number, one: string): string => `${one}${n === 1 ? '' : 's'}`;
  const rows: Row[] = [
    { key: 'one', what: 'One charge per paying candidate', left: <><b>{fmtCount(charges - dup)}</b> {many(charges - dup, 'charge line')}, net of duplicates</>, right: <><b>{fmtCount(captured)}</b> {many(captured, 'payment')} received</>, ok: charges - dup === captured },
    { key: 'dup', what: 'Every duplicate refunded exactly once', left: <><b>{fmtCount(dup)}</b> duplicate {many(dup, 'payment')}</>, right: <><b>{fmtCount(dupRefunds)}</b> {many(dupRefunds, 'refund line')} for them</>, ok: dup === dupRefunds },
    { key: 'ref', what: 'Every refund has one ledger line', left: <><b>{fmtCount(processed)}</b> {many(processed, 'refund')} processed</>, right: <><b>{fmtCount(refundLines)}</b> {many(refundLines, 'refund line')} in the ledger</>, ok: processed === refundLines, note: pendingRefunds ? `${fmtCount(pendingRefunds)} more are waiting for the gateway and appear in the ledger when they are processed.` : undefined },
    { key: 'wai', what: 'Waivers match their payments', left: <><b>{fmtCount(waived)}</b> {many(waived, 'payment')} waived</>, right: <><b>{fmtCount(waiverLines)}</b> {many(waiverLines, 'waiver line')}</>, ok: waived === waiverLines, note: waiverByCat.length ? `By category: ${waiverByCat.join(', ')}. No money moves for a waiver.` : undefined },
    ...(objCharges || objCaptured ? [{ key: 'obj', what: 'Objection fees match their payments', left: <><b>{fmtCount(objCaptured)}</b> objection {many(objCaptured, 'payment')} received</>, right: <><b>{fmtCount(objCharges)}</b> objection {many(objCharges, 'charge line')}</>, ok: objCaptured === objCharges } as Row] : []),
  ];
  return (
    <Panel title="Exactly one charge, exactly one refund" dense>
      <div className="fin-integ" role="table" aria-label="Ledger cross-checks">
        {rows.map((r) => (
          <div key={r.key} className="row3" role="row">
            <div className="what" role="cell">
              {r.what}
            </div>
            <div className="eq" role="cell">
              <span>{r.left}</span>
              <span className="sym" aria-label={r.ok ? 'equals' : 'does not equal'}>
                {r.ok ? '=' : '≠'}
              </span>
              <span>{r.right}</span>
            </div>
            <div className="tag" role="cell">
              <StatusTag status={r.ok ? 'Matches' : 'Differs'} tone={r.ok ? 'info' : 'bad'} />
            </div>
            {r.note ? <div className="note">{r.note}</div> : null}
          </div>
        ))}
        <div className="row3" role="row">
          <div className="what" role="cell">
            Money in, money out
          </div>
          <div className="eq" role="cell">
            <span>
              <b>{rupees(s.ledger.chargedPaise)}</b> charged
            </span>
            <span className="sym">−</span>
            <span>
              <b>{rupees(s.ledger.refundedPaise)}</b> refunded
            </span>
            <span className="sym">=</span>
            <span>
              <b>{rupees(s.ledger.netPaise)}</b> net
            </span>
          </div>
          <div className="tag" role="cell">
            <StatusTag status={moneyOk ? 'Matches' : 'Differs'} tone={moneyOk ? 'info' : 'bad'} />
          </div>
        </div>
      </div>
      <p className="muted small" style={{ margin: '8px 0 0' }}>
        Worked out from the ledger itself, line by line. {pending > 0 ? `${fmtCount(pending)} payments are still waiting for the gateway; none is marked failed just because the gateway was slow. ` : ''}
        {s.callbacks.duplicateDeliveries > 0 ? `The gateway sent ${fmtCount(s.callbacks.duplicateDeliveries)} repeat confirmation messages; each was recorded once and moved no money.` : ''}
      </p>
    </Panel>
  );
}

/* ================================================================== ledger */

function LedgerTab({ onOpen, candidate, onClearCandidate }: { onOpen: (id: string) => void; candidate: string; onClearCandidate: () => void }) {
  const ex = useExamPath();
  const [kind, setKind] = useState('');
  const [typed, setTyped] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const typedQ = useDebounced(typed.trim(), 450);
  // a candidate chosen from a payment's details wins over a pasted reference
  const candQ = candidate || typedQ;
  const list = useCursorList<LedgerEntry, number>(
    async (cursor, signal) => {
      const base = ex('/payments/ledger');
      if (!base) throw new Error('Choose an examination first.');
      const p = new URLSearchParams({ limit: '100' });
      if (kind) p.set('kind', kind);
      if (candQ) p.set('candidateId', candQ);
      if (cursor !== null) p.set('cursor', String(cursor));
      const r = await api<{ entries: LedgerEntry[]; nextCursor: number | null }>(`${base}?${p}`, { signal });
      return { items: asArray<LedgerEntry>(r, 'entries'), next: r?.nextCursor ?? null };
    },
    [ex(''), kind, candQ],
  );

  // running totals follow ledger order over everything loaded, whatever the filter box then hides
  const running = useMemo(() => {
    const m = new Map<number, number>();
    let t = 0;
    for (const e of [...(list.rows ?? [])].sort((a, b) => a.seq - b.seq)) {
      t += e.amountPaise;
      m.set(e.seq, t);
    }
    return m;
  }, [list.rows]);
  const fromMs = from ? Date.parse(`${from}T00:00:00+05:30`) : null;
  const toMs = to ? Date.parse(`${to}T23:59:59.999+05:30`) : null;
  const rows = useMemo(
    () => (list.rows ? list.rows.filter((e) => (fromMs === null || Date.parse(e.createdAt) >= fromMs) && (toMs === null || Date.parse(e.createdAt) <= toMs)) : undefined),
    [list.rows, fromMs, toMs],
  );
  const loaded = list.rows ?? [];
  const sums = useMemo(() => {
    let charges = 0;
    let refunds = 0;
    let waivers = 0;
    for (const e of rows ?? []) {
      if (e.kind === 'CHARGE') charges += e.amountPaise;
      else if (e.kind === 'REFUND') refunds += e.amountPaise;
      else waivers += 1;
    }
    return { charges, refunds, waivers };
  }, [rows]);
  const filtering = !!kind || !!candQ || !!from || !!to;

  // identifiers stay out of the table (the row opens the payment); they are in the search and in the CSV
  const columns: Array<Col<LedgerEntry>> = [
    { key: 'seq', header: 'Line', title: 'Ledger line number, in the order the lines were written', align: 'right', nowrap: true, sort: (e) => e.seq, csvHeader: 'Seq', csv: (e) => e.seq, cell: (e) => <span className="num">{fmtCount(e.seq)}</span> },
    { key: 'at', header: 'Time', nowrap: true, sort: (e) => e.createdAt, csv: (e) => e.createdAt, cell: (e) => <When at={e.createdAt} /> },
    { key: 'kind', header: 'Kind', nowrap: true, sort: (e) => e.kind, csv: (e) => e.kind, cell: (e) => <StatusTag status={e.kind} /> },
    { key: 'purpose', header: 'For', nowrap: true, sort: (e) => e.purpose, csv: (e) => e.purpose, cell: (e) => PURPOSE[e.purpose] ?? e.purpose },
    { key: 'amt', header: 'Amount', align: 'right', nowrap: true, sort: (e) => e.amountPaise, csvHeader: 'Amount (paise)', csv: (e) => e.amountPaise, cell: (e) => <span className="num">{e.kind === 'WAIVER' ? <span className="muted">no money</span> : rupees(e.amountPaise, { signed: true })}</span> },
    { key: 'run', header: 'Running total', title: 'Sum of every loaded ledger line up to this one, in ledger order; load more to continue it', align: 'right', nowrap: true, sort: (e) => running.get(e.seq), csvHeader: 'Running total (paise)', csv: (e) => running.get(e.seq), cell: (e) => <span className="num muted">{rupees(running.get(e.seq))}</span> },
    { key: 'why', header: 'Reason', hide: 'md', csv: (e) => e.reason ?? '', cell: (e) => (e.kind === 'WAIVER' ? (e.reason ? humanCategory(e.reason) : '—') : reasonText(e.reason)) },
    { key: 'cand', header: 'Candidate', csvOnly: true, csvHeader: 'Candidate id', csv: (e) => e.candidateId },
    { key: 'int', header: 'Payment', csvOnly: true, csvHeader: 'Payment id', csv: (e) => e.intentId },
    { key: 'ref', header: 'Reference', csvOnly: true, csvHeader: 'Ledger reference', csv: (e) => e.ref },
  ];

  return (
    <Panel title="Ledger" dense>
      <DataTable<LedgerEntry>
        label="Money ledger, oldest first"
        rows={rows}
        columns={columns}
        rowKey={(e) => e.id}
        error={list.error}
        onRetry={() => void list.reload()}
        service={serviceLabel('payments')}
        refreshing={list.refreshing}
        initialSort={{ key: 'seq', dir: 'asc' }}
        pageSize={50}
        pageSizes={[25, 50, 100]}
        csv="ledger"
        search={(e) => `${e.seq} ${e.kind} ${e.candidateId} ${e.intentId} ${e.ref} ${e.reason ?? ''} ${PURPOSE[e.purpose] ?? ''}`}
        searchPlaceholder="Search the loaded lines…"
        onRowClick={(e) => onOpen(e.intentId)}
        filters={
          <FilterBar
            label="Ledger filters"
            active={filtering}
            onReset={() => {
              setKind('');
              setTyped('');
              setFrom('');
              setTo('');
              onClearCandidate();
            }}
          >
            <FilterField label="Kind">
              {(id) => (
                <select id={id} value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="">Charges, refunds and waivers</option>
                  <option value="CHARGE">Charges</option>
                  <option value="REFUND">Refunds</option>
                  <option value="WAIVER">Waivers</option>
                </select>
              )}
            </FilterField>
            {candidate ? (
              <FilterField label="Candidate">
                {() => (
                  <span className="fin-pick">
                    One candidate’s lines
                    <button type="button" className="linkbtn small" onClick={onClearCandidate}>
                      Show everyone
                    </button>
                  </span>
                )}
              </FilterField>
            ) : (
              <FilterField label="Candidate reference">
                {(id) => <input id={id} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="paste a reference" spellCheck={false} style={{ width: 180 }} />}
              </FilterField>
            )}
            <FilterField label="From (IST)">{(id) => <input id={id} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</FilterField>
            <FilterField label="To (IST)">{(id) => <input id={id} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</FilterField>
          </FilterBar>
        }
        more={{ hasMore: list.hasMore, loading: list.loadingMore, error: list.moreError, onMore: () => void list.loadMore(), label: 'Load the next 100 lines' }}
        footer={
          <span className="fin-sums">
            {fmtCount(rows?.length ?? 0)} of {fmtCount(loaded.length)} loaded lines shown · charges <b className="num">{rupees(sums.charges)}</b> · refunds <b className="num">{rupees(sums.refunds)}</b> · waivers <b className="num">{fmtCount(sums.waivers)}</b>
            {from || to ? <span className="muted"> (the date filter applies to the lines loaded so far)</span> : null}
          </span>
        }
        emptyTitle="The ledger is empty"
        empty={<Empty title="The ledger is empty">{filtering ? 'No line matches these filters. Clear them to see the whole ledger.' : 'Lines appear here when the first payment is received or waived.'}</Empty>}
      />
      <TableLegend
        items={[
          { term: 'Charge', means: 'money received for a payment; positive' },
          { term: 'Refund', means: 'money returned (duplicate payment or upheld objection); negative, once per refund' },
          { term: 'Waiver', means: 'fee waived for the applicant’s category; no money moves' },
          { term: 'Order', means: 'oldest first, 100 lines at a time. Open a line to see its payment, and from there every line of the same candidate.' },
        ]}
      />
    </Panel>
  );
}

/* ================================================================== disputes */

function DisputesTab({ q, disputes, onResolved, onOpen }: { q: ReturnType<typeof useApi<{ disputes: Dispute[] }>>; disputes?: Dispute[]; onResolved: () => void; onOpen: (id: string) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  const ordered = useMemo(() => (disputes ? [...disputes].sort((a, b) => a.since.localeCompare(b.since)) : undefined), [disputes]);
  useEffect(() => {
    if (ordered && ordered.length && (!sel || !ordered.some((d) => d.intent.id === sel))) setSel(ordered[0]!.intent.id);
    if (ordered && ordered.length === 0) setSel(null);
  }, [ordered, sel]);
  const cur = ordered?.find((d) => d.intent.id === sel) ?? null;
  const columns: Array<Col<Dispute>> = [
    { key: 'age', header: 'Waiting', nowrap: true, sort: (d) => d.since, csvHeader: 'Waiting since', csv: (d) => d.since, cell: (d) => <Age since={d.since} prefix="" /> },
    { key: 'amt', header: 'Amount', align: 'right', nowrap: true, sort: (d) => d.intent.amountPaise, csv: (d) => d.intent.amountPaise, cell: (d) => <span className="num">{rupees(d.intent.amountPaise)}</span> },
    { key: 'why', header: 'What disagrees', csv: (d) => d.detail ?? '', cell: (d) => <span className="fin-clip" title={plainText(d.detail)}>{plainText(d.detail) || '—'}</span> },
    { key: 'id', header: 'Payment', csvOnly: true, csvHeader: 'Payment id', csv: (d) => d.intent.id },
    { key: 'cand', header: 'Candidate', csvOnly: true, csvHeader: 'Candidate id', csv: (d) => d.candidateId },
  ];
  return (
    <div className="stack">
      <Panel title="Payments the gateway and its confirmation message disagree about" dense>
        <DataTable<Dispute>
          label="Disputed payments, oldest first"
          rows={ordered}
          columns={columns}
          rowKey={(d) => d.intent.id}
          error={q.error}
          onRetry={() => void q.reload()}
          service={serviceLabel('payments')}
          refreshing={q.refreshing}
          initialSort={{ key: 'age', dir: 'asc' }}
          pageSize={10}
          csv="disputes"
          onRowClick={(d) => setSel(d.intent.id)}
          selectedKey={sel}
          emptyTitle="No disputes"
          empty={<Empty title="No payment is in dispute">The confirmation message and the gateway’s own status check agree for every payment. A dispute appears here when they do not.</Empty>}
        />
        <TableLegend items={[{ term: 'Waiting', means: 'how long the payment has been waiting for a decision, oldest first' }, { term: 'Dispute', means: 'nothing moves automatically: finance decides, on the gateway’s evidence' }]} />
      </Panel>
      {cur ? <ResolvePanel key={cur.intent.id} d={cur} onResolved={onResolved} onOpen={onOpen} /> : null}
    </div>
  );
}

interface Outcome {
  tone: 'ok' | 'warn' | 'bad';
  title: string;
  text: ReactNode;
  traceId?: string;
}

function ResolvePanel({ d, onResolved, onOpen }: { d: Dispute; onResolved: () => void; onOpen: (id: string) => void }) {
  const ex = useExamPath();
  const detail = useApi<IntentDetail>(ex(`/payments/intents/${encodeURIComponent(d.intent.id)}`));
  const { run: confirm, busy } = useConfirmed();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const amount = rupees(d.intent.amountPaise);
  const gw = detail.data;

  const decide = async (decision: 'CAPTURE' | 'FAIL') => {
    const spec =
      decision === 'CAPTURE'
        ? {
            title: `Record ${amount} as paid?`,
            confirmLabel: 'Record as paid',
            input: { label: 'Note (kept in the audit trail)', required: true, multiline: true, placeholder: 'For example: the gateway’s own status check confirms the payment for the exact amount' },
            body: (
              <Consequences
                lead="The gateway is asked again right now."
                items={[
                  <>It is recorded as paid <b>only if</b> the gateway reports this payment as paid for exactly {amount}. Otherwise nothing changes and you will see what the gateway said.</>,
                  'If it is confirmed: the candidate is charged once, one charge line is written and their application is completed.',
                  'If the candidate has already paid the fee, this payment is recorded as a duplicate and refunded automatically.',
                ]}
              />
            ),
          }
        : {
            title: 'Declare this payment failed?',
            tone: 'danger' as const,
            confirmLabel: 'Declare failed',
            input: { label: 'Note (kept in the audit trail)', required: true, multiline: true, placeholder: 'For example: the gateway shows the payment failed and the candidate was not charged' },
            body: (
              <Consequences
                lead="You are saying this payment is not valid."
                items={[
                  'If the gateway nevertheless holds the money, it is recorded as a charge and refunded automatically, once, so it can never be silently lost.',
                  'Otherwise the payment fails and the candidate may pay again.',
                  'This cannot be reversed here.',
                ]}
              />
            ),
          };
    const r = await confirm(
      spec,
      async (note) => {
        try {
          const res = await apiFull<{ result: string; intent: IntentView }>(ex(`/payments/disputes/${encodeURIComponent(d.intent.id)}/resolve`) ?? '', { method: 'POST', body: { decision, note } });
          return { res, err: null as ApiError | null };
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) return { res: null, err: e };
          throw e;
        }
      },
      { errorPrefix: 'Could not resolve the dispute' },
    );
    if (!r.ok) return;
    if (r.value.err) {
      const e = r.value.err;
      const det = (e.details ?? {}) as { gatewayStatus?: string; capturedAmountPaise?: number; expectedAmountPaise?: number; status?: string };
      setOutcome({
        tone: 'warn',
        title: e.code === 'NOT_CONFIRMED' ? 'Not recorded as paid: the gateway does not confirm it' : e.code === 'NOT_DISPUTED' ? 'Already resolved' : 'Nothing changed',
        text:
          e.code === 'NOT_CONFIRMED' ? (
            <>
              The gateway answers <b>{det.gatewayStatus ? statusLabel(det.gatewayStatus) : 'nothing useful'}</b> with {rupees(det.capturedAmountPaise ?? 0)} received; the payment is for {rupees(det.expectedAmountPaise ?? d.intent.amountPaise)}. Nothing was changed. You can declare the payment failed instead.
            </>
          ) : (
            plainText(e.message)
          ),
        traceId: e.traceId,
      });
      onResolved();
      return;
    }
    const { data, traceId } = r.value.res!;
    setOutcome(
      data.result === 'CAPTURED'
        ? { tone: 'ok', title: 'Recorded as paid', text: <>The gateway confirmed {amount}. The candidate is charged once and the charge line is in the ledger.</>, traceId }
        : data.result === 'DUPLICATE_REFUND_REQUESTED'
          ? { tone: 'ok', title: 'Recorded as a duplicate and refunded', text: <>The gateway holds money for this payment. It is recorded as a charge and one refund was requested, so the candidate is not out of pocket and the fee still counts once.</>, traceId }
          : { tone: 'ok', title: 'Declared failed', text: <>The payment is closed; the candidate may pay again.</>, traceId },
    );
    onResolved();
  };

  return (
    <Panel
      title="Decide this payment"
      dense
      actions={
        <Btn size="sm" variant="ghost" onClick={() => onOpen(d.intent.id)}>
          Open the payment details
        </Btn>
      }
    >
      <div className="stack">
        {outcome ? <ResultNote tone={outcome.tone} title={outcome.title} traceId={outcome.traceId} onClose={() => setOutcome(null)}>{outcome.text}</ResultNote> : null}
        <div className="fin-resolve">
          <div className="stack-sm">
            <KV
              table
              items={[
                ['Amount due', <b key="a">{amount}</b>],
                ['What disagrees', plainText(d.detail) || '—'],
                ['Confirmation messages', `${fmtCount(d.successCallbacks)} said it was paid`],
                ['Gateway says now', detail.error && !gw ? <span key="g" className="muted">not available</span> : gw ? <span key="g"><StatusTag status={gw.gatewayStatus ?? 'UNKNOWN'} label={gw.gatewayStatus ? undefined : 'No answer yet'} tone={gw.gatewayStatus === 'FAILED' ? 'bad' : 'info'} /> <span className="muted small">as last checked ({fmtCount(gw.verifyAttempts ?? 0)} checks)</span></span> : '…'],
                ['Waiting', <Age key="w" since={d.since} prefix="" />],
              ]}
            />
          </div>
          <div className="fin-choices">
            <div className="choice">
              <h4>Record as paid</h4>
              <p>Only if the gateway confirms the payment for exactly {amount}, asked again now. If it does not, nothing changes.</p>
              <Btn variant="outline" busy={busy} onClick={() => void decide('CAPTURE')}>
                Record as paid…
              </Btn>
            </div>
            <div className="choice">
              <h4>Declare failed</h4>
              <p>The payment is invalid. Money the gateway still holds is recorded and refunded automatically; otherwise the candidate may pay again.</p>
              <Btn variant="danger" busy={busy} onClick={() => void decide('FAIL')}>
                Declare failed…
              </Btn>
            </div>
          </div>
        </div>
      </div>
    </Panel>
  );
}

/* ================================================================== refunds */

function RefundsTab({ onOpen }: { onOpen: (id: string) => void }) {
  const ex = useExamPath();
  const [status, setStatus] = useState('');
  const q = useApi<{ refunds: Refund[] }>(ex(`/payments/refunds${status ? `?status=${status}` : ''}`));
  const rows = q.data ? asArray<Refund>(q.data, 'refunds') : undefined;
  const columns: Array<Col<Refund>> = [
    { key: 'at', header: 'Requested', nowrap: true, sort: (r) => r.requestedAt, csv: (r) => r.requestedAt, cell: (r) => <When at={r.requestedAt} /> },
    { key: 'why', header: 'Reason', nowrap: true, sort: (r) => r.reason, csv: (r) => r.reason, cell: (r) => reasonText(r.reason) },
    { key: 'amt', header: 'Amount', align: 'right', nowrap: true, sort: (r) => r.amountPaise, csv: (r) => r.amountPaise, cell: (r) => <span className="num">{rupees(r.amountPaise)}</span> },
    { key: 'st', header: 'Status', nowrap: true, sort: (r) => r.status, csv: (r) => r.status, cell: (r) => <StatusTag status={r.status} label={REFUND_WORD[r.status]} tone={r.status === 'REJECTED' ? 'bad' : 'info'} /> },
    { key: 'done', header: 'Processed', nowrap: true, hide: 'md', sort: (r) => r.processedAt, csv: (r) => r.processedAt, cell: (r) => (r.processedAt ? <When at={r.processedAt} /> : <span className="muted">not yet</span>) },
    { key: 'try', header: 'Tries', align: 'right', hide: 'lg', sort: (r) => r.attempts, csv: (r) => r.attempts, cell: (r) => <span className="num">{fmtCount(r.attempts)}</span> },
    { key: 'err', header: 'Last problem', hide: 'lg', csv: (r) => r.lastError ?? '', cell: (r) => (r.lastError ? <span className="fin-clip" title={plainText(r.lastError)}>{plainText(r.lastError)}</span> : <span className="muted">—</span>) },
    { key: 'ref', header: 'Refund reference', csvOnly: true, csv: (r) => r.refundRef },
    { key: 'cand', header: 'Candidate', csvOnly: true, csvHeader: 'Candidate id', csv: (r) => r.candidateId ?? '' },
  ];
  return (
    <Panel title="Refunds" dense>
      <DataTable<Refund>
        label="Refund requests, oldest first"
        rows={rows}
        columns={columns}
        rowKey={(r) => r.refundRef}
        error={q.error}
        onRetry={() => void q.reload()}
        service={serviceLabel('payments')}
        refreshing={q.refreshing}
        pageSize={25}
        csv="refunds"
        onRowClick={(r) => r.intentId && onOpen(r.intentId)}
        filters={
          <FilterField label="Status">
            {(id) => (
              <select id={id} value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                <option value="PENDING">Waiting for the bank</option>
                <option value="PROCESSED">Processed</option>
                <option value="REJECTED">Rejected</option>
              </select>
            )}
          </FilterField>
        }
        footer={rows && rows.length >= 1000 ? 'At most 1,000 refunds are listed; use the ledger filter for the rest.' : undefined}
        emptyTitle="No refund yet"
        empty={<Empty title="No refund yet">Refunds appear when an objection is upheld or when a duplicate payment is returned.</Empty>}
      />
      <TableLegend
        items={[
          { term: 'Waiting for the bank', means: 'asked of the gateway, not yet confirmed; tried again under the same reference, so it can never be refunded twice' },
          { term: 'Processed', means: 'confirmed by the gateway and written to the ledger once' },
          { term: 'Duplicate charge', means: 'a second payment for the same fee, refunded automatically' },
        ]}
      />
    </Panel>
  );
}

const REFUND_WORD: Record<Refund['status'], string> = { PENDING: 'Waiting for the bank', PROCESSED: 'Processed', REJECTED: 'Rejected' };

/* ================================================================== fee policy */

function PolicyTab({ onPublished }: { onPublished: () => void }) {
  const ex = useExamPath();
  const q = useApi<Policy>(ex('/payments/policy'));
  const { run: confirm, busy } = useConfirmed();
  const [fee, setFee] = useState('');
  const [obj, setObj] = useState('');
  const [cats, setCats] = useState<string[]>([]);
  const [newCat, setNewCat] = useState('');
  const [done, setDone] = useState<{ title: string; text: ReactNode; traceId?: string } | null>(null);
  const p = q.data;
  useEffect(() => {
    if (p) {
      setFee(String(p.amountPaise / 100));
      setObj(String(p.objectionFeePaise / 100));
      setCats(p.waiverCategories);
    }
  }, [p?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const feeP = Math.round(Number(fee) * 100);
  const objP = Math.round(Number(obj) * 100);
  const valid = fee.trim() !== '' && obj.trim() !== '' && Number.isFinite(feeP) && Number.isFinite(objP) && feeP >= 0 && objP >= 0;
  const changed = !!p && (feeP !== p.amountPaise || objP !== p.objectionFeePaise || cats.join('|') !== p.waiverCategories.join('|'));
  const addCat = () => {
    const c = newCat.trim().toUpperCase().replace(/\s+/g, '_');
    if (c && !cats.includes(c)) setCats([...cats, c]);
    setNewCat('');
  };

  const publish = () =>
    confirm(
      {
        title: `Publish version ${(p?.version ?? 0) + 1} of the fee policy?`,
        confirmLabel: `Publish version ${(p?.version ?? 0) + 1}`,
        body: (
          <Consequences
            lead="Policy versions are never edited; this adds a new one."
            items={[
              <>
                Exam fee <b>{rupees(feeP)}</b>, objection fee <b>{rupees(objP)}</b> per question, waivers for <b>{cats.join(', ') || 'nobody'}</b>.
              </>,
              'It applies to obligations opened from now on. Obligations that already exist keep the amount they were opened with, so nobody’s dues change under them.',
              'It cannot be undone, but a later version can set the figures back.',
            ]}
          />
        ),
      },
      async () => apiFull<{ version: number }>(ex('/payments/policy') ?? '', { method: 'POST', body: { amountPaise: feeP, objectionFeePaise: objP, waiverCategories: cats } }),
      { errorPrefix: 'Could not publish the policy' },
    ).then((r) => {
      if (!r.ok) return;
      setDone({ title: `Version ${r.value.data.version} published`, text: 'New obligations use these figures from now on.', traceId: r.value.traceId });
      void q.reload();
      onPublished();
    });

  return (
    <div className="stack">
      {done ? <ResultNote title={done.title} traceId={done.traceId} onClose={() => setDone(null)}>{done.text}</ResultNote> : null}
      <div className="fin-two">
        <QPanel title="Current policy" q={q} service="Payments" dense>
          {(pol) => (
            <div className="stack-sm">
              <KV
                table
                items={[
                  ['Version', <b key="v">{pol.version}</b>],
                  ['Exam fee', rupees(pol.amountPaise)],
                  ['Objection fee', `${rupees(pol.objectionFeePaise)} per question`],
                  ['Waived for', pol.waiverCategories.length ? <span key="w" className="chips">{pol.waiverCategories.map((c) => <span key={c} className="chip">{humanCategory(c)}</span>)}</span> : 'nobody'],
                  ['Published', pol.createdAt ? fmtLong(pol.createdAt) : '—'],
                  ['By', policySource(pol.source)],
                ]}
              />
              <h5 className="fin-h5">Worked examples from this policy</h5>
              <ul className="kit-cons">
                <li>A candidate pays <b>{rupees(pol.amountPaise)}</b> once. If the gateway takes the payment twice, the second payment is refunded automatically and the fee still counts once.</li>
                <li>A candidate in a waived category ({pol.waiverCategories.join(', ') || 'none'}) pays <b>{rupees(0)}</b>; the ledger records a waiver line and no money moves.</li>
                <li>
                  Objecting to 3 questions costs 3 × {rupees(pol.objectionFeePaise)} = <b>{rupees(3 * pol.objectionFeePaise)}</b>, paid once. If 2 are upheld, {rupees(2 * pol.objectionFeePaise)} is refunded, exactly once; the net cost is {rupees(pol.objectionFeePaise)}. If none is upheld, nothing is refunded.
                </li>
              </ul>
            </div>
          )}
        </QPanel>
        <Panel title="Publish a new version" dense>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              void publish();
            }}
          >
            <div className="fgrid">
              <Field label="Exam fee (₹)" hint={valid ? `${fmtCount(feeP)} paise` : 'Whole rupees or paise, for example 500 or 499.50'}>
                <input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
              </Field>
              <Field label="Objection fee per question (₹)" hint={valid ? `${fmtCount(objP)} paise` : undefined}>
                <input inputMode="decimal" value={obj} onChange={(e) => setObj(e.target.value)} />
              </Field>
            </div>
            <Field label="Waived categories" hint="The exam fee is waived for applicants who claim one of these.">
              {(id) => (
                <div className="stack-sm">
                  <span className="chips">
                    {cats.map((c) => (
                      <span key={c} className="chip">
                        {humanCategory(c)}
                        <button type="button" className="fin-chipx" aria-label={`Remove ${c}`} onClick={() => setCats(cats.filter((x) => x !== c))}>
                          ×
                        </button>
                      </span>
                    ))}
                    {cats.length === 0 ? <span className="muted small">nobody is waived</span> : null}
                  </span>
                  <span className="row" style={{ gap: 8 }}>
                    <input id={id} value={newCat} onChange={(e) => setNewCat(e.target.value)} placeholder="Add a category" onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addCat())} style={{ maxWidth: 220 }} />
                    <Btn size="sm" variant="outline" onClick={addCat} disabled={!newCat.trim()}>
                      Add
                    </Btn>
                  </span>
                </div>
              )}
            </Field>
            {!valid ? <Alert tone="warn">Enter both amounts in rupees (zero or more).</Alert> : null}
            <div>
              <Btn type="submit" busy={busy} disabled={!valid || !changed}>
                Review and publish…
              </Btn>
              {valid && !changed ? <span className="muted small"> Nothing differs from version {p?.version}.</span> : null}
            </div>
          </form>
        </Panel>
      </div>
    </div>
  );
}

/* ================================================================== one payment, in detail */

function FindPayment({ onOpen }: { onOpen: (id: string) => void }) {
  const [v, setV] = useState('');
  const ok = UUID.test(v.trim());
  return (
    <Panel title="Find a payment" dense>
      <form
        className="fin-find"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onOpen(v.trim().toLowerCase());
        }}
      >
        <Field label="Payment reference" hint="Paste a payment reference copied from a dispute, a refund or a payment’s details. You see its timeline, ledger lines, refunds and the gateway’s messages.">
          {(id) => <input id={id} className="mono" value={v} onChange={(e) => setV(e.target.value)} placeholder="paste the reference" spellCheck={false} />}
        </Field>
        <Btn type="submit" disabled={!ok}>
          Open
        </Btn>
      </form>
      <p className="muted small" style={{ margin: '10px 0 0' }}>
        Tip: in any table, click a line to open its payment.
      </p>
    </Panel>
  );
}

function IntentDrawer({ id, onClose, onShowCandidate }: { id: string | null; onClose: () => void; onShowCandidate: (candidateId: string) => void }) {
  const ex = useExamPath();
  const q = useApi<IntentDetail>(id ? ex(`/payments/intents/${encodeURIComponent(id)}`) : null);
  const d = q.data;
  const e = q.error ? errorInfo(q.error) : null;
  const charges = d ? d.ledger.filter((l) => l.kind === 'CHARGE') : [];
  const refunds = d ? d.ledger.filter((l) => l.kind === 'REFUND') : [];
  const items: TimelineItem[] = d ? timelineOf(d) : [];
  const candidateId = d?.ledger[0]?.candidateId;
  return (
    <AuditDrawer
      open={!!id}
      onClose={onClose}
      title="Payment details"
      data={d}
      dataLabel="The payment as stored"
      traceId={e?.traceId}
      facts={
        d
          ? [
              ['Status', <StatusTag key="s" status={d.intent.status} />],
              ['For', PURPOSE[d.intent.purpose] ?? humanCategory(d.intent.purpose)],
              ['Amount due', rupees(d.intent.amountPaise)],
              ['Amount received', d.intent.capturedAmountPaise !== null ? rupees(d.intent.capturedAmountPaise) : '—'],
              ['Gateway says', d.gatewayStatus ? statusLabel(d.gatewayStatus) : '—'],
              ['Status checks', fmtCount(d.verifyAttempts ?? 0)],
              ...(d.disputeDetail ? ([['Dispute', plainText(d.disputeDetail)]] as Array<[ReactNode, ReactNode]>) : []),
            ]
          : undefined
      }
    >
      {q.loading ? <p className="muted">Loading the payment…</p> : null}
      {e && !d ? <PanelError error={q.error} onRetry={() => void q.reload()} service={serviceLabel('payments')} missing="No payment matches this reference" /> : null}
      {d ? (
        <>
          <div className="fin-one" role="group" aria-label="Charge and refund check for this payment">
            <div>
              <span className="k">Charge lines</span>
              <b className="num">{fmtCount(charges.length)}</b>
              <span className="m">{rupees(charges.reduce((n, l) => n + l.amountPaise, 0))}</span>
            </div>
            <div>
              <span className="k">Refund lines</span>
              <b className="num">{fmtCount(refunds.length)}</b>
              <span className="m">{rupees(refunds.reduce((n, l) => n + l.amountPaise, 0))}</span>
            </div>
            <div>
              <span className="k">Net for this payment</span>
              <b className="num">{rupees(d.ledger.reduce((n, l) => n + l.amountPaise, 0))}</b>
              <span className="m">{d.intent.status === 'DUPLICATE' ? 'charged and refunded: nets to zero' : d.intent.status === 'CAPTURED' ? 'one charge, counted once' : ''}</span>
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {candidateId ? (
              <Btn size="sm" variant="outline" onClick={() => onShowCandidate(candidateId)}>
                Show every ledger line of this candidate
              </Btn>
            ) : null}
            <CopyRef text={d.intent.id} label="payment reference" withText />
            {candidateId ? <CopyRef text={candidateId} label="candidate reference" withText /> : null}
          </div>
          <h5 className="fin-h5">What happened, in order</h5>
          <Timeline items={items} />
        </>
      ) : null}
    </AuditDrawer>
  );
}

const CALLBACK_WORD: Record<string, string> = { 'payment.captured': 'paid', 'payment.failed': 'failed', 'refund.processed': 'refund processed' };

function timelineOf(d: IntentDetail): TimelineItem[] {
  const out: Array<TimelineItem & { t: number }> = [];
  const t = (s: string | null | undefined): number => (s ? Date.parse(s) : 0);
  out.push({ t: t(d.intent.createdAt), when: fmtLong(d.intent.createdAt, true), what: `Payment started for ${rupees(d.intent.amountPaise)}`, more: d.intent.orderId ? `Attempt ${d.intent.attempt}. The payment waits until the gateway confirms it.` : 'Waiting for the gateway to take the order.', state: 'done' });
  for (const c of d.callbacks ?? []) {
    out.push({ t: t(c.receivedAt), when: fmtLong(c.receivedAt, true), what: `The gateway sent a confirmation message: ${CALLBACK_WORD[c.type] ?? eventLabel(c.type).toLowerCase()}`, more: `${c.deliveries > 1 ? `It arrived ${c.deliveries} times; the repeats were recognised and moved no money. ` : 'It arrived once. '}A confirmation message only prompts a check; it never moves money by itself.`, state: '' });
  }
  if ((d.verifyAttempts ?? 0) > 0 || d.gatewayStatus) {
    out.push({ t: Math.max(t(d.intent.createdAt), ...(d.callbacks ?? []).map((c) => t(c.receivedAt))) + 1, when: 'Status check', what: `The gateway’s own status check says: ${d.gatewayStatus ? statusLabel(d.gatewayStatus).toLowerCase() : 'no answer yet'}`, more: `Asked ${fmtCount(d.verifyAttempts ?? 0)} time${d.verifyAttempts === 1 ? '' : 's'}. The status check decides; the confirmation message only prompts it.`, state: d.gatewayStatus === 'CAPTURED' ? 'done' : d.gatewayStatus === 'FAILED' ? 'bad' : '' });
  }
  if (d.intent.capturedAt) out.push({ t: t(d.intent.capturedAt), when: fmtLong(d.intent.capturedAt, true), what: d.intent.status === 'DUPLICATE' ? 'Paid again: recorded as a duplicate' : 'Recorded as paid', more: d.intent.status === 'DUPLICATE' ? 'The candidate had already paid, so this payment is refunded and the fee still counts once.' : `${rupees(d.intent.capturedAmountPaise)} confirmed by the gateway; one charge line written.`, state: d.intent.status === 'DUPLICATE' ? 'bad' : 'done' });
  if (d.intent.status === 'DISPUTED') out.push({ t: t(d.intent.createdAt) + 5, when: 'Now', what: 'In dispute: waiting for finance', more: plainText(d.disputeDetail) || 'The confirmation message and the status check disagree.', state: 'bad' });
  if (d.intent.status === 'WAIVED') out.push({ t: t(d.ledger[0]?.createdAt), when: d.ledger[0] ? fmtLong(d.ledger[0].createdAt, true) : undefined, what: 'Fee waived', more: 'No money moved; the ledger records a waiver line.', state: 'done' });
  for (const l of d.ledger) {
    out.push({ t: t(l.createdAt) + 1, when: fmtLong(l.createdAt, true), what: `Ledger line ${l.seq}: ${l.kind.toLowerCase()} ${l.kind === 'WAIVER' ? '(no money)' : rupees(l.amountPaise, { signed: true })}`, more: l.reason ? (l.kind === 'WAIVER' ? humanCategory(l.reason) : reasonText(l.reason)) : undefined, state: '' });
  }
  for (const r of d.refunds) {
    out.push({ t: t(r.requestedAt), when: fmtLong(r.requestedAt, true), what: `Refund requested: ${rupees(r.amountPaise)} (${reasonText(r.reason).toLowerCase()})`, more: r.status === 'PROCESSED' ? `Processed${r.processedAt ? ` ${fmtLong(r.processedAt)}` : ''}; one refund line in the ledger.` : r.status === 'PENDING' ? 'Waiting for the gateway; tried again under the same reference, so it cannot be refunded twice.' : 'Rejected by the gateway.', state: r.status === 'PROCESSED' ? 'done' : r.status === 'REJECTED' ? 'bad' : '' });
  }
  return out.sort((a, b) => a.t - b.t).map(({ t: _t, ...rest }) => rest);
}



export default function Finance() {
  return (
    <ExamGate>
      <FinanceDesk />
    </ExamGate>
  );
}
