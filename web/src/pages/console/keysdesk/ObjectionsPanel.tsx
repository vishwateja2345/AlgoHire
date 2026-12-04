import { useState } from 'react';
import { api, fmtInr } from '../../../lib/api';
import { fmtCount } from '../../../lib/format';
import { useDebounced } from '../../../lib/hooks';
import { Alert, Btn, Field, KV, Panel } from '../../../ui/comp';
import { Drawer } from '../../../ui/dialog';
import { Consequences, DataTable, FilterBar, FilterField, ResultNote, SegBar, ShortId, StatusTag, useCan, useConfirmed, useCursorList } from '../kit';
import { RuleLine, Stamp } from '../deskkit/kit';
import { QN, SHIFTS } from './types';
import type { Contested, KeyVersion, ObjStatus, ObjSummary, Objection } from './types';

const STATUS_TONE: Record<ObjStatus, 'ok' | 'bad' | 'warn' | 'info'> = { AWAITING_PAYMENT: 'warn', FILED: 'info', UPHELD: 'ok', REJECTED: 'bad' };
const STATUS_LABEL: Record<ObjStatus, string> = { AWAITING_PAYMENT: 'Awaiting payment', FILED: 'Filed', UPHELD: 'Upheld', REJECTED: 'Rejected' };

const splitOf = (c: Contested): string =>
  ([[c.upheld, 'upheld'], [c.rejected, 'rejected'], [c.filed, 'filed'], [c.awaitingPayment, 'awaiting payment']] as const)
    .filter(([n]) => n > 0)
    .map(([n, l]) => `${fmtCount(n)} ${l}`)
    .join(', ');

