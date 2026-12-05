import { useEffect, useMemo, useState } from 'react';
import { saveBlob } from '../../lib/download';
import { fmtCount, fmtDelta, fmtDur, fmtMarks2, plural } from '../../lib/format';
import { useExamClock } from '../../lib/examclock';
import type { Query } from '../../lib/hooks';
import { useTechnicalNames } from '../../lib/labels';
import { Alert, Badge, Btn, CopyButton, Empty, ErrorNote, Skeleton, Tabs } from '../../ui/comp';
import { Drawer } from '../../ui/dialog';
import { candidateHistory, compareRevisions, csvOf, fmtWhen, hostOf, isNotPublished, kindLabel, plainError, previousBody, selectedTotal, useSelection, vacancyTotal } from './types';
import type { FeedDoc, PostList, RevisionDiff, RowChange, SelectedRow, SelectionDoc, Was } from './types';

type Show = 'all' | 'changed';
/** a list is read in one go; very long ones are shown in part and printed or exported whole */
const ROW_LIMIT = 250;

const csvChange = (c: RowChange, w: Was | undefined): string =>
  ({ new: 'Added in this revision', moved: `Moved from ${w?.postTitle ?? 'another post'}`, marks: 'Marks changed', rank: 'Rank changed', same: 'Unchanged', first: '', unknown: '' })[c];

/** the same cell as on screen, as plain text for paper */
function printChange(c: RowChange, row: SelectedRow, w: Was | undefined): string {
  if ((c === 'marks' || c === 'rank') && w) {
    const bits = [c === 'marks' ? `Marks ${fmtMarks2(w.marks)} → ${fmtMarks2(row.normalisedX100)}` : '', w.rank !== row.rank ? `Rank ${fmtCount(w.rank)} → ${fmtCount(row.rank)}` : ''].filter(Boolean);
    return bits.join('; ');
  }
  if (c === 'new') return 'New';
  return csvChange(c, w) || '—';
}

function ChangeCell({ c, row, w }: { c: RowChange; row: SelectedRow; w: Was | undefined }) {
  if (c === 'new') return <Badge tone="ok">New</Badge>;
  if (c === 'moved') return <Badge tone="info">Moved from {w?.postTitle ?? 'another post'}</Badge>;
  if (c === 'marks' || c === 'rank') {
    return (
      <span className="small chg">
        {c === 'marks' && w ? (
          <span>
            Marks {fmtMarks2(w.marks)} → {fmtMarks2(row.normalisedX100)} <b>({fmtDelta(row.normalisedX100 - w.marks)})</b>
          </span>
        ) : null}
        {w && w.rank !== row.rank ? (
          <span className="muted">
            Rank {fmtCount(w.rank)} → {fmtCount(row.rank)}
          </span>
        ) : null}
      </span>
    );
  }
  if (c === 'same') return <span className="muted small">Unchanged</span>;
  return <span className="muted small">—</span>;
}

