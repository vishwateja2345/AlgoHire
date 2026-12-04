import { api } from '../../../lib/api';
import { fmtCount, fmtDay, fmtHm, fmtStamp } from '../../../lib/format';
import { KV, Panel } from '../../../ui/comp';
import { ConfirmAction, Consequences, DataTable, Digest, useCan } from '../kit';
import type { Col } from '../kit';
import { Stamp } from '../deskkit/kit';
import { More, Note, Tag, Callout as Alert } from '../review/calm';
import { Countdown } from './Clock';
import { runLabel } from './Stage';
import { isWithdrawable, replacedBy, revState } from './types';
import type { Manifest } from './types';

const KindText = ({ r }: { r: Manifest }) => (r.kind === 'INITIAL' ? <span>Initial publication</span> : <span>Correction of revision {r.previousRevision ?? '—'}</span>);

/** Every revision ever staged, newest first: the ledger a department or a court would ask for. */
export function LedgerPanel({ rows, error, onRetry, selected, onSelect }: { rows: Manifest[] | undefined; error: unknown; onRetry: () => void; selected: number | null; onSelect: (n: number) => void }) {
  const cols: Array<Col<Manifest>> = [
    { key: 'n', header: 'Revision', cell: (r) => <b className="nowrap">Revision {r.revision}</b>, sort: (r) => r.revision },
    { key: 'kind', header: 'Kind', cell: (r) => <KindText r={r} />, sort: (r) => r.kind, nowrap: true, hide: 'md' },
    { key: 'st', header: 'State', cell: (r) => <Tag title={revState(r).hint}>{revState(r).label}</Tag>, sort: (r) => revState(r).label },
    {
      key: 'at',
      header: 'Goes live / went live',
      cell: (r) => (r.status === 'STAGING' || r.status === 'STAGED' ? <Countdown to={r.publishAt} overdueNote="past its time" /> : <Stamp at={r.status === 'WITHDRAWN' ? r.publishAt : (r.publishedAt ?? r.publishAt)} />),
      sort: (r) => Date.parse(r.publishAt),
      nowrap: true,
    },
    { key: 'n2', header: 'Candidates', cell: (r) => (r.count === null ? <span className="muted">{r.status === 'WITHDRAWN' ? '—' : 'being counted'}</span> : fmtCount(r.count)), sort: (r) => r.count ?? 0, align: 'right', hide: 'md' },
    { key: 'key', header: 'Answer key', cell: (r) => `Version ${r.keyVersion}`, sort: (r) => r.keyVersion, nowrap: true },
    { key: 'spec', header: 'Specification', cell: (r) => `Version ${r.specVersion}`, sort: (r) => r.specVersion, nowrap: true, hide: 'lg' },
    { key: 'dg', header: 'Digest', cell: (r) => <Digest value={r.digest} head={10} tail={4} />, hide: 'lg' },
    { key: 'why', header: 'Reason', cell: (r) => <span title={r.reason ?? ''}>{r.reason ? (r.reason.length > 54 ? `${r.reason.slice(0, 53)}…` : r.reason) : <span className="muted">—</span>}</span>, hide: 'lg' },
  ];
  return (
    <Panel title="Revisions" dense>
      <DataTable
        label="Result revisions"
        rows={rows ? [...rows].sort((a, b) => b.revision - a.revision) : undefined}
        columns={cols}
        rowKey={(r) => String(r.revision)}
        error={error}
        onRetry={onRetry}
        service="Result publication"
        pageSize={0}
        maxHeight={300}
        onRowClick={(r) => onSelect(r.revision)}
        selectedKey={selected === null ? null : String(selected)}
        emptyTitle="No revision has been staged yet"
        empty={<p className="dk-sub" style={{ padding: 12 }}>Stage the first revision from the Publication tab once the gate is open.</p>}
        csv="result-revisions"
        footer={
          <More summary="What the states mean">
            <dl className="rd-states">
              <dt>Being prepared</dt>
              <dd>the merit list and selections are being worked out and sent, sealed, to the public results page</dd>
              <dt>Staged</dt>
              <dd>prepared; waiting for the public results page to confirm it holds the list</dd>
              <dt>Ready</dt>
              <dd>sealed for the public results page; goes live by itself at its time</dd>
              <dt>Published</dt>
              <dd>live for everyone</dd>
              <dt>Replaced</dt>
              <dd>was live; a later numbered revision replaced it</dd>
              <dt>Withdrawn</dt>
              <dd>taken back before its time; never visible</dd>
            </dl>
          </More>
        }
      />
    </Panel>
  );
}