/** One strip per shift, one cell per question, shaded by how many objections it drew (only the most contested 50 questions are known). */
function HeatStrips({ list, onPick }: { list: Contested[]; onPick: (shift: number, q: number) => void }) {
  const max = Math.max(1, ...list.map((c) => c.total));
  const floor = list.length ? Math.min(...list.map((c) => c.total)) : 0;
  return (
    <div className="ky-heat">
      {SHIFTS.map((s) => (
        <div key={s} className="ky-strip">
          <span className="ky-strip-l">Shift {s}</span>
          <div className="ky-cells" role="group" aria-label={`Objections per question, shift ${s}`}>
            {Array.from({ length: QN }, (_, i) => {
              const c = list.find((x) => x.shift === s && x.q === i + 1);
              const t = c?.total ?? 0;
              return (
                <button
                  key={i}
                  type="button"
                  className={t ? 'hot' : ''}
                  tabIndex={t ? 0 : -1}
                  style={t ? { background: `rgba(194, 47, 57, ${(0.22 + 0.78 * (t / max)).toFixed(2)})` } : undefined}
                  title={t ? `Shift ${s} Q${i + 1}: ${fmtCount(t)} objections (${splitOf(c!)})` : `Shift ${s} Q${i + 1}: fewer than ${fmtCount(floor)}`}
                  aria-label={t ? `Shift ${s} question ${i + 1}: ${t} objections` : `Shift ${s} question ${i + 1}`}
                  onClick={() => onPick(s, i + 1)}
                />
              );
            })}
          </div>
          <div className="ky-ticks" aria-hidden="true">
            {[1, 25, 50, 75, 100, 125, 150].map((n) => (
              <span key={n} style={{ left: `${((n - 0.5) / QN) * 100}%` }}>
                {n}
              </span>
            ))}
          </div>
        </div>
      ))}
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
      const p = path(`/objections?limit=100${status ? `&status=${status}` : ''}${shift ? `&shift=${shift}` : ''}${/^\d+$/.test(q) ? `&q=${q}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)!;
      const r = await api<{ items: Objection[]; nextCursor: string | null }>(p, { signal });
      return { items: r.items, next: r.nextCursor };
    },
    [status, shift, q],
  );

  const s = summary;
  const filed = s?.byStatus.FILED ?? 0;
  const upheld = s?.byStatus.UPHELD ?? 0;
  const paid = s?.batches.find((b) => b.status === 'PAID');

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
                <b>The rule:</b> an objection is upheld if and only if its question’s key entry differs between the version it was filed against and version {latest.version}. Otherwise it is rejected.
              </>,
              `Each objection is decided exactly once; running this again never decides one twice.`,
              `Every upheld objection triggers a refund of ${fmtInr(feePaise)}, once. Rejected ones are not refunded.`,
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
      <RuleLine icon="scale">
        <b>The decision rule.</b> An objection is <b>upheld if and only if</b> the question’s key entry changed in the revised version (a different answer, an extra accepted answer, or the question dropped) compared with the version it was filed against. Otherwise it is <b>rejected</b>. There is no discretion and each objection is decided exactly once.
      </RuleLine>

      <div className="dk-two">
        <Panel title="Objections" icon="gavel" dense>
          {error && !s ? (
            <Alert tone="warn" title="Objection summary unavailable">
              The keys service did not answer. The list below may still work.{' '}
              <button type="button" className="linkbtn" onClick={onRetry}>
                Try again
              </button>
            </Alert>
          ) : s ? (
            <>
              <SegBar
                label="Objections by status"
                parts={[
                  { key: 'wait', label: 'Awaiting payment', value: s.byStatus.AWAITING_PAYMENT, tone: 'warn' },
                  { key: 'filed', label: 'Filed', value: s.byStatus.FILED, tone: 'info' },
                  { key: 'up', label: 'Upheld', value: s.byStatus.UPHELD, tone: 'ok' },
                  { key: 'rej', label: 'Rejected', value: s.byStatus.REJECTED, tone: 'bad' },
                ]}
              />
              <KV
                items={[
                  ['Objections', `${fmtCount(s.total)} from ${fmtCount(s.candidates)} candidates`],
                  ['Fees collected', paid ? `${fmtInr(paid.amountPaise)} in ${fmtCount(paid.batches)} paid batches` : '—'],
                  [
                    'Refunds triggered',
                    <span key="r" className="num">
                      <b>{fmtCount(upheld)} upheld × {fmtInr(feePaise)} = {fmtInr(upheld * feePaise)}</b>, each exactly once
                    </span>,
                  ],
                ]}
              />
            </>
          ) : (
            <div className="skel" style={{ height: 120 }} />
          )}
        </Panel>

        <Panel title="Decide filed objections" icon="check-circle" dense>
          <p className="dk-sub" style={{ marginBottom: 8 }}>
            A revised key decides every filed objection when it is published, and finalising decides the rest. Use this to run the decision again for what is still filed.
          </p>
          {result ? (
            <ResultNote title={`Decision against version ${result.keyVersion}`} onClose={() => setResult(null)}>
              {result.decided
                ? `${fmtCount(result.decided)} objections decided: ${fmtCount(result.upheld)} upheld, ${fmtCount(result.rejected)} rejected. Refunds triggered: ${fmtCount(result.upheld)} × ${fmtInr(feePaise)} = ${fmtInr(result.upheld * feePaise)}, once each.`
                : 'Nothing was waiting: no objection is filed and undecided.'}
            </ResultNote>
          ) : null}
          <div className="row" style={{ marginTop: 8 }}>
            <Btn onClick={() => void decide()} busy={busy} disabled={!canEdit || !latest || !filed} icon="gavel">
              Decide {fmtCount(filed)} filed against version {latest?.version ?? '—'}
            </Btn>
            {!canEdit ? <span className="dk-sub">Subject experts run decisions.</span> : !filed ? <span className="dk-sub">Nothing is waiting for a decision.</span> : null}
          </div>
        </Panel>
      </div>

      <Panel title="Most contested questions" icon="chart" dense>
        {s ? (
          <>
            <HeatStrips
              list={s.mostContested}
              onPick={(sh, qn) => {
                setShift(String(sh));
                setQText(String(qn));
                document.getElementById('ky-objection-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            />
            <p className="dk-sub" style={{ marginTop: 6 }}>
              Darker means more objections. The service reports the 50 most contested questions across all shifts; a pale cell drew fewer than the 50th (
              {fmtCount(s.mostContested[s.mostContested.length - 1]?.total ?? 0)}). Click a cell to list its objections.
            </p>
            <ol className="ky-top">
              {s.mostContested.slice(0, 6).map((c) => (
                <li key={`${c.shift}:${c.q}`}>
                  <button type="button" className="linkbtn" onClick={() => (setShift(String(c.shift)), setQText(String(c.q)))}>
                    Shift {c.shift} · Q{c.q}
                  </button>{' '}
                  <b className="num">{fmtCount(c.total)}</b> objections
                  <span className="muted"> ({splitOf(c)})</span>
                </li>
              ))}
            </ol>
          </>
        ) : (
          <div className="skel" style={{ height: 110 }} />
        )}
      </Panel>

      <div id="ky-objection-list">
        <Panel title="All objections" icon="list" dense>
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
                {(Object.keys(STATUS_LABEL) as ObjStatus[]).map((k) => (
                  <option key={k} value={k}>
                    {STATUS_LABEL[k]}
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
              service="Keys"
              refreshing={list.refreshing}
              columns={[
                { key: 'id', header: 'Objection', cell: (o: Objection) => <ShortId id={o.objectionId} n={10} label="objection id" /> },
                { key: 'roll', header: 'Roll number', cell: (o: Objection) => <code>{o.rollNo}</code>, sort: (o: Objection) => o.rollNo, nowrap: true },
                { key: 'shift', header: 'Shift', cell: (o: Objection) => o.shift, sort: (o: Objection) => o.shift, align: 'right' },
                { key: 'q', header: 'Q', cell: (o: Objection) => <b>{o.q}</b>, sort: (o: Objection) => o.q, align: 'right' },
                { key: 'cl', header: 'Claimed', title: 'The answer the candidate says is correct', cell: (o: Objection) => <b>{o.claimed}</b>, sort: (o: Objection) => o.claimed, align: 'center' },
                { key: 'why', header: 'Reason given', cell: (o: Objection) => <span title={o.reason}>{o.reason.length > 58 ? `${o.reason.slice(0, 57)}…` : o.reason}</span>, hide: 'md' },
                { key: 'st', header: 'Status', cell: (o: Objection) => <StatusTag status={o.status} tone={STATUS_TONE[o.status]} label={STATUS_LABEL[o.status]} />, sort: (o: Objection) => o.status },
                { key: 'agn', header: 'Against', cell: (o: Objection) => `v${o.filedAgainstVersion}`, sort: (o: Objection) => o.filedAgainstVersion, align: 'right', hide: 'lg' },
                { key: 'dec', header: 'Decided', cell: (o: Objection) => (o.decidedInVersion ? `in v${o.decidedInVersion}` : <span className="muted">—</span>), sort: (o: Objection) => o.decidedInVersion, align: 'right', hide: 'lg' },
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
                  <b>Awaiting payment</b>: raised, fee not yet captured. <b>Filed</b>: paid, waiting for a decision. <b>Upheld</b>: the key entry changed, fee refunded once. <b>Rejected</b>: the key entry did not change. Open a row for the full record.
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
                ['Objection', <ShortId key="a" id={open.objectionId} n={18} label="objection id" />],
                ['Batch', <ShortId key="b" id={open.batchId} n={14} label="batch id" />],
                ['Roll number', <code key="c">{open.rollNo}</code>],
                ['Claims the answer is', <b key="d">{open.claimed}</b>],
                ['Status', <StatusTag key="e" status={open.status} tone={STATUS_TONE[open.status]} label={STATUS_LABEL[open.status]} />],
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
                  Decided <Stamp at={open.decidedAt} inline /> against version {open.decidedInVersion}: {open.status === 'UPHELD' ? 'upheld' : 'rejected'}
                </li>
              ) : null}
            </ol>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
