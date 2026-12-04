import { useMemo, useState } from 'react';
import { fmtCount } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Panel } from '../../../ui/comp';
import { DataTable } from '../kit';
import type { Col } from '../kit';
import { Note, Tag, Callout as Alert } from '../review/calm';
import { isReadable, notifiedState } from './types';
import type { DeptList, DeptRow, Manifest, Notified } from './types';
import type { SelectionDelta } from './Changes';

const LABEL: Record<Notified, { label: string; tone?: 'warn' | 'bad'; hint: string }> = {
  DELIVERED: { label: 'Notified', hint: 'On its feed, and the notice reached its server' },
  RETRYING: { label: 'Waiting for delivery', hint: 'On its feed; the notice has not reached its server yet and is tried again until it does' },
  DEAD: { label: 'Could not deliver', tone: 'bad', hint: 'On its feed, but delivery to its server gave up; the department can still collect it from the feed' },
  NOT_YET: { label: 'Not yet', hint: 'This revision is not on its feed yet' },
};

type Filter = 'ALL' | Notified;

/** For a published revision: which departments have it on their feed, and whose server it has reached. A department that was down still gets it, in order, when it comes back. */
export function DepartmentsPanel({ path, r, delta }: { path: (s: string) => string | null; r: Manifest; delta: SelectionDelta | null }) {
  const published = isReadable(r);
  const q = useApi<DeptList>(published ? path('/departments') : null, { pollMs: published ? 8000 : null });
  const [filter, setFilter] = useState<Filter>('ALL');
  const rows = q.data?.departments;
  const state = useMemo(() => new Map((rows ?? []).map((d) => [d.deptId, notifiedState(d, r.revision)])), [rows, r.revision]);
  const count = (s: Notified) => (rows ?? []).filter((d) => state.get(d.deptId) === s).length;
  const affected = useMemo(() => new Map((delta?.depts ?? []).map((d) => [d.deptId, d])), [delta]);
  const shown = useMemo(() => (rows ?? []).filter((d) => filter === 'ALL' || state.get(d.deptId) === filter), [rows, filter, state]);

  if (!published) {
    return (
      <Panel title={`Departments notified of revision ${r.revision}`} dense>
        <p className="dk-sub" style={{ margin: 0 }}>
          Departments are notified at the minute the revision goes live, not before: each receives its selected candidates in merit order and, for a correction, who was added and removed and why.
        </p>
      </Panel>
    );
  }

  const cols: Array<Col<DeptRow>> = [
    { key: 'name', header: 'Department', cell: (d) => <b>{d.name}</b>, sort: (d) => d.name },
    {
      key: 'chg',
      header: 'Selection changed',
      cell: (d) => {
        const a = affected.get(d.deptId);
        if (!delta) return <span className="muted">{r.previousRevision ? '…' : '—'}</span>;
        return a ? (
          <span className="num nowrap">
            +{fmtCount(a.gained)} / −{fmtCount(a.lost)}
          </span>
        ) : (
          <span className="muted">no change</span>
        );
      },
      sort: (d) => (affected.get(d.deptId)?.gained ?? 0) + (affected.get(d.deptId)?.lost ?? 0),
      hide: r.previousRevision ? undefined : 'md',
    },
    { key: 'feed', header: 'On its feed', cell: (d) => (d.feed.latestRevision ? `up to revision ${d.feed.latestRevision}` : <span className="muted">empty</span>), sort: (d) => d.feed.latestRevision ?? 0, nowrap: true },
    {
      key: 'st',
      header: 'Delivery',
      cell: (d) => {
        const s = state.get(d.deptId)!;
        return <Tag tone={LABEL[s].tone} title={LABEL[s].hint}>{LABEL[s].label}</Tag>;
      },
      sort: (d) => state.get(d.deptId) ?? '',
    },
    {
      key: 'counts',
      header: 'Delivered · waiting · failed',
      cell: (d) => (
        <span className="num nowrap">
          {fmtCount(d.deliveries.delivered)} · {d.deliveries.pending ? <b>{fmtCount(d.deliveries.pending)}</b> : '0'} · {d.deliveries.dead ? <b>{fmtCount(d.deliveries.dead)}</b> : '0'}
        </span>
      ),
      sort: (d) => d.deliveries.pending + d.deliveries.dead,
      hide: 'md',
    },
  ];

  const chip = (f: Filter, label: string, n: number) => (
    <li key={f}>
      <button type="button" className={`dk-chip ${n === 0 && f !== 'ALL' ? 'zero' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
        {label} <b>{fmtCount(n)}</b>
      </button>
    </li>
  );

  return (
    <Panel title={`Departments notified of revision ${r.revision}`} dense>
      <Note>
        <b>A department whose server was down still gets it.</b> The revision is on every department’s feed, in order, from the minute it goes live. Delivery to its server is tried again for about three days before it is given up, and the feed can be collected at any time.
      </Note>
      {q.error && !rows ? (
        <Alert tone="warn" title="Department delivery cannot be read">
          The department notifications did not answer.{' '}
          <button type="button" className="linkbtn" onClick={() => void q.reload()}>
            Try again
          </button>
        </Alert>
      ) : !rows ? (
        <div className="skel" style={{ height: 120, marginTop: 10 }} />
      ) : (
        <>
          <ul className="dk-chips" aria-label="Filter by delivery state" style={{ margin: '10px 0' }}>
            {chip('ALL', 'All', rows.length)}
            {chip('RETRYING', 'Waiting', count('RETRYING'))}
            {chip('DEAD', 'Could not deliver', count('DEAD'))}
            {chip('NOT_YET', 'Not yet', count('NOT_YET'))}
            {chip('DELIVERED', 'Notified', count('DELIVERED'))}
          </ul>
          <DataTable
            label={`Delivery of revision ${r.revision} per department`}
            rows={shown}
            columns={cols}
            rowKey={(d) => d.deptId}
            refreshing={q.refreshing}
            pageSize={0}
            maxHeight={320}
            searchPlaceholder="Find a department…"
            csv={`departments-notified-revision-${r.revision}`}
            emptyTitle="No department in this state"
          />
        </>
      )}
    </Panel>
  );
}
