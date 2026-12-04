import { useState } from 'react';
import { api } from '../../../lib/api';
import { fmtCount } from '../../../lib/format';
import { useSession } from '../../../lib/session';
import { Btn, Panel } from '../../../ui/comp';
import { Consequences, DataTable, Digest, ResultNote, useConfirmed } from '../kit';
import type { Col } from '../kit';
import { Note, Callout as Alert } from '../review/calm';
import { revState } from './types';
import type { DropOutcome, Manifest, RebuildItem, RebuildOutcome } from './types';

interface Sealed {
  revision: number;
  status: Manifest['status'];
  digest: string | null;
  count: number | null;
}

/** The merit list is deleted, then rebuilt from the system's own audit trail; every rebuilt digest must equal the one sealed when the revision was staged. Administrators only. */
export function RebuildPanel({ path, manifests, onChanged }: { path: (s: string) => string | null; manifests: Manifest[]; onChanged: () => void }) {
  const { session } = useSession();
  const admin = session?.role === 'admin';
  const { run, busy } = useConfirmed();
  const [dropped, setDropped] = useState<{ out: DropOutcome; before: Sealed[] } | null>(null);
  const [rebuilt, setRebuilt] = useState<RebuildOutcome | null>(null);
  const sealed: Sealed[] = manifests.filter((m) => m.status !== 'WITHDRAWN' && m.status !== 'STAGING').map((m) => ({ revision: m.revision, status: m.status, digest: m.digest, count: m.count }));

  const drop = async () => {
    const before = sealed;
    const res = await run(
      {
        title: 'Delete the merit list and selections?',
        confirmLabel: 'Delete them',
        tone: 'danger',
        body: (
          <Consequences
            lead="This deletes data, to prove it can be rebuilt."
            items={[
              <>
                The merit list and selections of <b>{before.length}</b> revision{before.length === 1 ? '' : 's'} are deleted. The revision records, their sealed digests and the audit trail are not touched.
              </>,
              'Until you rebuild, the merit list and selections cannot be read and no revision can be published from them. What candidates see on the public results page is not affected.',
              'The rebuild works every revision out again from the audit trail with the same rules as staging, and puts the rows back only where the digest equals the sealed one.',
            ]}
          />
        ),
        input: { label: 'Type DROP to confirm', required: true, placeholder: 'DROP' },
      },
      async (typed) => {
        if (typed.trim() !== 'DROP') throw new Error('Type DROP, in capitals, to confirm.');
        return api<DropOutcome>(path('/results/merit/drop')!, { method: 'POST', body: {} });
      },
      { errorPrefix: 'Nothing was deleted' },
    );
    if (res.ok) {
      setDropped({ out: res.value, before });
      setRebuilt(null);
      onChanged();
    }
  };

  const rebuild = async () => {
    const res = await run(
      {
        title: 'Rebuild the merit list from the audit trail?',
        confirmLabel: 'Rebuild',
        body: (
          <Consequences
            lead="The merit list and selections are worked out again from the Board’s own records."
            items={[
              'Candidates, posts and marks are read back from the audit trail (not from the tables that were deleted) and every revision is worked out again with the same rules as staging.',
              'Each rebuilt digest is compared with the one sealed at staging. Rows are put back only for a revision whose digests are identical; a difference is reported and nothing is written for it.',
              'It can be run again safely.',
            ]}
          />
        ),
      },
      () => api<RebuildOutcome>(path('/results/merit/rebuild')!, { method: 'POST', body: {} }),
      { errorPrefix: 'The rebuild failed' },
    );
    if (res.ok) {
      setRebuilt(res.value);
      onChanged();
    }
  };

  const cols: Array<Col<RebuildItem>> = [
    { key: 'rev', header: 'Revision', cell: (i) => <b>Revision {i.revision}</b>, sort: (i) => i.revision, nowrap: true },
    {
      key: 'before',
      header: 'Before: sealed when staged',
      title: 'The digest recorded when the revision was staged, before anything was deleted',
      cell: (i) => <Digest value={i.expectedDigest} head={14} tail={8} />,
    },
    { key: 'after', header: 'After: rebuilt from the audit trail', cell: (i) => <Digest value={i.rebuiltDigest} head={14} tail={8} /> },
    { key: 'rows', header: 'Rows put back', cell: (i) => (i.restored ? fmtCount(i.rows) : <span className="muted">{i.match ? 'none needed' : 'not written'}</span>), sort: (i) => (i.restored ? (i.rows ?? 0) : 0), align: 'right', hide: 'md' },
    {
      key: 'match',
      header: 'Match',
      cell: (i) => <span className={`rd-match ${i.match ? 'yes' : 'no'}`}>{i.match ? 'Identical' : 'Different'}</span>,
      sort: (i) => Number(i.match),
    },
    { key: 'note', header: 'Note', cell: (i) => (i.note ? <span>{i.note}</span> : <span className="muted">—</span>), hide: 'lg' },
  ];

  return (
    <Panel title="Recover the merit list: delete and rebuild" dense>
      <Note>
        <b>The merit list can be rebuilt from history, and it must come back identical.</b> Deleting the merit list and selections and rebuilding them from the audit trail must reproduce every sealed digest exactly. Any difference is reported, and nothing is written for that revision.
      </Note>

      <div className="rd-sealed">
        <p className="dk-h">Digests sealed now</p>
        {sealed.length ? (
          <ul className="rd-sealed-l">
            {sealed.map((s) => (
              <li key={s.revision}>
                <b>Revision {s.revision}</b> · {revState({ status: s.status, lookupReady: true }).label} · <Digest value={s.digest} head={14} tail={8} /> <span className="muted">{fmtCount(s.count)} candidates</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="dk-sub">No revision has been staged, so there is nothing to delete or rebuild.</p>
        )}
      </div>

      {!admin ? (
        <Alert tone="info" title="Administrators only">
          Deleting and rebuilding the merit list is an administrator’s recovery tool. You can see the sealed digests above; an administrator runs the tool and the before and after digests appear here.
        </Alert>
      ) : (
        <div className="rd-steps">
          <div className="rd-step">
            <b>Step 1: delete</b>
            <p className="dk-sub">Remove the merit list and selections of this examination.</p>
            <Btn variant="danger" busy={busy} onClick={() => void drop()} disabled={!sealed.length}>
              Delete merit list and selections
            </Btn>
          </div>
          <div className="rd-step">
            <b>Step 2: rebuild</b>
            <p className="dk-sub">Work them out again from the audit trail and compare digests.</p>
            <Btn busy={busy} onClick={() => void rebuild()} disabled={!sealed.length}>
              Rebuild from history
            </Btn>
          </div>
        </div>
      )}

      {dropped ? (
        <div style={{ marginTop: 12 }}>
          <ResultNote tone="warn" title="Merit list and selections deleted" onClose={() => setDropped(null)}>
            {fmtCount(dropped.out.deletedMerit)} merit rows and {fmtCount(dropped.out.deletedSelections)} selection rows of revision{dropped.out.revisions.length === 1 ? '' : 's'} {dropped.out.revisions.join(', ') || '—'} are gone. They cannot be read until the list is rebuilt.
          </ResultNote>
        </div>
      ) : null}

      {rebuilt ? (
        <div style={{ marginTop: 12 }} aria-live="polite">
          <Alert tone={rebuilt.allMatch ? 'info' : 'bad'} title={rebuilt.allMatch ? `All ${rebuilt.revisions.length} digest${rebuilt.revisions.length === 1 ? '' : 's'} match: the rebuilt list is identical to the published one` : 'Some digests do not match: nothing was written for those revisions'}>
            {fmtCount(rebuilt.replayedEvents)} events were replayed from the audit trail.
          </Alert>
          <div style={{ marginTop: 10 }}>
            <DataTable label="Digests before and after the rebuild" rows={rebuilt.revisions} columns={cols} rowKey={(i) => String(i.revision)} pageSize={0} maxHeight={260} emptyTitle="No revision to rebuild" />
          </div>
        </div>
      ) : null}
    </Panel>
  );
}
