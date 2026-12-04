import { useMemo } from 'react';
import { api } from '../../../lib/api';
import { fmtCount, fmtDelta, fmtMarks2 } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Panel } from '../../../ui/comp';
import { DataTable, PanelError, useCursorList } from '../kit';
import type { Col } from '../kit';
import { Note, Tag, Callout as Alert } from '../review/calm';
import { isReadable } from './types';
import type { DiffItem, DiffPage, Manifest, SelectionsResp } from './types';

export interface DeptDelta {
  deptId: string;
  name: string;
  /** candidates who are now selected for one of this department's posts and were not before */
  gained: number;
  /** candidates who were selected for one of its posts and are not any more */
  lost: number;
}
export interface SelectionDelta {
  depts: DeptDelta[];
  newlySelected: number;
  noLongerSelected: number;
  moved: number;
  /** what a post is called and which department it belongs to: so no screen ever has to show a post identifier */
  posts: Map<string, { title: string; deptName: string }>;
}

/** Compare two complete selection lists: who gained, lost or changed a post, and which departments that touches. */
export function selectionDelta(cur: SelectionsResp, prev: SelectionsResp): SelectionDelta {
  const posts = new Map<string, { title: string; deptName: string }>();
  const index = (s: SelectionsResp) => {
    const m = new Map<string, { postId: string; deptId: string }>();
    for (const d of s.departments)
      for (const p of d.posts) {
        posts.set(p.postId, { title: p.title, deptName: d.deptName });
        for (const c of p.selected) m.set(c.rollNo, { postId: p.postId, deptId: d.deptId });
      }
    return m;
  };
  const names = new Map<string, string>();
  for (const d of [...prev.departments, ...cur.departments]) names.set(d.deptId, d.deptName);
  const a = index(prev);
  const b = index(cur);
  const per = new Map<string, DeptDelta>();
  const at = (id: string): DeptDelta => {
    let x = per.get(id);
    if (!x) per.set(id, (x = { deptId: id, name: names.get(id) ?? 'Department', gained: 0, lost: 0 }));
    return x;
  };
  let newly = 0;
  let dropped = 0;
  let moved = 0;
  for (const [roll, to] of b) {
    const from = a.get(roll);
    if (!from) newly++;
    else if (from.postId !== to.postId) moved++;
    if (!from || from.postId !== to.postId) at(to.deptId).gained++;
  }
  for (const [roll, from] of a) {
    const to = b.get(roll);
    if (!to) dropped++;
    if (!to || to.postId !== from.postId) at(from.deptId).lost++;
  }
  return { depts: [...per.values()].sort((x, y) => y.gained + y.lost - (x.gained + x.lost) || x.name.localeCompare(y.name)), newlySelected: newly, noLongerSelected: dropped, moved, posts };
}

/** the selection lists of a revision and of the one it replaced, and what differs between them */
export function useSelectionDelta(path: (s: string) => string | null, r: Manifest | undefined) {
  const readable = !!r && isReadable(r) && !!r.previousRevision;
  const cur = useApi<SelectionsResp>(readable ? path(`/results/selections?revision=${r!.revision}`) : null);
  const prev = useApi<SelectionsResp>(readable ? path(`/results/selections?revision=${r!.previousRevision}`) : null);
  const delta = useMemo(() => (cur.data && prev.data ? selectionDelta(cur.data, prev.data) : null), [cur.data, prev.data]);
  return { delta, error: cur.error ?? prev.error, loading: readable && !delta && !(cur.error ?? prev.error), readable, reload: () => Promise.all([cur.reload(), prev.reload()]).then(() => undefined) };
}

const Place = ({ before, after }: { before: number | undefined; after: number | undefined }) => {
  if (before === undefined || after === undefined) return null;
  const d = before - after; // a smaller rank number is better
  if (d === 0) return <span className="muted">same rank</span>;
  return (
    <span className="rd-delta">
      {d > 0 ? 'up' : 'down'} {fmtCount(Math.abs(d))} {Math.abs(d) === 1 ? 'place' : 'places'}
    </span>
  );
};

const CHANGE: Record<DiffItem['change'], string> = { ADDED: 'Added to the list', REMOVED: 'Removed from the list', CHANGED: 'Changed' };

