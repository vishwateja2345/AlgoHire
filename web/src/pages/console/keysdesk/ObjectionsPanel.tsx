import { useState } from 'react';
import { api, fmtInr } from '../../../lib/api';
import { fmtCount } from '../../../lib/format';
import { useDebounced } from '../../../lib/hooks';
import { statusLabel } from '../../../lib/labels';
import { Btn, KV, Panel } from '../../../ui/comp';
import { Drawer } from '../../../ui/dialog';
import { Consequences, DataTable, FilterBar, FilterField, useCan, useConfirmed, useCursorList } from '../kit';
import { Stamp } from '../deskkit/kit';
import { Callout, H, Note, Outcome, Summary, Tag } from '../review/calm';
import { SHIFTS } from './types';
import type { Contested, KeyVersion, ObjStatus, ObjSummary, Objection } from './types';

const STATUSES: ObjStatus[] = ['AWAITING_PAYMENT', 'FILED', 'UPHELD', 'REJECTED'];

const splitOf = (c: Contested): string =>
  ([[c.upheld, 'upheld'], [c.rejected, 'not upheld'], [c.filed, 'filed'], [c.awaitingPayment, 'awaiting payment']] as const)
    .filter(([n]) => n > 0)
    .map(([n, l]) => `${fmtCount(n)} ${l}`)
    .join(', ');

const TOP = 10;