/** The manifest of one revision: what it is built from, its digest, when it goes live, and what to do with it (withdraw, until its time). */
export function ManifestPanel({ path, r, all, numbers, onChanged }: { path: (s: string) => string | null; r: Manifest; all: Manifest[]; numbers: Map<string, number>; onChanged: () => void }) {
  const canAct = useCan('results_officer');
  const s = revState(r);
  const next = replacedBy(all, r);
  const pending = r.status === 'STAGING' || r.status === 'STAGED';
  return (
    <Panel
      title={`Revision ${r.revision}`}
      dense
      actions={
        canAct && isWithdrawable(r) ? (
          <ConfirmAction
            label="Withdraw this revision"
            variant="danger"
            confirm={{
              title: `Withdraw revision ${r.revision}?`,
              confirmLabel: 'Withdraw',
              tone: 'danger',
              body: (
                <Consequences
                  lead="You are taking a revision back before it goes live."
                  items={[
                    'The public results page is told and will never show it; nobody has seen it.',
                    r.kind === 'CORRECTION' ? `Revision ${r.previousRevision} stays live.` : 'No result is live until another revision is staged and its time passes.',
                    'This cannot be undone: a withdrawn revision stays on record, and a new one is staged from the gate.',
                  ]}
                />
              ),
              input: { label: 'Reason for withdrawing (kept on record)', required: true, multiline: true },
            }}
            onConfirm={(reason) => api<Manifest>(path(`/results/revisions/${r.revision}/withdraw`)!, { method: 'POST', body: { reason } })}
            onDone={onChanged}
            errorPrefix="Not withdrawn"
          />
        ) : null
      }
    >
      <div className="rd-manifest">
        <p className="rd-m-head">
          <b>{s.label}.</b> <span>{s.hint}</span>
        </p>
        {pending ? (
          <Alert tone={r.lookupReady ? 'info' : 'warn'} title={r.lookupReady ? 'Sealed, waiting for its time' : 'Waiting for the public results page to confirm'}>
            <span className="rd-count-line">
              Goes live <b>{fmtDay(r.publishAt)}, {fmtHm(r.publishAt)} IST</b> <Countdown to={r.publishAt} overdueNote={r.lookupReady ? 'past its time: recording publication' : 'past its time: the list is not confirmed yet'} />
            </span>
          </Alert>
        ) : null}
        <div className="rd-m-grid">
          <KV
            items={[
              ['Kind', <KindText key="k" r={r} />],
              [r.status === 'PUBLISHED' || r.status === 'SUPERSEDED' ? 'Went live' : 'Goes live', fmtStamp(r.publishAt)],
              ['Recorded as published', r.publishedAt ? fmtStamp(r.publishedAt, true) : '—'],
              ['Candidates', r.count === null ? (r.status === 'WITHDRAWN' ? '—' : 'being counted') : fmtCount(r.count)],
              ['Digest', <Digest key="d" value={r.digest} head={20} tail={10} />],
              ['Sealed for the public results page', r.lookupReady ? 'Yes: it holds the whole list' : 'Not yet'],
            ]}
          />
          <KV
            items={[
              ['Answer key', `Version ${r.keyVersion}`],
              ['Normalisation specification', `Version ${r.specVersion}`],
              ['Built from', runLabel(numbers, r.normRunId)],
              ['Replaces', r.previousRevision ? `Revision ${r.previousRevision}` : 'Nothing: the first publication'],
              ['Replaced by', next ? `Revision ${next}` : '—'],
              ['Candidates changed', r.previousRevision ? (r.changedCount === null ? '—' : fmtCount(r.changedCount)) : '—'],
            ]}
          />
        </div>
        <div className="rd-m-more">
          <p className="dk-h">{r.revision === 1 ? 'Note' : 'Reason on record'}</p>
          <p style={{ margin: 0 }}>{r.reason ?? 'No reason was recorded.'}</p>
          {r.status === 'WITHDRAWN' ? (
            <Alert tone="warn" title={`Withdrawn ${r.withdrawnAt ? fmtStamp(r.withdrawnAt) : ''}`}>
              {r.withdrawReason ?? 'No reason recorded.'}
            </Alert>
          ) : null}
        </div>
        {r.ties && r.ties.candidates > 0 ? (
          <Note>
            <b>Ties:</b> {fmtCount(r.ties.candidates)} candidates in {fmtCount(r.ties.groups)} groups have the same normalised marks, wrong answers and date of birth. They share a rank number; their merit positions follow earlier submission, then roll number.
          </Note>
        ) : null}
        <p className="dk-sub">
          Staged <Stamp at={r.stagedAt ?? r.createdAt} inline />.
        </p>
      </div>
    </Panel>
  );
}
