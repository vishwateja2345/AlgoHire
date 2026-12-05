import { useMemo, useState } from 'react';
import { api } from '../../../lib/api';
import { fmtCount, fmtMarks2 } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Btn, Field, Panel, Tabs } from '../../../ui/comp';
import { DataTable, PanelError, errorInfo, useCursorList } from '../kit';
import type { Col } from '../kit';
import { Note, Tag, Callout as Alert } from '../review/calm';
import { isReadable, replacedBy, revState } from './types';
import type { Manifest, MeritItem, MeritPage, PostSelection, RollHistory, RollHistoryRow, SelectedRow, SelectionsResp } from './types';

type View = 'merit' | 'posts' | 'roll';

const where = (s: MeritItem['selection']): string => (s ? (s.postTitle ?? 'A post') : '');
/** a post's title already names its department ("Revenue: Field Inspector"): the heading says it once */
const postLine = (deptName: string, title: string): string => (title.startsWith(`${deptName}:`) ? title : `${deptName}: ${title}`);

/* ------------------------------------------------------------------ merit list */
function MeritList({ path, rev, all }: { path: (s: string) => string | null; rev: Manifest; all: Manifest[] }) {
  const [selectedOnly, setSelectedOnly] = useState(false);
  const list = useCursorList<MeritItem, number>(
    async (cursor, signal) => {
      const p = await api<MeritPage>(path(`/results/merit?revision=${rev.revision}&limit=100${cursor ? `&cursor=${cursor}` : ''}`)!, { signal });
      return { items: p.items, next: p.nextCursor };
    },
    [rev.revision, rev.digest],
  );
  const rows = useMemo(() => (selectedOnly ? list.rows?.filter((m) => m.selection) : list.rows), [list.rows, selectedOnly]);
  const info = list.error && !list.rows ? errorInfo(list.error) : null;
  const next = replacedBy(all, rev);

  const cols: Array<Col<MeritItem>> = [
    { key: 'pos', header: 'Position', title: 'Strict order: ties are broken by earlier submission, then roll number', cell: (m) => fmtCount(m.position), sort: (m) => m.position, align: 'right' },
    { key: 'rank', header: 'Rank', title: 'Candidates equal on marks, wrong answers and date of birth share a rank (1, 2, 2, 4)', cell: (m) => <b className="num">{fmtCount(m.rank)}</b>, sort: (m) => m.rank, align: 'right' },
    { key: 'roll', header: 'Roll number', cell: (m) => <code>{m.rollNo}</code>, sort: (m) => m.rollNo, nowrap: true },
    { key: 'name', header: 'Name', cell: (m) => m.name || <span className="muted">—</span>, sort: (m) => m.name },
    { key: 'norm', header: 'Normalised', cell: (m) => <b className="num">{fmtMarks2(m.normalisedX100)}</b>, sort: (m) => m.normalisedX100, align: 'right' },
    { key: 'raw', header: 'Raw', cell: (m) => <span className="num">{fmtMarks2(m.rawX100)}</span>, sort: (m) => m.rawX100, align: 'right', hide: 'md' },
    { key: 'wrong', header: 'Wrong', cell: (m) => m.wrong, sort: (m) => m.wrong, align: 'right', hide: 'md' },
    { key: 'shift', header: 'Shift', cell: (m) => m.shift, sort: (m) => m.shift, align: 'right', hide: 'lg' },
    { key: 'sel', header: 'Selected for', cell: (m) => (m.selection ? <b>{where(m.selection)}</b> : <span className="muted">not selected</span>), sort: (m) => m.selection?.postTitle ?? '', csv: (m) => m.selection?.postTitle ?? '' },
  ];

  if (info?.status === 503 || info?.code === 'MERIT_ROWS_MISSING') {
    return (
      <Alert tone="bad" title="The merit list is missing">
        {info.message} An administrator rebuilds it from the audit trail with the recovery tool on the Revisions tab.
      </Alert>
    );
  }

  return (
    <div>
      {rev.status !== 'PUBLISHED' ? (
        <Alert tone="warn" title={`Revision ${rev.revision} is no longer valid`}>
          It was replaced by revision {next ?? 'a later one'}. Its list is kept as the record of what was published then.
        </Alert>
      ) : null}
      <DataTable
        label={`Merit list of revision ${rev.revision}`}
        rows={rows}
        columns={cols}
        rowKey={(m) => String(m.position)}
        error={list.error}
        onRetry={() => void list.reload()}
        service="Result publication"
        refreshing={list.refreshing}
        pageSize={0}
        maxHeight={480}
        totalCount={rev.count ?? undefined}
        searchPlaceholder="Search the rows loaded: roll number, name, post"
        toolbar={
          <label className="check rd-selonly">
            <input type="checkbox" checked={selectedOnly} onChange={(e) => setSelectedOnly(e.target.checked)} />
            <span>Selected only</span>
          </label>
        }
        more={{ hasMore: list.hasMore, loading: list.loadingMore, error: list.moreError, onMore: () => void list.loadMore(), label: 'Load the next 100' }}
        emptyTitle={selectedOnly ? 'No selected candidate in the rows loaded' : 'The merit list is empty'}
        csv={`merit-revision-${rev.revision}`}
        footer={
          <span className="muted">
            Showing positions 1 to {fmtCount(list.rows?.length ?? 0)} of {fmtCount(rev.count)}. The search and “selected only” work on the rows loaded; for one department or post use <b>Selections by post</b>, and for one candidate use <b>Find a roll number</b>.
          </span>
        }
      />
    </div>
  );
}

