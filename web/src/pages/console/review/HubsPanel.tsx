import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import { fmtBytes, fmtCount } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Alert, Btn, Field, Meter, Panel } from '../../../ui/comp';
import { DataTable, PanelError, ShortId, StatusTag } from '../kit';
import type { Col } from '../kit';
import { RuleLine, Stamp } from '../deskkit/kit';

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
  uploadId: string;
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
    { key: 'hub', header: 'Hub', cell: (h) => <b>{h.hubId}</b>, sort: (h) => h.hubId, nowrap: true },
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
        if (open.length) return <StatusTag status="RECEIVING" tone="warn" title={`${open.length} batch(es) still receiving: ${fmtCount(open.reduce((s, x) => s + x.missing, 0))} sheets to come`} />;
        return <StatusTag status="COMPLETE" />;
      },
      sort: (h) => (data[h.hubId]?.batches?.some((x) => x.state === 'OPEN') ? 0 : 1),
    },
  ];

  const hub = hubs?.find((h) => h.hubId === hubId) ?? null;
  const batches = hubId ? data[hubId]?.batches : undefined;
  const batch = batches?.find((b) => b.batchId === batchId) ?? null;

  return (
    <div className="dk-stackp">
      <Panel title="Hubs" icon="building" dense>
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
              <b>Receiving</b>: a batch is still open and sheets are still arriving. <b>Complete</b>: every expected sheet is stored. <b>Already received</b>: a hub that uploads the same sheet again is told so and nothing is stored twice.
            </span>
          }
        />
      </Panel>

      {hub ? (
        <Panel
          title={`${hub.hubId}: batches`}
          icon="layers"
          dense
          actions={
            <Btn size="sm" variant="ghost" icon="x" onClick={() => setHubId(null)}>
              Close
            </Btn>
          }
        >
          {data[hub.hubId]?.error && !batches ? <PanelError error={data[hub.hubId]!.error} service="Scanning" /> : null}
          <DataTable
            label={`Batches of ${hub.hubId}`}
            rows={batches}
            columns={[
              { key: 'id', header: 'Batch', cell: (b: BatchView) => <b>{b.batchId}</b>, sort: (b: BatchView) => b.batchId, nowrap: true },
              { key: 'state', header: 'State', cell: (b: BatchView) => <StatusTag status={b.state === 'OPEN' ? 'RECEIVING' : 'COMPLETE'} tone={b.state === 'OPEN' ? 'warn' : 'ok'} />, sort: (b: BatchView) => b.state },
              { key: 'exp', header: 'Expected', cell: (b: BatchView) => fmtCount(b.expected), sort: (b: BatchView) => b.expected, align: 'right' },
              { key: 'stored', header: 'Stored', cell: (b: BatchView) => fmtCount(b.stored), sort: (b: BatchView) => b.stored, align: 'right' },
              { key: 'miss', header: 'Missing', cell: (b: BatchView) => (b.missing ? <b>{fmtCount(b.missing)}</b> : <span className="muted">0</span>), sort: (b: BatchView) => b.missing, align: 'right' },
              {
                key: 'dup',
                header: 'Already received',
                cell: (b: BatchView) =>
                  b.duplicatesIgnored >= b.expected && b.expected > 0 ? (
                    <span className="wb-tag info" title="Every sheet of this batch was sent a second time and recognised">
                      whole batch again
                    </span>
                  ) : b.duplicatesIgnored ? (
                    fmtCount(b.duplicatesIgnored)
                  ) : (
                    <span className="muted">0</span>
                  ),
                sort: (b: BatchView) => b.duplicatesIgnored,
                align: 'right',
              },
              { key: 'conf', header: 'Conflicts', cell: (b: BatchView) => (b.conflicts ? <b>{b.conflicts}</b> : <span className="muted">0</span>), sort: (b: BatchView) => b.conflicts, align: 'right' },
              { key: 'start', header: 'Started', cell: (b: BatchView) => <Stamp at={b.createdAt} />, sort: (b: BatchView) => Date.parse(b.createdAt), nowrap: true },
              { key: 'done', header: 'Completed', cell: (b: BatchView) => <Stamp at={b.completedAt} empty="not yet" />, sort: (b: BatchView) => (b.completedAt ? Date.parse(b.completedAt) : null), nowrap: true },
            ]}
            rowKey={(b) => b.batchId}
            pageSize={0}
            maxHeight={320}
            onRowClick={(b) => setBatchId(b.batchId)}
            selectedKey={batchId}
            emptyTitle="This hub has not started a batch"
          />
          {batch ? <BatchDetail examId={examId} batch={batch} /> : <p className="dk-sub" style={{ marginTop: 8 }}>Open a batch to see which sheets are stored and how a broken upload resumes.</p>}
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
  const pct = b.expected ? b.stored / b.expected : 0;
  return (
    <div className="wb-batch">
      <h4>
        {b.batchId} <StatusTag status={b.state === 'OPEN' ? 'RECEIVING' : 'COMPLETE'} tone={b.state === 'OPEN' ? 'warn' : 'ok'} />
      </h4>
      <div className="wb-batch-meter">
        <Meter value={pct} tone={b.state === 'OPEN' ? 'sun' : 'ok'} label="Sheets stored of expected" />
        <span className="num">
          {fmtCount(b.stored)} of {fmtCount(b.expected)} stored{b.missing ? ` · ${fmtCount(b.missing)} to come` : ''}
        </span>
      </div>
      {b.state === 'OPEN' ? (
        <RuleLine icon="refresh">
          <b>Resuming a broken upload:</b> the hub posts this batch again and is told the {fmtCount(b.stored)} roll numbers already stored, so it sends only the {fmtCount(b.missing)} missing. Re-posting never resets the batch, and a sheet already stored is answered “already received”, never stored twice.
        </RuleLine>
      ) : b.duplicatesIgnored ? (
        <RuleLine icon="shield-check">
          {fmtCount(b.duplicatesIgnored)} sheets were sent again after this batch was stored. Each was recognised by its checksum and ignored: <b>already received</b>, nothing was stored twice.
        </RuleLine>
      ) : null}
      {q.error && !q.data ? <PanelError error={q.error} service="Scanning" /> : null}
      {rolls.length ? (
        <>
          <p className="dk-h" style={{ marginTop: 10 }}>
            Stored roll numbers {q.data?.storedRollsTruncated ? '(first part of a long list)' : ''}
          </p>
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
        </>
      ) : null}
    </div>
  );
}

/** One upload session: how far the server has the bytes, which is exactly where a hub whose connection broke carries on. */
function UploadLookup() {
  const [id, setId] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const q = useApi<UploadView>(asked ? `/api/v1/uploads/${encodeURIComponent(asked)}` : null);
  return (
    <Panel title="Where is an upload up to?" icon="upload" dense>
      <form
        className="dk-inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          setAsked(id.trim() || null);
        }}
      >
        <Field label="Upload id" hint="The id a hub received when it started a sheet upload.">
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" className="mono" spellCheck={false} />
        </Field>
        <Btn type="submit" icon="search" disabled={!id.trim()}>
          Look up
        </Btn>
      </form>
      {asked ? (
        <div style={{ marginTop: 12 }}>
          {q.error && !q.data ? <PanelError error={q.error} service="Scanning" missing="No upload session has that id." /> : null}
          {q.data ? (
            <div className="wb-upload">
              <Meter value={q.data.size ? q.data.offset / q.data.size : 0} tone="sun" label="Bytes the server holds" />
              <p>
                <b>{q.data.rollNo}</b> from {q.data.hubId} · batch {q.data.batchId} · <ShortId id={q.data.uploadId} label="upload id" /> · <StatusTag status={q.data.status} tone={q.data.status === 'COMPLETE' ? 'ok' : 'warn'} />
              </p>
              <p>
                The server holds <b className="num">{fmtBytes(q.data.offset)}</b> of <b className="num">{fmtBytes(q.data.size)}</b> ({fmtCount(q.data.offset)} of {fmtCount(q.data.size)} bytes). A hub whose connection broke asks for this offset and sends the rest from byte {fmtCount(q.data.offset)}; a chunk sent from any other offset is refused, so nothing is ever overwritten.
              </p>
            </div>
          ) : null}
        </div>
      ) : (
        <Alert tone="info">Paste an upload id to see how many bytes of that sheet the server already holds: the resume point.</Alert>
      )}
    </Panel>
  );
}
