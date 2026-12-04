import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import { fmtBytes, fmtCount } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Btn, Field, Panel } from '../../../ui/comp';
import { DataTable, PanelError } from '../kit';
import type { Col } from '../kit';
import { Stamp } from '../deskkit/kit';
import { Callout as Alert, More, Note, Tag } from './calm';
import { hubName } from './types';

export interface HubSummary {
  hubId: string;
  batches: number;
  sheetsStored: number;
  duplicatesIgnored: number;
}
interface BatchView {
  hubId: string;
  batchId: string;
  state: 'OPEN' | 'COMPLETE';
  expected: number;
  stored: number;
  missing: number;
  duplicatesIgnored: number;
  conflicts: number;
  createdAt: string;
  completedAt: string | null;
  storedRolls?: string[];
  storedRollsTruncated?: boolean;
}
interface UploadView {
  hubId: string;
  batchId: string;
  rollNo: string;
  size: number;
  offset: number;
  state: string;
  status: string;
}

type HubData = { key: string; batches?: BatchView[]; error?: unknown };
const keyOf = (h: HubSummary): string => `${h.sheetsStored}:${h.batches}:${h.duplicatesIgnored}`;
const stateWord = (s: BatchView['state']): string => (s === 'OPEN' ? 'Receiving' : 'Complete');

/** The batch list of every hub, fetched four at a time and again only when that hub's counts change. */
function useHubBatches(examId: string, hubs: HubSummary[] | undefined): Record<string, HubData> {
  const cache = useRef(new Map<string, HubData>());
  const [, tick] = useState(0);
  useEffect(() => {
    cache.current.clear();
    tick((n) => n + 1);
  }, [examId]);
  useEffect(() => {
    if (!hubs) return;
    const need = hubs.filter((h) => cache.current.get(h.hubId)?.key !== keyOf(h));
    if (!need.length) return;
    let i = 0;
    let dead = false;
    const worker = async () => {
      while (!dead && i < need.length) {
        const h = need[i++]!;
        try {
          const r = await api<{ batches: BatchView[] }>(`/api/v1/hubs/${encodeURIComponent(h.hubId)}/batches?examId=${encodeURIComponent(examId)}`);
          cache.current.set(h.hubId, { key: keyOf(h), batches: r.batches });
        } catch (e) {
          cache.current.set(h.hubId, { key: keyOf(h), error: e });
        }
        if (!dead) tick((n) => n + 1);
      }
    };
    void Promise.all([worker(), worker(), worker(), worker()]);
    return () => {
      dead = true;
    };
  }, [examId, hubs]);
  return Object.fromEntries(cache.current);
}

const lastTouch = (b: BatchView): number => Date.parse(b.completedAt ?? b.createdAt);

