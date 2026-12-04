import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { saveBlob } from '../../lib/download';
import { fmtCount, fmtMarks2, plural } from '../../lib/format';
import type { Query } from '../../lib/hooks';
import { Alert, Badge, Btn, Empty, ErrorNote, Meter, Skeleton, Tabs } from '../../ui/comp';
import { fmtWhen } from '../public/infokit';
import { changeCounts, csvOf, isNotPublished, kindLabel, selectedTotal, useSelection, vacancyTotal } from './types';
import type { FeedDoc, Notification, PostList, SelectedRow, SelectionDoc } from './types';

interface Was {
  rank: number;
  marks: number;
  postId: string;
  postTitle: string;
  name: string;
}

/** The department's list for one revision: who is selected for each post, what changed since the revision before, and a CSV of it. */
export function SelectionPanel({ deptId, deptName, sel, feed, announcedAt }: { deptId: string; deptName: string; sel: Query<SelectionDoc>; feed: Query<FeedDoc>; announcedAt: string | null }) {
  const [asked, setAsked] = useState<number | null>(null);
  const [postId, setPostId] = useState('');
  const [find, setFind] = useState('');
  const current = sel.data?.revision ?? null;
  const olderRev = asked !== null && asked !== current ? asked : null;
  const older = useSelection(deptId, { revision: olderRev ?? undefined, enabled: olderRev !== null });
  const q = olderRev !== null ? older : sel;
  const doc = q.data;

  const prev: Notification | undefined = useMemo(() => {
    if (!doc) return undefined;
    return [...(feed.data?.entries ?? [])].filter((e) => e.revision < doc.revision).sort((a, b) => b.revision - a.revision)[0]?.body;
  }, [feed.data, doc]);
  const was = useMemo(() => {
    const m = new Map<string, Was>();
    for (const p of prev?.posts ?? []) for (const s of p.selected) m.set(s.rollNo, { rank: s.rank, marks: s.normalisedX100, postId: p.postId, postTitle: p.title, name: s.name });
    return m;
  }, [prev]);

  if (!doc) {
    if (isNotPublished(q.error)) return <NotPublished announcedAt={announcedAt} />;
    if (q.error) return <ErrorNote error={q.error} onRetry={() => void q.reload()} title="We could not load your selection list" />;
    return <Skeleton lines={8} h={20} />;
  }

  const compare = doc.revision > 1;
  const post: PostList | undefined = doc.posts.find((p) => p.postId === postId) ?? doc.posts[0];
  const totals = { selected: selectedTotal(doc.posts), vacancies: vacancyTotal(doc.posts), ...changeCounts(doc.posts) };
  const showCategory = doc.posts.some((p) => p.selected.some((s) => s.category));
  const term = find.trim().toLowerCase();

  const statusOf = (row: SelectedRow, p: PostList): { text: ReactNode; changed: boolean } => {
    if (!compare) return { text: null, changed: false };
    const w = was.get(row.rollNo);
    if (p.added.includes(row.rollNo)) return w && w.postId !== p.postId ? { text: <Badge tone="info">Moved from {w.postTitle}</Badge>, changed: true } : { text: <Badge tone="ok">New</Badge>, changed: true };
    if (w && (w.rank !== row.rank || w.marks !== row.normalisedX100)) {
      return {
        text: (
          <span className="small">
            Rank {fmtCount(w.rank)} → {fmtCount(row.rank)}
            {w.marks !== row.normalisedX100 ? (
              <>
                <br />
                Marks {fmtMarks2(w.marks)} → {fmtMarks2(row.normalisedX100)}
              </>
            ) : null}
          </span>
        ),
        // a rank that moves only because others moved is listed, but only different marks mark the row
        changed: w.marks !== row.normalisedX100,
      };
    }
    return { text: <span className="muted small">Unchanged</span>, changed: false };
  };

  const exportCsv = (only?: PostList) => {
    const rows: Array<Array<string | number>> = [];
    for (const p of only ? [only] : doc.posts) {
      for (const s of p.selected) {
        const st = statusOf(s, p);
        rows.push([doc.revision, deptName, p.postId, p.title, s.rank, s.rollNo, s.name, fmtMarks2(s.normalisedX100), compare ? (p.added.includes(s.rollNo) ? 'Added in this revision' : st.changed ? 'Marks changed' : 'Unchanged or rank only') : '']);
      }
      for (const r of p.removed) rows.push([doc.revision, deptName, p.postId, p.title, '', r, was.get(r)?.name ?? '', '', 'No longer selected in this revision']);
    }
    saveBlob(new Blob([csvOf(['Revision', 'Department', 'Post ID', 'Post', 'Rank', 'Roll no', 'Name', 'Normalised marks', 'Change since previous revision'], rows)], { type: 'text/csv;charset=utf-8' }), `selection-${deptId}-rev${doc.revision}${only ? `-${only.postId}` : ''}.csv`);
  };

  const rows = (post?.selected ?? []).filter((s) => !term || s.rollNo.toLowerCase().includes(term) || s.name.toLowerCase().includes(term));
  const last = post?.selected.at(-1);

  return (
    <div className="stack">
      <div className="sel-head">
        <div className="rev-switch" role="group" aria-label="Revision">
          {[...(sel.data?.history ?? [])]
            .sort((a, b) => b.revision - a.revision)
            .map((h) => (
              <button key={h.revision} type="button" aria-pressed={doc.revision === h.revision} onClick={() => setAsked(h.revision === current ? null : h.revision)}>
                Revision {h.revision}
                <small>{h.valid ? 'current' : 'replaced'}</small>
              </button>
            ))}
        </div>
        <div className="muted small">
          {kindLabel(doc.kind)} · published {fmtWhen(doc.publishedAt)} · notification seq {doc.seq}
        </div>
      </div>

      {!doc.valid ? (
        <Alert tone="warn" title={`Revision ${doc.revision} is no longer valid`}>
          Revision {doc.supersededByRevision} replaced it. This copy is kept so you can see what changed; do not act on it.{' '}
          <button type="button" className="linkbtn" onClick={() => setAsked(null)}>
            Show the current list
          </button>
        </Alert>
      ) : null}
      {doc.reason && doc.revision > 1 ? (
        <Alert tone="info" title={`Why revision ${doc.revision} exists`}>
          {doc.reason}
        </Alert>
      ) : null}
      {compare && doc.valid && totals.changed === 0 ? <Alert tone="ok">Nothing changed for your department in this revision; your list is the same as in revision {doc.revision - 1}.</Alert> : null}

      {doc.posts.length === 0 ? (
        <Empty title="No posts in this notification" icon="file">
          The Board has not defined any posts for your department in this exam yet.
        </Empty>
      ) : (
        <>
          <Tabs label="Posts" value={post?.postId ?? ''} onChange={setPostId} tabs={doc.posts.map((p) => ({ id: p.postId, label: p.title, count: p.selected.length }))} />
          {post ? (
            <section aria-label={post.title} className="stack">
              <div className="sel-summary">
                <div>
                  <b>
                    {fmtCount(post.selected.length)} of {fmtCount(post.vacancies)}
                  </b>{' '}
                  vacancies filled
                  <Meter value={post.vacancies ? post.selected.length / post.vacancies : 0} tone={post.selected.length >= post.vacancies ? 'ok' : 'sun'} label={`${post.title}: vacancies filled`} />
                  {post.selected.length < post.vacancies ? <span className="muted small">{plural(post.vacancies - post.selected.length, 'vacancy', 'vacancies')} not filled in this revision.</span> : null}
                </div>
                <div>
                  <span className="k">Last selected</span>
                  {last ? (
                    <b>
                      Rank {fmtCount(last.rank)} · {fmtMarks2(last.normalisedX100)} marks
                    </b>
                  ) : (
                    <b>—</b>
                  )}
                  <span className="muted small">For reference only: a correction revision can move it.</span>
                </div>
                {compare ? (
                  <div>
                    <span className="k">Since revision {doc.revision - 1}</span>
                    <b>
                      {post.added.length} added · {post.removed.length} removed
                    </b>
                    <span className="muted small">Marked in the table below.</span>
                  </div>
                ) : (
                  <div>
                    <span className="k">First list</span>
                    <b>Every name is new</b>
                    <span className="muted small">Changes are marked from revision 2.</span>
                  </div>
                )}
              </div>

              <div className="spread">
                <label className="sel-find">
                  <span className="sr-only">Find in this post by roll number or name</span>
                  <input type="search" placeholder="Find a roll number or name" value={find} onChange={(e) => setFind(e.target.value)} />
                </label>
                <div className="row">
                  <Btn size="sm" variant="outline" icon="download" onClick={() => exportCsv(post)}>
                    Export this post (CSV)
                  </Btn>
                  <Btn size="sm" variant="outline" icon="download" onClick={() => exportCsv()}>
                    Export all posts
                  </Btn>
                </div>
              </div>

              <div className={`table-wrap ${doc.valid ? '' : 'stale'}`}>
                <table className="dt dense">
                  <caption className="sr-only">
                    Selected candidates for {post.title}, revision {doc.revision}, in merit order
                  </caption>
                  <thead>
                    <tr>
                      <th className="r">Rank</th>
                      <th>Roll no.</th>
                      <th>Name</th>
                      <th className="r">Normalised marks</th>
                      {showCategory ? <th>Category</th> : null}
                      {compare ? <th>Since revision {doc.revision - 1}</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => {
                      const st = statusOf(s, post);
                      return (
                        <tr key={s.rollNo} className={st.changed && doc.valid ? 'hl' : ''}>
                          <td className="num">{fmtCount(s.rank)}</td>
                          <td className="mono">{s.rollNo}</td>
                          <td>{s.name}</td>
                          <td className="num">{fmtMarks2(s.normalisedX100)}</td>
                          {showCategory ? <td>{s.category ?? '—'}</td> : null}
                          {compare ? <td>{st.text}</td> : null}
                        </tr>
                      );
                    })}
                    {rows.length === 0 ? (
                      <tr>
                        <td colSpan={5 + (showCategory ? 1 : 0)} className="muted">
                          {term ? 'Nobody in this post matches that search.' : 'Nobody is selected for this post in this revision.'}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>

              {compare && doc.valid ? (
                <p className="muted small legend">
                  <span className="swatch" aria-hidden="true" /> Highlighted rows are new in this revision or have different normalised marks. A rank that only moved because others moved is listed but not highlighted.
                </p>
              ) : null}

              {compare && post.removed.length ? (
                <div className="removed">
                  <h4>No longer selected for this post ({post.removed.length})</h4>
                  <div className="table-wrap">
                    <table className="dt dense">
                      <thead>
                        <tr>
                          <th>Roll no.</th>
                          <th>Name</th>
                          <th className="r">Rank in revision {doc.revision - 1}</th>
                          <th className="r">Marks in revision {doc.revision - 1}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {post.removed.map((r) => {
                          const w = was.get(r);
                          return (
                            <tr key={r}>
                              <td className="mono">{r}</td>
                              <td>{w?.name ?? '—'}</td>
                              <td className="num">{w ? fmtCount(w.rank) : '—'}</td>
                              <td className="num">{w ? fmtMarks2(w.marks) : '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}
        </>
      )}

      <p className="muted small sel-note">
        These lists are read-only. They are the Board’s selection by merit and by each candidate’s own post preferences; appointment decisions stay with your department. Ranks cannot be edited: every correction arrives as a numbered revision with its reason, in your notifications.
      </p>
    </div>
  );
}

function NotPublished({ announcedAt }: { announcedAt: string | null }) {
  return (
    <Empty title="Your selection list has not been published yet" icon="lock">
      <p style={{ marginBottom: 6 }}>
        {announcedAt ? (
          <>
            Results are announced for <b>{fmtWhen(announcedAt)}</b>. Until that minute nobody, the Board included, can see a list.
          </>
        ) : (
          <>The Board has not announced the minute yet. Until results are published nobody can see a list.</>
        )}
      </p>
      <p className="small" style={{ margin: 0 }}>
        This page looks again by itself. At that minute the list appears here, and a signed notification is sent to your endpoint and added to your feed.
      </p>
    </Empty>
  );
}