/** The department's list for one revision: who is selected for each post, what changed since the revision before, an audit trail per candidate, and a CSV or print of it. */
export function SelectionPanel({ deptId, deptName, sel, feed, announcedAt, serverAddress }: { deptId: string; deptName: string; sel: Query<SelectionDoc>; feed: Query<FeedDoc>; announcedAt: string | null; serverAddress: { url: string | null; onAdd: () => void } | null }) {
  const [asked, setAsked] = useState<number | null>(null);
  const [postId, setPostId] = useState('');
  const [find, setFind] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [whole, setWhole] = useState(false);
  const [audit, setAudit] = useState<string | null>(null);
  const [tech] = useTechnicalNames();
  const [printing, setPrinting] = useState(false);

  const current = sel.data?.revision ?? null;
  const olderRev = asked !== null && asked !== current ? asked : null;
  const older = useSelection(deptId, { revision: olderRev ?? undefined, enabled: olderRev !== null });
  const q = olderRev !== null ? older : sel;
  const doc = q.data;

  // the list to compare with: from the feed when it has it, otherwise asked for by its revision number
  const prevRev = doc ? ([...(sel.data?.history ?? [])].map((h) => h.revision).filter((r) => r < doc.revision).sort((a, b) => b - a)[0] ?? null) : null;
  const fromFeed = doc ? previousBody(feed.data?.entries, doc.revision) : undefined;
  // the feed is not ready yet on a first load: wait for it before asking for the earlier list a second way
  const feedPending = feed.data === undefined && feed.error === undefined;
  const fallback = useSelection(deptId, { revision: prevRev ?? undefined, enabled: !!doc && prevRev !== null && !fromFeed && !feedPending });
  const prev = fromFeed ?? fallback.data;
  const diff: RevisionDiff | null = useMemo(() => (doc ? compareRevisions(doc.posts, prev, doc.revision) : null), [doc, prev]);

  useEffect(() => {
    if (!printing) return;
    const done = () => setPrinting(false);
    window.addEventListener('afterprint', done);
    const t = window.setTimeout(() => window.print(), 60);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('afterprint', done);
    };
  }, [printing]);

  if (!doc || !diff) {
    if (isNotPublished(q.error)) return <NotPublished announcedAt={announcedAt} serverAddress={serverAddress} />;
    if (q.error) return <ErrorNote error={plainError(q.error)} onRetry={() => void q.reload()} title="We could not load your selection list" />;
    return <Skeleton lines={8} h={20} />;
  }

  const hasEarlier = prevRev !== null;
  const compare = hasEarlier && diff.against !== null;
  const post: PostList | undefined = doc.posts.find((p) => p.postId === postId) ?? doc.posts[0];
  const totals = { selected: selectedTotal(doc.posts), vacancies: vacancyTotal(doc.posts), ...diff.totals };
  const showCategory = doc.posts.some((p) => p.selected.some((s) => s.category));
  const term = find.trim().toLowerCase();
  const columns = 4 + (showCategory ? 1 : 0) + (hasEarlier ? 1 : 0);

  const infos = (post?.selected ?? []).map((s) => ({ s, c: diff.change(post!, s) }));
  const isChanged = (c: RowChange): boolean => c === 'new' || c === 'moved' || c === 'marks';
  const counts: Record<Show, number> = { all: infos.length, changed: infos.filter((i) => isChanged(i.c)).length };
  const matches = (c: RowChange): boolean => show === 'all' || isChanged(c);
  const marksChanged = infos.filter((i) => i.c === 'marks').length;
  const filtered = infos.filter((i) => matches(i.c) && (!term || i.s.rollNo.toLowerCase().includes(term) || i.s.name.toLowerCase().includes(term)));
  const shown = whole ? filtered : filtered.slice(0, ROW_LIMIT);
  const last = post?.selected.at(-1);

  const choose = (rev: number) => {
    setAsked(rev === current ? null : rev);
    setShow('all');
    setFind('');
    setWhole(false);
  };

  const exportCsv = (only?: PostList) => {
    const rows: Array<Array<string | number>> = [];
    for (const p of only ? [only] : doc.posts) {
      for (const s of p.selected) rows.push([doc.revision, deptName, p.postId, p.title, s.rank, s.rollNo, s.name, fmtMarks2(s.normalisedX100), csvChange(diff.change(p, s), diff.was.get(s.rollNo))]);
      for (const r of p.removed) rows.push([doc.revision, deptName, p.postId, p.title, '', r, diff.was.get(r)?.name ?? '', '', diff.movedAway.has(r) ? 'Moved to another post' : 'No longer selected in this revision']);
    }
    saveBlob(new Blob([csvOf(['Revision', 'Department', 'Post ID', 'Post', 'Rank', 'Roll no', 'Name', 'Normalised marks', 'Change since previous revision'], rows)], { type: 'text/csv;charset=utf-8' }), `selection-${deptId}-rev${doc.revision}${only ? `-${only.postId}` : ''}.csv`);
  };

  return (
    <div className="stack">
      <div className="no-print stack">
        <div className="sel-head">
          <div className="rev-switch" role="group" aria-label="Revision">
            {[...(sel.data?.history ?? [])]
              .sort((a, b) => b.revision - a.revision)
              .map((h) => (
                <button key={h.revision} type="button" aria-pressed={doc.revision === h.revision} onClick={() => choose(h.revision)}>
                  Revision {h.revision}
                  <small>
                    {h.valid ? 'Current' : 'Replaced'}, {kindLabel(h.kind).toLowerCase()}
                  </small>
                </button>
              ))}
          </div>
          <div className="sel-meta">
            <span>
              {kindLabel(doc.kind)}, published {fmtWhen(doc.publishedAt)} (notification {doc.seq})
            </span>
            {tech && doc.digest ? (
              <span className="row" style={{ gap: 2 }}>
                Digest <code className="mono">{doc.digest.slice(0, 12)}…{doc.digest.slice(-4)}</code>
                <CopyButton text={doc.digest} label="Copy" />
              </span>
            ) : null}
          </div>
        </div>

        {!doc.valid ? (
          <Alert tone="warn" title={`Revision ${doc.revision} is no longer valid`}>
            Revision {doc.supersededByRevision} replaced it. This copy is kept so you can see what changed; do not act on it.{' '}
            <button type="button" className="linkbtn" onClick={() => choose(current ?? doc.revision)}>
              Show the current list
            </button>
          </Alert>
        ) : null}
        {doc.reason && doc.revision > 1 ? (
          <p className="sel-reason">
            <b>Reason for revision {doc.revision}:</b> {doc.reason}
          </p>
        ) : null}
        {hasEarlier && !compare && !fallback.error ? <p className="muted small sel-line">Loading revision {prevRev} to mark what changed…</p> : null}
        {hasEarlier && !compare && fallback.error ? (
          <Alert tone="warn" title={`Revision ${prevRev} could not be loaded`}>
            Changes cannot be marked without it. The lists themselves are complete.{' '}
            <button type="button" className="linkbtn" onClick={() => void fallback.reload()}>
              Try again
            </button>
          </Alert>
        ) : null}
        {compare && doc.valid ? (
          <p className="sel-line">
            {totals.changed === 0 && totals.staying === 0
              ? `Nothing changed for your department since revision ${diff.against}: the same candidates, with the same marks.`
              : totals.changed === 0
                ? `Since revision ${diff.against}, no one was added or removed. Marks changed for ${plural(totals.staying, 'candidate')}, shown in the tables below.`
                : `Since revision ${diff.against}, ${plural(totals.changed, 'selection')} changed: ${totals.added} added and ${totals.removed} removed${totals.staying ? `; marks changed for ${totals.staying} more` : ''}.`}
          </p>
        ) : null}

        {doc.posts.length === 0 ? (
          <Empty title="No posts in this notification" icon="file">
            The Board has not defined any posts for your department in this examination yet.
          </Empty>
        ) : (
          <>
            {doc.posts.length > 1 ? (
              <Tabs
                label="Posts"
                value={post?.postId ?? ''}
                onChange={(id) => {
                  setPostId(id);
                  setShow('all');
                  setFind('');
                  setWhole(false);
                }}
                tabs={doc.posts.map((p) => ({ id: p.postId, label: `${p.title} (${p.selected.length})` }))}
              />
            ) : null}
            {post ? (
              <section aria-label={post.title} className="stack">
                <p className="sel-line">
                  <b>
                    {fmtCount(post.selected.length)} of {fmtCount(post.vacancies)}
                  </b>{' '}
                  {post.vacancies === 1 ? 'vacancy' : 'vacancies'} filled{post.selected.length < post.vacancies ? ` (${plural(post.vacancies - post.selected.length, 'vacancy', 'vacancies')} not filled in this revision)` : ''}.
                  {last ? ` Last selected: rank ${fmtCount(last.rank)}, ${fmtMarks2(last.normalisedX100)} marks (for reference only: a correction can move it).` : ''}
                  {compare ? ` Since revision ${diff.against}: ${post.added.length} added, ${post.removed.length} removed${marksChanged > 0 ? `, marks changed for ${marksChanged}` : ''}.` : ''}
                  {!hasEarlier ? ' This is the first list: every name is new.' : ''}
                </p>

                <div className="sel-bar" role="group" aria-label="Find, filter and export">
                  <label className="sel-find">
                    <span className="sr-only">Find in this post by roll number or name</span>
                    <input type="search" placeholder="Find a roll number or name" value={find} onChange={(e) => setFind(e.target.value)} />
                  </label>
                  {compare ? (
                    <div className="seg-toggle" role="group" aria-label="Show">
                      <button type="button" aria-pressed={show === 'all'} onClick={() => setShow('all')}>
                        All <span className="n">{counts.all}</span>
                      </button>
                      <button type="button" aria-pressed={show === 'changed'} disabled={counts.changed === 0} onClick={() => setShow('changed')}>
                        Changed <span className="n">{counts.changed}</span>
                      </button>
                    </div>
                  ) : null}
                  <div className="row sel-actions">
                    <Btn size="sm" variant="outline" icon="download" onClick={() => exportCsv(post)}>
                      Export this post (CSV)
                    </Btn>
                    {doc.posts.length > 1 ? (
                      <Btn size="sm" variant="outline" icon="download" onClick={() => exportCsv()}>
                        Export all posts
                      </Btn>
                    ) : null}
                    <Btn size="sm" variant="ghost" icon="print" onClick={() => setPrinting(true)}>
                      Print
                    </Btn>
                  </div>
                </div>

                <div className={`table-wrap ${doc.valid ? '' : 'stale'}`}>
                  <table className="dt dense sel-table">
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
                        {hasEarlier ? <th>Since revision {prevRev}</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map(({ s, c }) => (
                        <tr key={s.rollNo}>
                          <td className="num">{fmtCount(s.rank)}</td>
                          <td>
                            <button type="button" className="rowlink mono" onClick={() => setAudit(s.rollNo)} aria-label={`History of ${s.rollNo} across revisions`}>
                              {s.rollNo}
                            </button>
                          </td>
                          <td>{s.name}</td>
                          <td className="num">{fmtMarks2(s.normalisedX100)}</td>
                          {showCategory ? <td>{s.category ?? '—'}</td> : null}
                          {hasEarlier ? (
                            <td>
                              <ChangeCell c={c} row={s} w={diff.was.get(s.rollNo)} />
                            </td>
                          ) : null}
                        </tr>
                      ))}
                      {filtered.length === 0 ? (
                        <tr>
                          <td colSpan={columns} className="muted">
                            {term || show !== 'all' ? 'No one in this post matches that filter.' : 'Nobody is selected for this post in this revision.'}
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
                {filtered.length > shown.length ? (
                  <p className="small" role="status">
                    Showing the first {fmtCount(shown.length)} of {fmtCount(filtered.length)} rows.{' '}
                    <button type="button" className="linkbtn" onClick={() => setWhole(true)}>
                      Show all rows
                    </button>
                  </p>
                ) : null}

                <p className="muted small legend">Select a roll number to see that candidate’s history across revisions.</p>

                {compare && post.removed.length ? (
                  <div className="removed">
                    <h4>No longer selected for this post ({post.removed.length})</h4>
                    <div className="table-wrap">
                      <table className="dt dense">
                        <caption className="sr-only">Candidates removed from {post.title} in revision {doc.revision}</caption>
                        <thead>
                          <tr>
                            <th>Roll no.</th>
                            <th>Name</th>
                            <th className="r">Rank in revision {diff.against}</th>
                            <th className="r">Marks in revision {diff.against}</th>
                            <th>Now</th>
                          </tr>
                        </thead>
                        <tbody>
                          {post.removed.map((r) => {
                            const w = diff.was.get(r);
                            return (
                              <tr key={r}>
                                <td>
                                  <button type="button" className="rowlink mono" onClick={() => setAudit(r)} aria-label={`History of ${r} across revisions`}>
                                    {r}
                                  </button>
                                </td>
                                <td>{w?.name ?? '—'}</td>
                                <td className="num">{w ? fmtCount(w.rank) : '—'}</td>
                                <td className="num">{w ? fmtMarks2(w.marks) : '—'}</td>
                                <td className="small">{diff.movedAway.has(r) ? 'Selected for another of your posts' : 'Not selected'}</td>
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

        <p className="muted small sel-note">Read-only. The Board selects by merit and by each candidate’s own post preferences; appointment decisions stay with your department.</p>
        <details className="more about">
          <summary>About this list</summary>
          <ul className="about-list">
            <li>Rank is the position in the examination-wide merit list. Candidates with equal marks and equal tie-breakers share a rank. Marks are normalised and shown to two decimals.</li>
            {hasEarlier ? <li>The “Since revision {prevRev}” column shows what is new or different in this revision. A rank that only moved because others moved is listed, but it is not counted as a change.</li> : null}
            <li>Reservation categories are not applied in this release, so the list has no category column.</li>
            <li>Ranks cannot be edited. Every correction arrives as a numbered revision with its reason, in your notifications.</li>
          </ul>
        </details>
      </div>

      <Drawer open={audit !== null} onClose={() => setAudit(null)} title={audit ? `Selection history of ${audit}` : ''}>
        {audit ? <AuditTrail rollNo={audit} feed={feed} /> : null}
      </Drawer>

      {printing ? <PrintList doc={doc} diff={diff} deptName={deptName} showCategory={showCategory} hasEarlier={hasEarlier} /> : null}
    </div>
  );
}

/** One candidate through every revision this department has received: where they stood, and what changed each time. */
function AuditTrail({ rollNo, feed }: { rollNo: string; feed: Query<FeedDoc> }) {
  const entries = feed.data?.entries;
  if (!entries) return feed.error ? <ErrorNote error={plainError(feed.error)} onRetry={() => void feed.reload()} title="We could not load the notifications" /> : <Skeleton lines={4} />;
  const steps = candidateHistory(entries, rollNo);
  const name = steps.find((s) => s.name)?.name;
  const changes = (i: number): string => {
    const s = steps[i]!;
    const before = steps[i - 1];
    if (!before) return s.selected ? 'First list' : '—';
    if (s.selected && !before.selected) return 'New in this revision';
    if (!s.selected && before.selected) return 'Removed in this revision';
    if (!s.selected) return '—';
    if (s.postId !== before.postId) return `Moved from ${before.postTitle}`;
    const bits: string[] = [];
    if (s.marks !== before.marks) bits.push(`marks ${fmtMarks2(before.marks)} → ${fmtMarks2(s.marks)} (${fmtDelta((s.marks ?? 0) - (before.marks ?? 0))})`);
    if (s.rank !== before.rank) bits.push(`rank ${fmtCount(before.rank)} → ${fmtCount(s.rank)}`);
    return bits.length ? bits.join('; ') : 'Unchanged';
  };
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>
        {name ? <b style={{ color: 'var(--ink)' }}>{name}. </b> : null}Built from your notifications, oldest first. Nothing here is edited by the portal.
      </p>
      <div className="table-wrap">
        <table className="dt dense">
          <caption className="sr-only">Selection history of {rollNo} across revisions</caption>
          <thead>
            <tr>
              <th>Revision</th>
              <th>Published</th>
              <th>On your list</th>
              <th className="r">Rank</th>
              <th className="r">Marks</th>
              <th>What changed</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((s, i) => (
              <tr key={s.revision}>
                <td>
                  Revision {s.revision}
                  <br />
                  <span className="muted small">{kindLabel(s.kind)}</span>
                </td>
                <td className="small">{fmtWhen(s.publishedAt)}</td>
                <td>{s.selected ? s.postTitle : 'Not selected'}</td>
                <td className="num">{s.selected ? fmtCount(s.rank) : '—'}</td>
                <td className="num">{s.selected ? fmtMarks2(s.marks) : '—'}</td>
                <td className="small">{changes(i)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {steps
        .filter((s) => s.revision > 1 && s.reason)
        .map((s) => (
          <p key={s.revision} className="small" style={{ margin: 0 }}>
            <b>Reason for revision {s.revision}:</b> {s.reason}
          </p>
        ))}
    </div>
  );
}

/** What is printed: every post, every row, plain black on white (the screen version is hidden). */
function PrintList({ doc, diff, deptName, showCategory, hasEarlier }: { doc: SelectionDoc; diff: RevisionDiff; deptName: string; showCategory: boolean; hasEarlier: boolean }) {
  return (
    <div className="print-only print-list">
      <h2>
        Selection list · {deptName} · Revision {doc.revision}
        {doc.valid ? '' : ' (replaced: not valid)'}
      </h2>
      <p>
        {kindLabel(doc.kind)}, published {fmtWhen(doc.publishedAt)}. Notification {doc.seq}. Fingerprint of the lists (SHA-256): {doc.digest}.
        {doc.reason && doc.revision > 1 ? ` Reason: ${doc.reason}` : ''}
      </p>
      {doc.posts.map((p) => (
        <section key={p.postId}>
          <h3>
            {p.title}: {fmtCount(p.selected.length)} of {fmtCount(p.vacancies)} {p.vacancies === 1 ? 'vacancy' : 'vacancies'} filled
          </h3>
          <table className="dt dense">
            <thead>
              <tr>
                <th className="r">Rank</th>
                <th>Roll no.</th>
                <th>Name</th>
                <th className="r">Normalised marks</th>
                {showCategory ? <th>Category</th> : null}
                {hasEarlier ? <th>Since revision {diff.against ?? '—'}</th> : null}
              </tr>
            </thead>
            <tbody>
              {p.selected.map((s) => (
                <tr key={s.rollNo}>
                  <td className="num">{fmtCount(s.rank)}</td>
                  <td className="mono">{s.rollNo}</td>
                  <td>{s.name}</td>
                  <td className="num">{fmtMarks2(s.normalisedX100)}</td>
                  {showCategory ? <td>{s.category ?? '—'}</td> : null}
                  {hasEarlier ? <td>{printChange(diff.change(p, s), s, diff.was.get(s.rollNo))}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
          {p.removed.length ? <p>No longer selected for this post: {p.removed.join(', ')}.</p> : null}
        </section>
      ))}
    </div>
  );
}

function NotPublished({ announcedAt, serverAddress }: { announcedAt: string | null; serverAddress: { url: string | null; onAdd: () => void } | null }) {
  const now = useExamClock(30_000);
  const left = announcedAt ? (Date.parse(announcedAt) - now) / 1000 : null;
  return (
    <div className="dept-wait">
      <h3>Your selection list has not been published yet</h3>
      <p>
        {announcedAt ? (
          <>
            Results are announced for <b>{fmtWhen(announcedAt)}</b>
            {left !== null && left > 60 ? ` (in ${fmtDur(left)})` : ''}. Until that minute nobody, the Board included, can see a list.
          </>
        ) : (
          <>The Board has not announced the minute yet. Until results are published nobody can see a list.</>
        )}
      </p>
      <h4>At that minute</h4>
      <ol>
        <li>The list for each of your posts appears on this page, by itself.</li>
        <li>
          A signed notification is sent to your server
          {serverAddress ? (
            serverAddress.url ? (
              <>
                {' '}
                at <span className="mono">{hostOf(serverAddress.url)}</span>.
              </>
            ) : (
              <>
                , but no address is registered yet.{' '}
                <button type="button" className="linkbtn" onClick={serverAddress.onAdd}>
                  Add your server’s address
                </button>
              </>
            )
          ) : (
            '.'
          )}{' '}
          It is also added to your notifications.
        </li>
        <li>A later correction arrives as a numbered revision with its reason; earlier lists stay readable and show as replaced.</li>
      </ol>
    </div>
  );
}