export function HubsPanel({ examId, hubs }: { examId: string; hubs: HubSummary[] | undefined }) {
  const data = useHubBatches(examId, hubs);
  const [hubId, setHubId] = useState<string | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);

  const cols: Array<Col<HubSummary>> = [
    { key: 'hub', header: 'Hub', cell: (h) => <b>{hubName(h.hubId)}</b>, sort: (h) => h.hubId, nowrap: true },
    { key: 'batches', header: 'Batches', cell: (h) => fmtCount(h.batches), sort: (h) => h.batches, align: 'right' },
    { key: 'stored', header: 'Sheets stored', cell: (h) => fmtCount(h.sheetsStored), sort: (h) => h.sheetsStored, align: 'right' },
    {
      key: 'dup',
      header: 'Already received',
      title: 'Sheets this hub sent again that were stored before: ignored, never stored twice',
      cell: (h) => (h.duplicatesIgnored ? fmtCount(h.duplicatesIgnored) : <span className="muted">0</span>),
      sort: (h) => h.duplicatesIgnored,
      align: 'right',
    },
    {
      key: 'last',
      header: 'Last upload',
      cell: (h) => {
        const b = data[h.hubId]?.batches;
        if (!b) return <span className="muted">{data[h.hubId]?.error ? 'unavailable' : '…'}</span>;
        return b.length ? <Stamp at={Math.max(...b.map(lastTouch))} /> : <span className="muted">—</span>;
      },
      sort: (h) => Math.max(0, ...(data[h.hubId]?.batches ?? []).map(lastTouch)),
      nowrap: true,
    },
    {
      key: 'state',
      header: 'State',
      cell: (h) => {
        const b = data[h.hubId]?.batches;
        if (!b) return <span className="muted">…</span>;
        const open = b.filter((x) => x.state === 'OPEN');
        if (open.length) return <Tag title={`${open.length} batch(es) still receiving: ${fmtCount(open.reduce((s, x) => s + x.missing, 0))} sheets to come`}>Receiving</Tag>;
        return <Tag>Complete</Tag>;
      },
      sort: (h) => (data[h.hubId]?.batches?.some((x) => x.state === 'OPEN') ? 0 : 1),
    },
  ];

  const hub = hubs?.find((h) => h.hubId === hubId) ?? null;
  const batches = hubId ? data[hubId]?.batches : undefined;
  const batch = batches?.find((b) => b.batchId === batchId) ?? null;

  return (
    <div className="dk-stackp">
      <Panel title="Hubs" dense>
        <DataTable
          label="Scanning hubs"
          rows={hubs}
          columns={cols}
          rowKey={(h) => h.hubId}
          pageSize={0}
          maxHeight={420}
          searchPlaceholder="Find a hub…"
          initialSort={{ key: 'hub', dir: 'asc' }}
          onRowClick={(h) => {
            setHubId(h.hubId);
            setBatchId(null);
          }}
          selectedKey={hubId}
          csv="scanning-hubs"
          footer={
            <span className="muted">
              <b>Receiving</b>: sheets are still arriving. <b>Complete</b>: every expected sheet is stored. <b>Already received</b>: sheets a hub sent again; they are recognised and never stored twice. Select a hub to see its batches.
            </span>
          }
        />
      </Panel>

      {hub ? (
        <Panel
          title={`${hubName(hub.hubId)}: batches`}
          dense
          actions={
            <Btn size="sm" variant="ghost" onClick={() => setHubId(null)}>
              Close
            </Btn>
          }
        >
          {data[hub.hubId]?.error && !batches ? <PanelError error={data[hub.hubId]!.error} service="Answer-sheet scanning" /> : null}
          <DataTable
            label={`Batches of ${hubName(hub.hubId)}`}
            rows={batches}
            columns={[
              { key: 'id', header: 'Batch', cell: (b: BatchView) => <b>{b.batchId}</b>, sort: (b: BatchView) => b.batchId, nowrap: true },
              { key: 'state', header: 'State', cell: (b: BatchView) => <Tag>{stateWord(b.state)}</Tag>, sort: (b: BatchView) => b.state },
              { key: 'stored', header: 'Stored of expected', cell: (b: BatchView) => `${fmtCount(b.stored)} of ${fmtCount(b.expected)}`, sort: (b: BatchView) => b.stored, align: 'right', nowrap: true, csv: (b: BatchView) => b.stored },
              { key: 'exp', header: 'Expected', cell: (b: BatchView) => fmtCount(b.expected), sort: (b: BatchView) => b.expected, csvOnly: true },
              { key: 'miss', header: 'Still to come', cell: (b: BatchView) => (b.missing ? <b>{fmtCount(b.missing)}</b> : <span className="muted">0</span>), sort: (b: BatchView) => b.missing, align: 'right' },
              {
                key: 'dup',
                header: 'Already received',
                cell: (b: BatchView) =>
                  b.duplicatesIgnored >= b.expected && b.expected > 0 ? (
                    <Tag title="Every sheet of this batch was sent a second time and recognised">Whole batch sent again</Tag>
                  ) : b.duplicatesIgnored ? (
                    fmtCount(b.duplicatesIgnored)
                  ) : (
                    <span className="muted">0</span>
                  ),
                sort: (b: BatchView) => b.duplicatesIgnored,
                align: 'right',
              },
              { key: 'conf', header: 'Two uploads', title: 'Sheets for which a different second image arrived', cell: (b: BatchView) => (b.conflicts ? <b>{b.conflicts}</b> : <span className="muted">0</span>), sort: (b: BatchView) => b.conflicts, align: 'right' },
              { key: 'start', header: 'Started', cell: (b: BatchView) => <Stamp at={b.createdAt} />, sort: (b: BatchView) => Date.parse(b.createdAt), nowrap: true, hide: 'lg' },
              { key: 'done', header: 'Completed', cell: (b: BatchView) => <Stamp at={b.completedAt} empty="not yet" />, sort: (b: BatchView) => (b.completedAt ? Date.parse(b.completedAt) : null), nowrap: true },
            ]}
            rowKey={(b) => b.batchId}
            pageSize={0}
            maxHeight={320}
            onRowClick={(b) => setBatchId(b.batchId)}
            selectedKey={batchId}
            emptyTitle="This hub has not started a batch"
          />
          {batch ? <BatchDetail examId={examId} batch={batch} /> : <p className="dk-sub" style={{ marginTop: 8 }}>Open a batch to see which sheets are stored and how a broken upload carries on.</p>}
        </Panel>
      ) : null}

      <UploadLookup />
    </div>
  );
}