/** The questions that drew the most objections, ranked. Selecting one lists its objections below. */
function ContestedTable({ list, onPick }: { list: Contested[]; onPick: (shift: number, q: number) => void }) {
  const top = [...list].sort((a, b) => b.total - a.total || a.shift - b.shift || a.q - b.q).slice(0, TOP);
  if (!top.length) return <p className="dk-sub">No question has drawn an objection yet.</p>;
  return (
    <div className="table-wrap">
      <table className="dt dense">
        <caption className="sr-only">Most contested questions</caption>
        <thead>
          <tr>
            <th scope="col">Question</th>
            <th scope="col" className="r">
              Objections
            </th>
            <th scope="col">So far</th>
          </tr>
        </thead>
        <tbody>
          {top.map((c) => (
            <tr key={`${c.shift}:${c.q}`}>
              <td>
                <button type="button" className="linkbtn" onClick={() => onPick(c.shift, c.q)}>
                  Shift {c.shift}, question {c.q}
                </button>
              </td>
              <td className="r">
                <b className="num">{fmtCount(c.total)}</b>
              </td>
              <td className="muted">{splitOf(c)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ObjectionsPanel({ path, summary, error, onRetry, latest, feePaise, onChanged }: { path: (s: string) => string | null; summary: ObjSummary | undefined; error: unknown; onRetry: () => void; latest: KeyVersion | undefined; feePaise: number; onChanged: () => void }) {
  const canEdit = useCan('key_expert');
  const { run, busy } = useConfirmed();
  const [status, setStatus] = useState('');
  const [shift, setShift] = useState('');
  const [qText, setQText] = useState('');
  const q = useDebounced(qText, 300);
  const [open, setOpen] = useState<Objection | null>(null);
  const [result, setResult] = useState<null | { keyVersion: number; decided: number; upheld: number; rejected: number }>(null);

  const list = useCursorList<Objection, string>(
    async (cursor, signal) => {
      const p = path(`/objections?limit=100${status ? `&status=${status}` : ''}${shift ? `&shift=${shift}` : ''}${/^\d+$/.test(q) ? `&q=${q}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!p) return { items: [], next: null };
      const r = await api<{ items: Objection[]; nextCursor: string | null }>(p, { signal });
      return { items: r.items, next: r.nextCursor };
    },
    [status, shift, q, path('/objections')],
    { enabled: !!path('/objections') },
  );

  const s = summary;
  const filed = s?.byStatus.FILED ?? 0;
  const upheld = s?.byStatus.UPHELD ?? 0;

  const decide = async () => {
    if (!latest) return;
    const res = await run(
      {
        title: `Decide the filed objections against version ${latest.version}?`,
        confirmLabel: 'Run the decision',
        body: (
          <Consequences
            lead={`${fmtCount(filed)} objections are filed and undecided.`}
            items={[
              <>
                <b>The rule:</b> an objection is upheld if and only if its question’s key entry differs between the version it was filed against and version {latest.version}. Otherwise it is not upheld.
              </>,
              `Each objection is decided exactly once; running this again never decides one twice.`,
              `Every upheld objection triggers a refund of ${fmtInr(feePaise)}, once. Objections that are not upheld are not refunded.`,
            ]}
          />
        ),
      },
      () => api<{ keyVersion: number; decided: number; upheld: number; rejected: number }>(path('/objections/decide')!, { method: 'POST', body: { keyVersion: latest.version } }),
      { errorPrefix: 'Could not run the decision' },
    );
    if (res.ok) {
      setResult(res.value);
      onChanged();
      void list.reload();
    }
  };

  return (
    <div className="dk-stackp">
      <Note>
        <b>The decision rule.</b> An objection is <b>upheld if and only if</b> the question’s key entry changed in the revised version (a different answer, an extra accepted answer, or the question dropped) compared with the version it was filed against. Otherwise it is <b>not upheld</b>. There is no discretion and each objection is decided exactly once.
      </Note>

      <Panel title="Where objections stand" dense>
        {error && !s ? (
          <Callout tone="warn" title="The objection figures are not available right now">
            Nothing was lost; the list below may still work.{' '}
            <button type="button" className="linkbtn" onClick={onRetry}>
              Try again
            </button>
          </Callout>
        ) : s ? (
          <>
            <Summary
              label="Objections by state"
              items={[
                { label: 'Filed, waiting for a decision', value: fmtCount(s.byStatus.FILED) },
                { label: 'Upheld', value: fmtCount(s.byStatus.UPHELD) },
                { label: 'Not upheld', value: fmtCount(s.byStatus.REJECTED) },
                { label: 'Awaiting payment', value: fmtCount(s.byStatus.AWAITING_PAYMENT) },
              ]}
            />
            <p className="ky-refunds">
              Refunds triggered: <b className="num">{fmtCount(upheld)} upheld × {fmtInr(feePaise)} = {fmtInr(upheld * feePaise)}</b>, each exactly once.
            </p>
          </>
        ) : (
          <div className="skel" style={{ height: 96 }} />
        )}

        <div className="ky-decide">
          <H>Decide the filed objections</H>
          <p className="dk-sub">A revised key decides every filed objection when it is published, and finalising decides the rest. Use this to run the decision again for what is still filed.</p>
          {result ? (
            <Outcome title={`Decision against version ${result.keyVersion}`} onClose={() => setResult(null)}>
              {result.decided
                ? `${fmtCount(result.decided)} objections decided: ${fmtCount(result.upheld)} upheld, ${fmtCount(result.rejected)} not upheld. Refunds triggered: ${fmtCount(result.upheld)} × ${fmtInr(feePaise)} = ${fmtInr(result.upheld * feePaise)}, once each.`
                : 'Nothing was waiting: no objection is filed and undecided.'}
            </Outcome>
          ) : null}
          <div className="row">
            <Btn onClick={() => void decide()} busy={busy} disabled={!canEdit || !latest || !filed}>
              Decide {fmtCount(filed)} filed against version {latest?.version ?? '—'}
            </Btn>
            {!canEdit ? <span className="dk-sub">Subject experts run decisions.</span> : !filed ? <span className="dk-sub">Nothing is waiting for a decision.</span> : null}
          </div>
        </div>
      </Panel>

      <Panel title="Most contested questions" dense>
        {s ? (
          <ContestedTable
            list={s.mostContested}
            onPick={(sh, qn) => {
              setShift(String(sh));
              setQText(String(qn));
              document.getElementById('ky-objection-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          />
        ) : (
          <div className="skel" style={{ height: 110 }} />
        )}
      </Panel>

      <div id="ky-objection-list">
        <Panel title="All objections" dense>
          <FilterBar
            label="Filter objections"
            active={!!(status || shift || qText)}
            onReset={() => {
              setStatus('');
              setShift('');
              setQText('');
            }}
          >
            <FilterField label="Status">
              <select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                {STATUSES.map((k) => (
                  <option key={k} value={k}>
                    {statusLabel(k)}
                  </option>
                ))}
              </select>
            </FilterField>
            <FilterField label="Shift">
              <select value={shift} onChange={(e) => setShift(e.target.value)}>
                <option value="">All</option>
                {SHIFTS.map((x) => (
                  <option key={x} value={x}>
                    Shift {x}
                  </option>
                ))}
              </select>
            </FilterField>
            <FilterField label="Question">
              <input inputMode="numeric" value={qText} onChange={(e) => setQText(e.target.value.replace(/\D/g, '').slice(0, 3))} placeholder="1–150" style={{ width: 90 }} />
            </FilterField>
          </FilterBar>
          <div style={{ marginTop: 10 }}>
            <DataTable
              label="Objections"
              rows={list.rows}
              error={list.error}
              onRetry={() => void list.reload()}
              service="Answer keys"
              refreshing={list.refreshing}
              columns={[
                { key: 'roll', header: 'Roll number', cell: (o: Objection) => <code>{o.rollNo}</code>, sort: (o: Objection) => o.rollNo, nowrap: true },
                { key: 'shift', header: 'Shift', cell: (o: Objection) => o.shift, sort: (o: Objection) => o.shift, align: 'right' },
                { key: 'q', header: 'Q', cell: (o: Objection) => <b>{o.q}</b>, sort: (o: Objection) => o.q, align: 'right' },
                { key: 'cl', header: 'Claimed', title: 'The answer the candidate says is correct', cell: (o: Objection) => <b>{o.claimed}</b>, sort: (o: Objection) => o.claimed, align: 'center' },
                { key: 'why', header: 'Reason given', cell: (o: Objection) => <span title={o.reason}>{o.reason.length > 58 ? `${o.reason.slice(0, 57)}…` : o.reason}</span>, hide: 'md' },
                { key: 'st', header: 'State', cell: (o: Objection) => <Tag>{statusLabel(o.status)}</Tag>, sort: (o: Objection) => o.status },
                { key: 'agn', header: 'Filed against', cell: (o: Objection) => `Version ${o.filedAgainstVersion}`, sort: (o: Objection) => o.filedAgainstVersion, nowrap: true, hide: 'lg' },
                { key: 'dec', header: 'Decided', cell: (o: Objection) => (o.decidedInVersion ? `In version ${o.decidedInVersion}` : <span className="muted">—</span>), sort: (o: Objection) => o.decidedInVersion, nowrap: true, hide: 'lg' },
                { key: 'at', header: 'Filed', cell: (o: Objection) => <Stamp at={o.createdAt} />, sort: (o: Objection) => Date.parse(o.createdAt), nowrap: true, hide: 'md' },
              ]}
              rowKey={(o) => o.objectionId}
              pageSize={0}
              maxHeight={460}
              onRowClick={setOpen}
              selectedKey={open?.objectionId ?? null}
              more={{ hasMore: list.hasMore, loading: list.loadingMore, error: list.moreError, onMore: () => void list.loadMore(), label: 'Load the next 100' }}
              emptyTitle="No objection matches"
              footer={
                <span className="muted">
                  <b>Awaiting payment</b>: raised, fee not yet captured. <b>Filed</b>: paid, waiting for a decision. <b>Upheld</b>: the key entry changed, fee refunded once. <b>Not upheld</b>: the key entry did not change. Open a row for the full record.
                </span>
              }
            />
          </div>
        </Panel>
      </div>

      <Drawer open={!!open} onClose={() => setOpen(null)} title={open ? `Objection to Shift ${open.shift} · Q${open.q}` : ''}>
        {open ? (
          <div className="stack">
            <KV
              items={[
                ['Roll number', <code key="c">{open.rollNo}</code>],
                ['Claims the answer is', <b key="d">{open.claimed}</b>],
                ['State', <Tag key="e">{statusLabel(open.status)}</Tag>],
                ['Filed against', `Version ${open.filedAgainstVersion}`],
                ['Decided', open.decidedInVersion ? `In version ${open.decidedInVersion}` : 'Not yet'],
                ['Refund', open.status === 'UPHELD' ? `${fmtInr(feePaise)}, once` : open.status === 'REJECTED' ? 'None' : 'Not decided'],
              ]}
            />
            <div>
              <p className="dk-h">The candidate’s reason</p>
              <p style={{ margin: 0 }}>{open.reason}</p>
            </div>
            <div>
              <p className="dk-h">Decision note</p>
              <p style={{ margin: 0 }}>{open.note ?? 'Not decided yet. The note is written when the key version that decides it is published.'}</p>
            </div>
            <ol className="ky-trail">
              <li>
                Raised <Stamp at={open.createdAt} inline />
              </li>
              <li>{open.status === 'AWAITING_PAYMENT' ? 'Waiting for the fee to be paid' : 'Fee paid, objection filed'}</li>
              {open.decidedAt ? (
                <li>
                  Decided <Stamp at={open.decidedAt} inline /> against version {open.decidedInVersion}: {open.status === 'UPHELD' ? 'upheld' : 'not upheld'}
                </li>
              ) : null}
            </ol>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