/** What a correction changed: the departments whose selection moved (complete), and the candidates whose rank, marks or post changed (paged). */
export function ChangesPanel({ path, r, delta, deltaError, deltaLoading }: { path: (s: string) => string | null; r: Manifest; delta: SelectionDelta | null; deltaError: unknown; deltaLoading: boolean }) {
  const canRead = isReadable(r) && !!r.previousRevision;
  const list = useCursorList<DiffItem, string>(
    async (cursor, signal) => {
      const p = await api<DiffPage>(path(`/results/revisions/${r.revision}/diff?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)!, { signal });
      return { items: p.items, next: p.nextCursor };
    },
    [r.revision, r.status],
    { enabled: canRead },
  );
  const rows = list.rows;
  const loaded = rows?.length ?? 0;
  const total = r.changedCount ?? null;
  const rankMoved = rows?.filter((x) => x.previous && x.current && x.previous.rank !== x.current.rank).length ?? 0;
  const marksMoved = rows?.filter((x) => x.previous && x.current && x.previous.normalisedX100 !== x.current.normalisedX100).length ?? 0;
  const postMoved = rows?.filter((x) => (x.previous?.postId ?? null) !== (x.current?.postId ?? null)).length ?? 0;
  const postOf = (id: string | null | undefined): string | null => (id ? (delta?.posts.get(id)?.title ?? null) : null);
  const deptOf = (id: string | null | undefined): string | null => (id ? (delta?.posts.get(id)?.deptName ?? null) : null);

  const cols: Array<Col<DiffItem>> = [
    { key: 'roll', header: 'Roll number', cell: (x) => <code>{x.rollNo}</code>, sort: (x) => x.rollNo, nowrap: true },
    { key: 'chg', header: 'Change', cell: (x) => <Tag>{CHANGE[x.change]}</Tag>, sort: (x) => x.change },
    {
      key: 'rank',
      header: 'Rank',
      cell: (x) => (
        <span className="nowrap">
          <span className="num">{x.previous?.rank !== undefined ? fmtCount(x.previous.rank) : '—'}</span> <span className="dk-arrow">→</span> <b className="num">{x.current?.rank !== undefined ? fmtCount(x.current.rank) : '—'}</b>{' '}
          <Place before={x.previous?.rank} after={x.current?.rank} />
        </span>
      ),
      sort: (x) => (x.current?.rank ?? 0) - (x.previous?.rank ?? 0),
    },
    {
      key: 'marks',
      header: 'Normalised marks',
      cell: (x) => (
        <span className="nowrap">
          <span className="num">{fmtMarks2(x.previous?.normalisedX100)}</span> <span className="dk-arrow">→</span> <b className="num">{fmtMarks2(x.current?.normalisedX100)}</b>{' '}
          {x.previous && x.current && x.previous.normalisedX100 !== x.current.normalisedX100 ? <span className="rd-delta num">{fmtDelta(x.current.normalisedX100 - x.previous.normalisedX100)}</span> : null}
        </span>
      ),
      sort: (x) => (x.current?.normalisedX100 ?? 0) - (x.previous?.normalisedX100 ?? 0),
    },
    {
      key: 'post',
      header: 'Selected for',
      cell: (x) => {
        const a = x.previous?.postId ?? null;
        const b = x.current?.postId ?? null;
        const ta = postOf(a) ?? (a ? 'a post' : null);
        const tb = postOf(b) ?? (b ? 'a post' : null);
        if (a === b) return <span className="muted">{tb ?? 'not selected'}</span>;
        return (
          <span>
            <span className={ta ? '' : 'muted'}>{ta ?? 'not selected'}</span> <span className="dk-arrow">→</span> <b>{tb ?? 'not selected'}</b>
          </span>
        );
      },
      sort: (x) => postOf(x.current?.postId) ?? '',
      csv: (x) => `${postOf(x.previous?.postId) ?? ''} -> ${postOf(x.current?.postId) ?? ''}`,
    },
    {
      key: 'dept',
      header: 'Departments touched',
      cell: (x) => {
        const names = [...new Set([deptOf(x.previous?.postId), deptOf(x.current?.postId)].filter((v): v is string => !!v))];
        return names.length && (x.previous?.postId ?? null) !== (x.current?.postId ?? null) ? <span>{names.join(', ')}</span> : <span className="muted">—</span>;
      },
      hide: 'lg',
    },
  ];

  if (!isReadable(r)) {
    return (
      <Panel title={`What revision ${r.revision} changes`} dense>
        <Alert title="Candidate results stay sealed until the revision is live">
          Before its time, staff see the manifest (counts, digest, versions) and never a candidate’s result. The comparison with revision {r.previousRevision ?? '—'} opens when this revision is published.
        </Alert>
      </Panel>
    );
  }
  if (!r.previousRevision) {
    return (
      <Panel title={`What revision ${r.revision} changes`} dense>
        <p className="dk-sub" style={{ margin: 0 }}>Revision {r.revision} is the first publication, so there is nothing to compare it with. Corrections are compared with the revision they replace.</p>
      </Panel>
    );
  }

  return (
    <Panel title={`What revision ${r.revision} changes compared with revision ${r.previousRevision}`} dense>
      {r.reason ? (
        <Note>
          <b>Reason on record:</b> {r.reason}
        </Note>
      ) : null}
      <div className="rd-changes">
        <dl className="cm-sum" aria-label="Summary of changes">
          <div>
            <dt>Candidates whose rank, marks or post differ</dt>
            <dd>{total === null ? '—' : fmtCount(total)}</dd>
          </div>
          <div>
            <dt>Selections that changed</dt>
            <dd>
              {delta ? fmtCount(delta.newlySelected + delta.noLongerSelected + delta.moved) : '…'}
              {delta ? <small>{fmtCount(delta.newlySelected)} added, {fmtCount(delta.noLongerSelected)} removed, {fmtCount(delta.moved)} moved</small> : null}
            </dd>
          </div>
          <div>
            <dt>Departments affected</dt>
            <dd>{delta ? fmtCount(delta.depts.length) : '…'}</dd>
          </div>
        </dl>

        <h4 className="cm-h">Departments whose selection changed</h4>
        {deltaError && !delta ? <PanelError error={deltaError} service="Result publication" /> : null}
        {deltaLoading ? <div className="skel" style={{ height: 70 }} /> : null}
        {delta ? (
          delta.depts.length ? (
            <DataTable
              label="Departments whose selection changed"
              rows={delta.depts}
              columns={[
                { key: 'id', header: 'Department', cell: (d: DeptDelta) => <b>{d.name}</b>, sort: (d: DeptDelta) => d.name },
                { key: 'gain', header: 'Newly selected', cell: (d: DeptDelta) => <span className="num">{d.gained ? `+${fmtCount(d.gained)}` : '0'}</span>, sort: (d: DeptDelta) => d.gained, align: 'right' },
                { key: 'lost', header: 'No longer selected', cell: (d: DeptDelta) => <span className="num">{d.lost ? `−${fmtCount(d.lost)}` : '0'}</span>, sort: (d: DeptDelta) => d.lost, align: 'right' },
              ]}
              rowKey={(d) => d.deptId}
              pageSize={0}
              maxHeight={220}
              csv={`affected-departments-revision-${r.revision}`}
              footer={<span className="muted">Worked out by comparing the two complete selection lists. Each of these departments is sent a notice with the candidates added and removed and the reason above; the others are sent a notice too, with no change.</span>}
            />
          ) : (
            <p className="dk-sub" style={{ margin: 0 }}>No department’s selection changed: only ranks or marks moved.</p>
          )
        ) : null}

        <h4 className="cm-h">Candidates whose result changed</h4>
        <DataTable
          label={`Candidates changed in revision ${r.revision}`}
          rows={rows}
          columns={cols}
          rowKey={(x) => x.rollNo}
          error={list.error}
          onRetry={() => void list.reload()}
          service="Result publication"
          refreshing={list.refreshing}
          pageSize={0}
          maxHeight={420}
          totalCount={total ?? undefined}
          more={{ hasMore: list.hasMore, loading: list.loadingMore, error: list.moreError, onMore: () => void list.loadMore(), label: 'Load the next 200' }}
          emptyTitle="No candidate differs between the two revisions"
          csv={`revision-${r.revision}-changes`}
          footer={
            <span className="muted">
              {fmtCount(loaded)} of {total === null ? '—' : fmtCount(total)} loaded: {fmtCount(rankMoved)} changed rank, {fmtCount(marksMoved)} changed marks, {fmtCount(postMoved)} changed post.
            </span>
          }
        />
      </div>
    </Panel>
  );
}