function BatchDetail({ examId, batch }: { examId: string; batch: BatchView }) {
  const q = useApi<BatchView>(`/api/v1/hubs/${encodeURIComponent(batch.hubId)}/batches/${encodeURIComponent(batch.batchId)}?examId=${encodeURIComponent(examId)}`, { pollMs: batch.state === 'OPEN' ? 5000 : null });
  const b = q.data ?? batch;
  const [all, setAll] = useState(false);
  const rolls = q.data?.storedRolls ?? [];
  const shown = useMemo(() => (all ? rolls : rolls.slice(0, 48)), [all, rolls]);
  return (
    <div className="wb-batch">
      <h4>
        Batch {b.batchId}: {stateWord(b.state).toLowerCase()}
      </h4>
      <p className="num">
        {fmtCount(b.stored)} of {fmtCount(b.expected)} sheets stored{b.missing ? `, ${fmtCount(b.missing)} still to come` : ''}.
      </p>
      {b.state === 'OPEN' ? (
        <Note>
          <b>How a broken upload carries on:</b> the hub sends this batch’s details again and is told the {fmtCount(b.stored)} roll numbers already stored, so it sends only the {fmtCount(b.missing)} that are missing. Sending the batch again never resets it, and a sheet already stored is answered “already received”, never stored twice.
        </Note>
      ) : b.duplicatesIgnored ? (
        <Note>
          {fmtCount(b.duplicatesIgnored)} sheets were sent again after this batch was stored. Each was recognised by its checksum and ignored: <b>already received</b>, nothing was stored twice.
        </Note>
      ) : null}
      {q.error && !q.data ? <PanelError error={q.error} service="Answer-sheet scanning" /> : null}
      {rolls.length ? (
        <More summary={`Stored roll numbers (${fmtCount(rolls.length)}${q.data?.storedRollsTruncated ? ', the first part of a long list' : ''})`}>
          <div className="wb-rolls">
            {shown.map((r) => (
              <code key={r}>{r}</code>
            ))}
          </div>
          {rolls.length > 48 ? (
            <Btn size="sm" variant="ghost" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${fmtCount(rolls.length)}`}
            </Btn>
          ) : null}
        </More>
      ) : null}
    </div>
  );
}

/** One upload in progress: how far the server has the bytes, which is exactly where a hub whose connection broke carries on. */
function UploadLookup() {
  const [id, setId] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const q = useApi<UploadView>(asked ? `/api/v1/uploads/${encodeURIComponent(asked)}` : null);
  return (
    <More summary="Check how far one upload has got">
      <Panel title="Where an upload will carry on from" dense>
        <form
          className="dk-inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            setAsked(id.trim() || null);
          }}
        >
          <Field label="Upload reference" hint="The reference a hub was given when it started a sheet upload.">
            <input value={id} onChange={(e) => setId(e.target.value)} placeholder="paste the reference" className="mono" spellCheck={false} autoComplete="off" />
          </Field>
          <Btn type="submit" disabled={!id.trim()}>
            Look up
          </Btn>
        </form>
        {asked ? (
          <div style={{ marginTop: 12 }}>
            {q.error && !q.data ? <PanelError error={q.error} service="Answer-sheet scanning" missing="No upload has that reference." /> : null}
            {q.data ? (
              <div className="wb-upload">
                <p>
                  Sheet <b>{q.data.rollNo}</b> from {hubName(q.data.hubId)}, batch {q.data.batchId}: {q.data.status === 'COMPLETE' ? 'complete' : 'in progress'}.
                </p>
                <p>
                  The server holds <b className="num">{fmtBytes(q.data.offset)}</b> of <b className="num">{fmtBytes(q.data.size)}</b> ({fmtCount(q.data.offset)} of {fmtCount(q.data.size)} bytes). A hub whose connection broke asks for this point and sends the rest from byte {fmtCount(q.data.offset)}; a part sent from any other point is refused, so nothing is ever overwritten.
                </p>
              </div>
            ) : null}
          </div>
        ) : (
          <Alert tone="info">Paste an upload reference to see how many bytes of that sheet the server already holds: the point it carries on from.</Alert>
        )}
      </Panel>
    </More>
  );
}