/* ------------------------------------------------------------------ selections by department and post */
interface PostRow extends PostSelection {
  deptId: string;
  deptName: string;
}

function Posts({ path, rev }: { path: (s: string) => string | null; rev: Manifest }) {
  const q = useApi<SelectionsResp>(path(`/results/selections?revision=${rev.revision}`));
  const [dept, setDept] = useState('');
  const [post, setPost] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const all = useMemo<PostRow[]>(() => (q.data?.departments ?? []).flatMap((d) => d.posts.map((p) => ({ ...p, deptId: d.deptId, deptName: d.deptName }))), [q.data]);
  const posts = useMemo(() => all.filter((p) => (!dept || p.deptId === dept) && (!post || p.postId === post)), [all, dept, post]);
  const chosen = all.find((p) => p.postId === open) ?? null;
  const filled = (p: PostRow) => p.selected.length;

  const cols: Array<Col<PostRow>> = [
    { key: 'dept', header: 'Department', cell: (p) => <b>{p.deptName}</b>, sort: (p) => p.deptName },
    { key: 'post', header: 'Post', cell: (p) => <span>{p.title}</span>, sort: (p) => p.title },
    { key: 'vac', header: 'Vacancies', cell: (p) => fmtCount(p.vacancies), sort: (p) => p.vacancies, align: 'right' },
    { key: 'sel', header: 'Selected', cell: (p) => <b className="num">{fmtCount(filled(p))}</b>, sort: (p) => filled(p), align: 'right' },
    {
      key: 'fill',
      header: 'Filled',
      cell: (p) => (filled(p) >= p.vacancies ? <Tag>Filled</Tag> : <Tag tone="warn">{p.vacancies - filled(p)} vacant</Tag>),
      sort: (p) => p.vacancies - filled(p),
    },
    {
      key: 'cut',
      header: 'Last selected',
      title: 'The merit position and normalised marks of the last candidate selected for the post: the cut-off of this revision',
      cell: (p) => {
        const last = p.selected[p.selected.length - 1];
        return last ? (
          <span className="num nowrap">
            position {fmtCount(last.position)}, {fmtMarks2(last.normalisedX100)} marks
          </span>
        ) : (
          <span className="muted">—</span>
        );
      },
      sort: (p) => p.selected[p.selected.length - 1]?.position ?? 0,
      hide: 'md',
    },
  ];
  const cand: Array<Col<SelectedRow>> = [
    { key: 'pos', header: 'Position', cell: (c) => fmtCount(c.position), sort: (c) => c.position, align: 'right' },
    { key: 'rank', header: 'Rank', cell: (c) => <b className="num">{fmtCount(c.rank)}</b>, sort: (c) => c.rank, align: 'right' },
    { key: 'roll', header: 'Roll number', cell: (c) => <code>{c.rollNo}</code>, sort: (c) => c.rollNo, nowrap: true },
    { key: 'name', header: 'Name', cell: (c) => c.name || <span className="muted">—</span>, sort: (c) => c.name },
    { key: 'norm', header: 'Normalised', cell: (c) => <b className="num">{fmtMarks2(c.normalisedX100)}</b>, sort: (c) => c.normalisedX100, align: 'right' },
  ];

  return (
    <div>
      {q.error && !q.data ? <PanelError error={q.error} onRetry={() => void q.reload()} service="Result publication" /> : null}
      <div className="kit-filters" role="group" aria-label="Filter posts">
        <Field label="Department" className="rd-ff">
          <select
            value={dept}
            onChange={(e) => {
              setDept(e.target.value);
              setPost('');
              setOpen(null);
            }}
          >
            <option value="">All departments</option>
            {(q.data?.departments ?? []).map((d) => (
              <option key={d.deptId} value={d.deptId}>
                {d.deptName}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Post" className="rd-ff">
          <select
            value={post}
            onChange={(e) => {
              setPost(e.target.value);
              setOpen(e.target.value || null);
            }}
          >
            <option value="">All posts</option>
            {all
              .filter((p) => !dept || p.deptId === dept)
              .map((p) => (
                <option key={p.postId} value={p.postId}>
                  {p.title}
                </option>
              ))}
          </select>
        </Field>
        {dept || post ? (
          <Btn
            size="sm"
            variant="ghost"
            onClick={() => {
              setDept('');
              setPost('');
              setOpen(null);
            }}
          >
            Clear filters
          </Btn>
        ) : null}
      </div>
      <DataTable
        label={`Posts and selections of revision ${rev.revision}`}
        rows={q.data ? posts : undefined}
        columns={cols}
        rowKey={(p) => p.postId}
        refreshing={q.refreshing}
        pageSize={0}
        maxHeight={320}
        onRowClick={(p) => setOpen(p.postId)}
        selectedKey={open}
        searchPlaceholder="Find a department or post…"
        csv={`selections-revision-${rev.revision}`}
        emptyTitle="No post matches"
        footer={<span className="muted">Selection is by merit position: each candidate takes the first post in their preference list that still has a vacancy. Open a row to see who was selected.</span>}
      />
      {chosen ? (
        <section className="rd-cands" aria-label={`Selected for ${chosen.title}`}>
          <header>
            <h4 className="cm-h">{postLine(chosen.deptName, chosen.title)}</h4>
            <span className="muted">
              {fmtCount(filled(chosen))} selected of {fmtCount(chosen.vacancies)} vacancies
            </span>
          </header>
          <DataTable label={`Candidates selected for ${chosen.title}`} rows={chosen.selected} columns={cand} rowKey={(c) => c.rollNo} pageSize={0} maxHeight={300} csv={`selected-${chosen.title}-revision-${rev.revision}`} emptyTitle="Nobody was selected for this post" />
        </section>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ one candidate */
function Roll({ path }: { path: (s: string) => string | null }) {
  const [text, setText] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const q = useApi<RollHistory>(asked ? path(`/results/merit/${encodeURIComponent(asked)}`) : null);
  const cols: Array<Col<RollHistoryRow>> = [
    { key: 'rev', header: 'Revision', cell: (h) => <b>Revision {h.revision}</b>, sort: (h) => h.revision, nowrap: true },
    { key: 'valid', header: 'State', cell: (h) => <Tag>{h.valid ? 'Valid' : 'Replaced'}</Tag> },
    { key: 'rank', header: 'Rank', cell: (h) => <b className="num">{fmtCount(h.rank)}</b>, sort: (h) => h.rank, align: 'right' },
    { key: 'pos', header: 'Position', cell: (h) => fmtCount(h.position), sort: (h) => h.position, align: 'right', hide: 'md' },
    { key: 'norm', header: 'Normalised', cell: (h) => <span className="num">{fmtMarks2(h.normalisedX100)}</span>, sort: (h) => h.normalisedX100, align: 'right' },
    { key: 'raw', header: 'Raw', cell: (h) => <span className="num">{fmtMarks2(h.rawX100)}</span>, sort: (h) => h.rawX100, align: 'right', hide: 'md' },
    { key: 'sel', header: 'Selected for', cell: (h) => (h.selection ? <b>{where(h.selection)}</b> : <span className="muted">not selected</span>) },
    { key: 'why', header: 'Reason for the revision', cell: (h) => <span title={h.reason ?? ''}>{h.reason ? (h.reason.length > 60 ? `${h.reason.slice(0, 59)}…` : h.reason) : <span className="muted">initial publication</span>}</span>, hide: 'lg' },
  ];
  return (
    <div>
      <form
        className="dk-inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          setAsked(text.trim().toUpperCase() || null);
        }}
      >
        <Field label="Roll number" hint="The candidate’s result in the live revision, and in every earlier one.">
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="for example SG26000123" className="mono" spellCheck={false} autoComplete="off" />
        </Field>
        <Btn type="submit" disabled={!text.trim()}>
          Look up
        </Btn>
      </form>
      {asked ? (
        <div style={{ marginTop: 12 }}>
          {q.error && !q.data ? <PanelError error={q.error} service="Result publication" missing={`No published result for roll number ${asked}.`} /> : null}
          {!q.data && !q.error ? <div className="skel" style={{ height: 80 }} /> : null}
          {q.data ? (
            <>
              <p style={{ marginTop: 0 }}>
                <b>{q.data.name || 'Name not shown'}</b> <code>{q.data.rollNo}</code>
                {q.data.current ? <> · live revision {q.data.liveRevision}: rank <b className="num">{fmtCount(q.data.current.rank)}</b>, {q.data.current.selection ? `selected for ${where(q.data.current.selection)}` : 'not selected'}</> : null}
              </p>
              <DataTable label={`Results of ${q.data.rollNo} in every published revision`} rows={q.data.history} columns={cols} rowKey={(h) => String(h.revision)} pageSize={0} maxHeight={240} emptyTitle="No published revision includes this roll number" />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ the explorer */
export function Explorer({ path, manifests, gotoRevisions }: { path: (s: string) => string | null; manifests: Manifest[]; gotoRevisions: () => void }) {
  const readable = useMemo(() => manifests.filter(isReadable).sort((a, b) => b.revision - a.revision), [manifests]);
  const live = readable.find((r) => r.status === 'PUBLISHED');
  const [pick, setPick] = useState<number | null>(null);
  const [view, setView] = useState<View>('merit');
  const rev = readable.find((r) => r.revision === pick) ?? live ?? readable[0];

  if (!rev) {
    return (
      <Panel title="Merit list and selections" dense>
        <Alert tone="info" title="Nothing to explore until a revision is published">
          The merit list and the selections open for a revision once it is published and its announced time has passed on the exam clock. Before that, staff see the manifest (counts, digest, versions) and never a candidate’s result.{' '}
          <button type="button" className="linkbtn" onClick={gotoRevisions}>
            See the revisions
          </button>
        </Alert>
      </Panel>
    );
  }
  return (
    <Panel title="Merit list and selections" dense>
      <div className="rd-explore-head">
        <Field label="Revision" className="rd-revpick">
          <select value={rev.revision} onChange={(e) => setPick(Number(e.target.value))}>
            {readable.map((r) => (
              <option key={r.revision} value={r.revision}>
                Revision {r.revision} ({revState(r).label.toLowerCase()})
              </option>
            ))}
          </select>
        </Field>
        <Note>
          Ranked by normalised marks; ties are broken by fewer wrong answers, then earlier date of birth. Equal candidates share a rank number but each has a distinct merit position. {rev.status === 'SUPERSEDED' ? `Revision ${rev.revision} has been replaced and no longer counts.` : `Revision ${rev.revision} is the live result.`}
        </Note>
      </div>
      <div style={{ marginTop: 10 }}>
        <Tabs<View>
          label="Merit list views"
          value={view}
          onChange={setView}
          tabs={[
            { id: 'merit', label: 'Merit list' },
            { id: 'posts', label: 'Selections by post' },
            { id: 'roll', label: 'Find a roll number' },
          ]}
        />
      </div>
      <div style={{ marginTop: 10 }}>{view === 'merit' ? <MeritList key={rev.revision} path={path} rev={rev} all={manifests} /> : view === 'posts' ? <Posts key={rev.revision} path={path} rev={rev} /> : <Roll path={path} />}</div>
    </Panel>
  );
}
