import { useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useExam } from '../../lib/exam';
import { fmtCount, fmtDelta, fmtMarks2 } from '../../lib/format';
import { deptName } from '../../lib/reference';
import { Badge, Btn, CopyButton, Timeline } from '../../ui/comp';
import type { TimelineItem } from '../../ui/comp';
import { CountUp, Emblem, MarkerCircle, RubberStamp } from '../../ui/graphics';
import { Icon } from '../../ui/Icon';
import { BOARD, HELPLINE, useFeed } from '../../ui/shell';
import { Histogram, describeHistogram } from './Chart';
import { applyNorm, bucketIndex, chipsOf, cutoffView, docRef, fmtPercentile, fmtWhen, ledgerOf, normInputs, percentileOf, reasonText, revisionTitle, yourAnswerText } from './model';
import type { Cutoff, ResultDoc, ResultStats, RevisionEntry } from './model';
import './scorecard.css';

/** What the scoring service can say about the sheet behind a result (signed-in view only). */
export interface Trace {
  sheetId?: string | null;
  imageKey?: string | null;
  imageSha256?: string | null;
  keyVersion?: number;
  specVersion?: number;
  normRunId?: string | null;
  bonus?: number | null;
}

export interface ScorecardProps {
  doc: ResultDoc;
  /** public statistics; they are used only when they describe this very revision */
  stats?: ResultStats | null;
  /** play the count-up, marker and stamp (first opening of this revision in the session, or Replay) */
  animate?: boolean;
  /** the signed-in view adds traceability */
  authenticated?: boolean;
  trace?: Trace | null;
  /** the posts the candidate applied for, in order (signed-in view), so cut-offs can be compared with their own choices */
  prefs?: string[];
  /** extra buttons in the action row (e.g. "View my answer sheet") */
  extraActions?: ReactNode;
  onReplay?: () => void;
  /** the objection window is open: link to it */
  objectionOpen?: boolean;
  headingId?: string;
}

/* ------------------------------------------------------------------ security print: a band of interlaced waves */
function Guilloche() {
  const paths = useMemo(() => {
    const W = 1200;
    const mid = 15;
    const wave = (wl: number, amp: number, phase: number): string => {
      let d = '';
      for (let x = 0; x <= W; x += 6) d += `${x === 0 ? 'M' : 'L'}${x} ${(mid + amp * Math.sin((x / wl) * Math.PI * 2 + phase)).toFixed(1)}`;
      return d;
    };
    const out: Array<{ d: string; t: 'a' | 'b' }> = [];
    for (let k = 0; k < 6; k++) out.push({ d: wave(190, 11, (k * Math.PI) / 6), t: 'a' });
    for (let k = 0; k < 4; k++) out.push({ d: wave(95, 7, (k * Math.PI) / 4 + 0.6), t: 'b' });
    return out;
  }, []);
  return (
    <svg className="guil" viewBox="0 0 1200 30" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      {paths.map((p, i) => (
        <path key={i} className={p.t} d={p.d} />
      ))}
    </svg>
  );
}

const Chip = ({ tone, children }: { tone: 'ok' | 'bad' | 'warn' | 'info'; children: ReactNode }) => <span className={`chip ${tone === 'info' ? '' : tone}`}>{children}</span>;

/* ------------------------------------------------------------------ headline figures */
function Headline({ doc, stats, animate }: { doc: ResultDoc; stats: ResultStats | null; animate: boolean }) {
  const n = stats?.candidates ?? null;
  const p = percentileOf(doc.rank, n);
  const selected = !!doc.selection;
  // the rank "falls" from the size of the field to its place; fixed on first render so a late statistics response cannot restart it
  const from = useRef(n ?? Math.max(doc.rank * 3, doc.rank + 500)).current;
  const marks = doc.marks.normalisedX100 / 100;
  return (
    <section className="sc-headline" aria-label="Headline figures">
      <div className="fig fig-marks">
        <span className="k">Normalised marks</span>
        <span className="big">{animate ? <CountUp to={marks} decimals={2} ms={1500} delay={250} /> : <span className="num">{fmtMarks2(doc.marks.normalisedX100)}</span>}</span>
        <span className="sub">
          Raw marks <b className="num">{fmtMarks2(doc.marks.rawX100)}</b> before normalisation
        </span>
      </div>
      <div className="fig fig-rank">
        <span className="k">Rank</span>
        <span className="big">
          <MarkerCircle delay={animate ? 2400 : 0} tone={selected ? 'maroon' : 'sun'}>
            {animate ? <CountUp to={doc.rank} from={from} ms={1700} delay={650} /> : <span className="num">{fmtCount(doc.rank)}</span>}
          </MarkerCircle>
        </span>
        <span className="sub">{n ? <>of {fmtCount(n)} candidates</> : 'in the merit list'}</span>
      </div>
      {p !== null ? (
        <div className="fig fig-pct">
          <span className="k">Percentile</span>
          <span className="big mid">
            <span className="num">{doc.rank === 1 ? '100' : fmtPercentile(p).replace('%', '')}</span>
            <small>%</small>
          </span>
          <span className="sub">{doc.rank === 1 ? 'Ranked first' : `Higher than ${fmtPercentile(p)} of candidates`}</span>
        </div>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ verdict */
function plainGap(rankGap: number, marksGapX100: number, inside: boolean): string {
  const places = fmtCount(Math.abs(rankGap));
  const marks = fmtMarks2(Math.abs(marksGapX100));
  if (rankGap === 0) return 'exactly at the cut-off: the last candidate selected for this post';
  const m = marksGapX100 === 0 ? 'equal to the cut-off marks' : marksGapX100 > 0 ? `${marks} marks above the cut-off marks` : `${marks} marks ${inside ? 'below' : 'short of'} the cut-off marks`;
  return inside ? `${places} place${rankGap === 1 ? '' : 's'} inside the cut-off rank and ${m}` : `${places} place${rankGap === -1 ? '' : 's'} beyond the cut-off rank and ${m}`;
}

function Verdict({ doc, stats, prefs, animate, shortName, authenticated, objectionOpen }: { doc: ResultDoc; stats: ResultStats | null; prefs: string[]; animate: boolean; shortName: string; authenticated: boolean; objectionOpen: boolean }) {
  const sel = doc.selection;
  const cur = doc.revisions.find((r) => r.revision === doc.revision);
  const ch = cur?.change ?? null;
  const prevSel = ch?.prevSelection ?? null;
  const unchanged = doc.revision >= 2 && !ch;
  if (sel) {
    const cv = cutoffView(sel.postId, stats, doc.rank, doc.marks.normalisedX100);
    return (
      <section className="sc-verdict" data-tone="ok" aria-label="Selection">
        <div className="vd-main">
          <span className="vd-label">
            <Icon name="check-circle" size={16} /> Selected
          </span>
          <h3>{sel.postTitle}</h3>
          <p className="vd-sub">Recruiting department: {deptName(sel.deptId)}</p>
          {unchanged ? <p className="vd-note">Revision {doc.revision} did not change your result.</p> : null}
          {ch && !prevSel ? <p className="vd-note">New in revision {doc.revision}: you were not selected in revision {ch.prevRevision}.</p> : null}
          {ch && prevSel && prevSel.postId !== sel.postId ? (
            <p className="vd-note">
              Changed in revision {doc.revision}: in revision {ch.prevRevision} you were selected for {prevSel.postTitle}.
            </p>
          ) : null}
          {cv ? (
            <p className="vd-cut">
              Cut-off for this post in revision {doc.revision}: last selected rank <b className="num">{fmtCount(cv.cutoff.lastSelectedRank)}</b>, marks <b className="num">{fmtMarks2(cv.cutoff.lastSelectedNormalisedX100)}</b>. You are {plainGap(cv.rankGap, cv.marksGapX100, cv.inside)}.
            </p>
          ) : null}
          <dl className="vd-mn">
            <div>
              <dt>What this means</dt>
              <dd>The Board took candidates in rank order and gave each the first post on their preference list that still had a vacancy. This is the post that came to you.</dd>
            </div>
            <div>
              <dt>What to do next</dt>
              <dd>Keep this scorecard. The Board sends the selection list for {deptName(sel.deptId)} to the department directly. If a later revision changes your selection, you are told by SMS or WhatsApp and this page shows the new revision.</dd>
            </div>
          </dl>
        </div>
        <div className="stamp-slot">
          <RubberStamp top={shortName} center={['SELECTED']} bottom={`REVISION ${doc.revision}`} tone="green" delay={animate ? 3000 : 0} />
        </div>
      </section>
    );
  }

  const cuts = stats?.cutoffs ?? [];
  const far = cuts.length ? cuts.reduce((a, c) => (c.lastSelectedRank > a.lastSelectedRank ? c : a), cuts[0]!) : null;
  const prefViews = prefs.map((id, i) => ({ i, id, cv: cutoffView(id, stats, doc.rank, doc.marks.normalisedX100) })).filter((x): x is { i: number; id: string; cv: NonNullable<ReturnType<typeof cutoffView>> } => !!x.cv);
  const lostCut = prevSel ? cutoffView(prevSel.postId, stats, doc.rank, doc.marks.normalisedX100) : null;
  return (
    <section className="sc-verdict" data-tone="neutral" aria-label="Selection">
      <div className="vd-main">
        <span className="vd-label">
          <Icon name="info" size={16} /> {prevSel ? 'Selection withdrawn in this revision' : 'Not selected in this revision'}
        </span>
        <h3>{prevSel ? `Revision ${doc.revision} does not select you.` : 'No post has come to you in this revision.'}</h3>
        {prevSel ? (
          <p className="vd-sub">
            In revision {ch!.prevRevision} you were selected for <b>{prevSel.postTitle}</b>. The correction changed the merit list: your rank moved from <span className="num">{fmtCount(ch!.prevRank ?? 0)}</span> to <b className="num">{fmtCount(doc.rank)}</b>, and no post on your list has a place for you now.
            {lostCut ? (
              <>
                {' '}
                The cut-off for {prevSel.postTitle} in revision {doc.revision} is rank <span className="num">{fmtCount(lostCut.cutoff.lastSelectedRank)}</span> (marks <span className="num">{fmtMarks2(lostCut.cutoff.lastSelectedNormalisedX100)}</span>); you are {plainGap(lostCut.rankGap, lostCut.marksGapX100, lostCut.inside)}.
              </>
            ) : null}
          </p>
        ) : (
          <p className="vd-sub">
            Your rank is <b className="num">{fmtCount(doc.rank)}</b>
            {stats ? (
              <>
                {' '}
                among <span className="num">{fmtCount(stats.candidates)}</span> candidates
              </>
            ) : null}
            . Selection depends on your rank and on the posts you listed, so a strong rank can still miss the post you wanted.
          </p>
        )}
        {unchanged ? <p className="vd-note">Revision {doc.revision} did not change your result.</p> : null}
        {prefViews.length ? (
          <ul className="vd-prefs">
            {prefViews.map(({ i, cv }) => (
              <li key={cv.cutoff.postId}>
                <b>
                  {i + 1}. {cv.cutoff.postTitle}
                </b>
                : last selected rank <span className="num">{fmtCount(cv.cutoff.lastSelectedRank)}</span>, marks <span className="num">{fmtMarks2(cv.cutoff.lastSelectedNormalisedX100)}</span>. You were {plainGap(cv.rankGap, cv.marksGapX100, cv.inside)}.
              </li>
            ))}
          </ul>
        ) : far && !prevSel ? (
          <p className="vd-cut">
            For reference, the lowest-ranked candidate selected for any post was ranked <b className="num">{fmtCount(far.lastSelectedRank)}</b> (marks <span className="num">{fmtMarks2(far.lastSelectedNormalisedX100)}</span>). The cut-off of every post is listed below.
          </p>
        ) : null}
        <dl className="vd-mn">
          <div>
            <dt>What this means</dt>
            <dd>The Board took candidates in rank order, each into the first post on their list that still had a vacancy. When your turn came, every post on your list was already full.</dd>
          </div>
          <div>
            <dt>What to do next</dt>
            <dd>
              <ul>
                {prevSel && doc.explain ? <li>Read “Why your marks changed” below: it lists every question and parameter that moved.</li> : null}
                <li>Compare your marks with the cut-offs below.</li>
                <li>{authenticated ? 'Open your answer sheet and check the marks ledger line by line.' : 'Check the marks ledger below line by line.'}</li>
                {objectionOpen ? <li>The objection window is still open: file it from the answer key page.</li> : null}
                <li>
                  If you think something is wrong, write to the helpdesk with your document reference. A correction is published as a new numbered revision, and you are told if it changes your result.
                </li>
                {prevSel ? <li>The Board has told the department concerned about the change.</li> : null}
              </ul>
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ marks ledger, composition, normalisation */
function Composition({ doc, bonus }: { doc: ResultDoc; bonus: number }) {
  const m = doc.marks;
  const total = m.correct + m.wrong + m.blank + bonus || 1;
  const parts = [
    { k: 'c', label: 'Correct', n: m.correct },
    { k: 'w', label: 'Wrong', n: m.wrong },
    { k: 'b', label: 'Not attempted', n: m.blank },
    ...(bonus > 0 ? [{ k: 'd', label: 'Dropped (credited)', n: bonus }] : []),
  ];
  const text = parts.map((p) => `${p.n} ${p.label.toLowerCase()}`).join(', ');
  return (
    <div className="comp">
      <div className="seg-bar" role="img" aria-label={`Answer composition of ${total} questions: ${text}`}>
        {parts.map((p) => (
          <i key={p.k} className={`seg-${p.k}`} style={{ width: `${(p.n / total) * 100}%` }} />
        ))}
      </div>
      <ul className="comp-key">
        {parts.map((p) => (
          <li key={p.k}>
            <i className={`seg-${p.k}`} aria-hidden="true" />
            {p.label} <b className="num">{p.n}</b> <span className="muted num">({((p.n / total) * 100).toFixed(1)}%)</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Ledger({ doc, stats, trace }: { doc: ResultDoc; stats: ResultStats | null; trace?: Trace | null }) {
  const lg = ledgerOf(doc.marks, trace?.bonus);
  const p = normInputs(doc, stats);
  const raw = doc.marks.rawX100 / 100;
  const calc = p ? applyNorm(raw, p) : null;
  const published = doc.marks.normalisedX100 / 100;
  const diff = calc === null ? null : Math.abs(calc - published);
  const shiftsLine = (() => {
    if (!stats || stats.shifts.length < 2) return null;
    const mine = stats.shifts.find((s) => s.shift === doc.marks.shift);
    const mean = (s?: { mean?: number | null; meanMarks?: number | null }): number | null => (typeof s?.mean === 'number' ? s.mean / 100 : typeof s?.meanMarks === 'number' ? s.meanMarks : null);
    const om = mean(stats.overall);
    const sm = mean(mine);
    return sm !== null && om !== null ? { sm, om } : null;
  })();
  return (
    <section className="sc-sec" aria-labelledby="sc-ledger-h">
      <h3 className="sc-h" id="sc-ledger-h">
        How your marks were worked out
      </h3>
      <div className="table-wrap">
        <table className="dt ledger">
          <caption className="sr-only">Marks ledger</caption>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col" className="r">
                Questions
              </th>
              <th scope="col" className="r">
                Marks each
              </th>
              <th scope="col" className="r">
                Marks
              </th>
            </tr>
          </thead>
          <tbody>
            {lg.lines.map((l) => (
              <tr key={l.key}>
                <th scope="row">{l.label}</th>
                <td className="num r">{l.count === null ? '' : fmtCount(l.count)}</td>
                <td className="num r">{l.eachX100 === null ? '' : l.eachX100 === 0 ? '0.00' : fmtDelta(l.eachX100)}</td>
                <td className="num r">{l.totalX100 === 0 ? '0.00' : fmtDelta(l.totalX100)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Raw marks</td>
              <td className="num r">{fmtCount(lg.questions)}</td>
              <td />
              <td className="num r">{fmtMarks2(doc.marks.rawX100)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <Composition doc={doc} bonus={lg.bonus} />

      <div className="norm">
        <h4>
          Normalisation <span className="muted">shift {doc.marks.shift}</span>
        </h4>
        <p>The papers of different shifts are not identical, so raw marks are put on one scale before candidates are ranked together. Marks are kept in hundredths and rounded half up to two decimals.</p>
        <div className="norm-eq">
          <div className="eq-row">
            <span className="lhs">Normalised</span> = (raw − shift mean) ÷ shift SD × overall SD + overall mean
          </div>
          {p && calc !== null && diff !== null && diff <= 0.011 ? (
            <>
              <div className="eq-row">
                = ({raw.toFixed(2)} − {p.shiftMean.toFixed(2)}) ÷ {p.shiftSd.toFixed(2)} × {p.overallSd.toFixed(2)} + {p.overallMean.toFixed(2)}
              </div>
              <div className="eq-row res">
                = <b className="num">{fmtMarks2(doc.marks.normalisedX100)}</b>
              </div>
            </>
          ) : (
            <div className="eq-row res">
              Your normalised marks: <b className="num">{fmtMarks2(doc.marks.normalisedX100)}</b>
            </div>
          )}
        </div>
        {p && diff !== null && diff <= 0.011 ? (
          <dl className="sc-kv sc-kv-tight">
            <div>
              <dt>Shift {p.shift} mean (raw marks)</dt>
              <dd className="num">{p.shiftMean.toFixed(2)}</dd>
            </div>
            <div>
              <dt>Shift {p.shift} SD</dt>
              <dd className="num">{p.shiftSd.toFixed(2)}</dd>
            </div>
            <div>
              <dt>Overall mean (raw marks)</dt>
              <dd className="num">{p.overallMean.toFixed(2)}</dd>
            </div>
            <div>
              <dt>Overall SD</dt>
              <dd className="num">{p.overallSd.toFixed(2)}</dd>
            </div>
          </dl>
        ) : null}
        {shiftsLine ? (
          <p className="muted small">
            Raw marks in your shift averaged <b className="num">{shiftsLine.sm.toFixed(2)}</b>; across all shifts they averaged <b className="num">{shiftsLine.om.toFixed(2)}</b>. Normalisation makes up for that difference between papers.
          </p>
        ) : null}
        {!p ? <p className="muted small">The shift parameters of this revision are published with the result notification; they are not available to this page right now.</p> : null}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ distribution and cut-offs */
function CutoffTable({ stats, doc, prefs }: { stats: ResultStats; doc: ResultDoc; prefs: string[] }) {
  const [q, setQ] = useState('');
  const mine = doc.selection?.postId;
  const rows = useMemo(() => {
    const order = (c: Cutoff): number => {
      const i = prefs.indexOf(c.postId);
      return c.postId === mine ? -2 : i >= 0 ? -1 + i / 10 : 0;
    };
    return [...stats.cutoffs].sort((a, b) => order(a) - order(b) || a.postId.localeCompare(b.postId));
  }, [stats.cutoffs, prefs, mine]);
  const shown = rows.filter((c) => c.postTitle.toLowerCase().includes(q.trim().toLowerCase()));
  const id = useId();
  return (
    <details className="cut no-print">
      <summary>Cut-offs by post, revision {doc.revision}</summary>
      <div className="cut-body">
        <p className="muted small">
          <b>Last selected rank</b> is the rank of the lowest-ranked candidate selected for the post; <b>last selected marks</b> are that candidate's normalised marks. They describe revision {doc.revision} only: a later revision can change them.
        </p>
        <div className="cut-filter">
          <label htmlFor={id} className="sr-only">
            Filter posts
          </label>
          <input id={id} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter posts, for example Revenue" autoComplete="off" />
          <span className="muted small" role="status">
            {shown.length} of {rows.length} posts
          </span>
        </div>
        <div className="table-wrap cut-scroll">
          <table className="dt dense">
            <thead>
              <tr>
                <th scope="col">Post</th>
                <th scope="col" className="r">
                  Selected
                </th>
                <th scope="col" className="r">
                  Last selected rank
                </th>
                <th scope="col" className="r">
                  Last selected marks
                </th>
                <th scope="col" className="r">
                  Your rank against it
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => {
                const gap = c.lastSelectedRank - doc.rank;
                return (
                  <tr key={c.postId} className={c.postId === mine ? 'hl' : ''}>
                    <th scope="row">
                      {c.postTitle}
                      {c.postId === mine ? <Badge tone="ok">Your post</Badge> : prefs.includes(c.postId) ? <Badge tone="info">Your choice {prefs.indexOf(c.postId) + 1}</Badge> : null}
                    </th>
                    <td className="num r">{fmtCount(c.selected)}</td>
                    <td className="num r">{fmtCount(c.lastSelectedRank)}</td>
                    <td className="num r">{fmtMarks2(c.lastSelectedNormalisedX100)}</td>
                    <td className="num r">{gap >= 0 ? `${fmtCount(gap)} inside` : `${fmtCount(-gap)} beyond`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}

function Distribution({ doc, stats, prefs }: { doc: ResultDoc; stats: ResultStats; prefs: string[] }) {
  const hist = stats.histogram;
  const own = cutoffView(doc.selection?.postId ?? prefs[0], stats, doc.rank, doc.marks.normalisedX100);
  const cutX = own?.cutoff.lastSelectedNormalisedX100 ?? null;
  const cutText = doc.selection ? 'The last selected marks for your post are' : own ? `The last selected marks for ${own.cutoff.postTitle}, your first choice, are` : '';
  const text = describeHistogram(hist, stats.candidates, doc.marks.normalisedX100, cutText ? cutX : null, cutText);
  const mi = bucketIndex(hist, doc.marks.normalisedX100);
  return (
    <section className="sc-sec" aria-labelledby="sc-dist-h">
      <h3 className="sc-h" id="sc-dist-h">
        Where you stand
      </h3>
      <figure className="dist">
        <Histogram hist={hist} markX100={doc.marks.normalisedX100} cutoffX100={cutText ? cutX : null} label={text} />
        <figcaption>
          Normalised marks of all {fmtCount(stats.candidates)} candidates in revision {doc.revision}, in bands of {(hist[0]!.to - hist[0]!.from) / 100} marks. Your band is saffron
          {cutText ? '; bands at or above the cut-off are darker' : ''}.
        </figcaption>
        <p className="sr-only">{text}</p>
      </figure>
      <details className="no-print dist-table">
        <summary>Show the bands as a table</summary>
        <div className="table-wrap">
          <table className="dt dense">
            <thead>
              <tr>
                <th scope="col">Marks band</th>
                <th scope="col" className="r">
                  Candidates
                </th>
                <th scope="col" className="r">
                  Share
                </th>
              </tr>
            </thead>
            <tbody>
              {hist.map((b, i) => (
                <tr key={b.from} className={i === mi ? 'hl' : ''}>
                  <th scope="row">
                    {b.from / 100} to {b.to / 100}
                    {i === mi ? <Badge tone="sun">Your band</Badge> : null}
                  </th>
                  <td className="num r">{fmtCount(b.count)}</td>
                  <td className="num r">{((b.count / stats.candidates) * 100).toFixed(2)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {stats.cutoffs.length ? <CutoffTable stats={stats} doc={doc} prefs={prefs} /> : null}
    </section>
  );
}

/* ------------------------------------------------------------------ revision history */
function History({ doc }: { doc: ResultDoc }) {
  const { notes } = useFeed();
  const list = [...doc.revisions].sort((a, b) => b.revision - a.revision);
  const versionsOf = (e: RevisionEntry): string | null => {
    const n = notes.find((x) => x.revision === e.revision);
    if (n?.keyVersion && n.specVersion) return `Answer key version ${n.keyVersion}, normalisation version ${n.specVersion}`;
    if (e.revision === doc.revision) return `Answer key version ${doc.keyVersion}, normalisation version ${doc.specVersion}`;
    if (doc.explain && e.revision === doc.revision - 1) return `Answer key version ${doc.explain.prev.keyVersion}, normalisation version ${doc.explain.prev.specVersion}`;
    return null;
  };
  const items: TimelineItem[] = list.map((e) => {
    const current = e.revision === doc.revision;
    const chips = chipsOf(e);
    const unchanged = e.revision >= 2 && e.change === null;
    const v = versionsOf(e);
    return {
      when: fmtWhen(e.publishedAt),
      state: current ? 'now' : 'done',
      what: (
        <>
          {revisionTitle(e.revision, e.kind)} {current ? <Badge tone="sun">Current</Badge> : null}
        </>
      ),
      more: (
        <div className="rev-more">
          {e.reason && e.revision > 1 ? <p className="rev-reason">Reason: {e.reason}</p> : null}
          <p className="rev-facts">
            Normalised marks <b className="num">{fmtMarks2(e.normalisedX100)}</b> · Rank <b className="num">{fmtCount(e.rank)}</b> · {e.selection ? <>Selected for {e.selection.postTitle}</> : 'Not selected'}
          </p>
          {v ? <p className="rev-ver muted">{v}</p> : null}
          {unchanged ? (
            <div className="chips">
              <Chip tone="info">No change for you</Chip>
            </div>
          ) : chips.length ? (
            <div className="chips">
              {chips.map((c) => (
                <Chip key={c.text} tone={c.tone}>
                  {c.text}
                </Chip>
              ))}
              {current && doc.explain ? (
                <a className="chip link" href="#sc-why-h">
                  Why your marks changed
                </a>
              ) : null}
            </div>
          ) : null}
        </div>
      ),
    };
  });
  return (
    <section className="sc-sec" aria-labelledby="sc-hist-h">
      <h3 className="sc-h" id="sc-hist-h">
        Revision history
      </h3>
      {doc.revisions.length < 2 ? <p className="muted small">This is the only published revision. A published result never changes silently: a correction is a new numbered revision with its reason.</p> : null}
      <Timeline items={items} />
    </section>
  );
}

/* ------------------------------------------------------------------ why my marks changed */
function Why({ doc }: { doc: ResultDoc }) {
  const ex = doc.explain;
  if (!ex) return null;
  const prevRev = doc.revisions.find((r) => r.revision === doc.revision - 1);
  const cur = doc.revisions.find((r) => r.revision === doc.revision);
  const sum = ex.reasons.reduce((s, r) => s + r.deltaX100, 0);
  const reconciles = sum === ex.rawDeltaX100;
  const nm = ex.normalisation;
  const rankBefore = cur?.change?.prevRank ?? prevRev?.rank ?? null;
  const selBefore = cur?.change ? cur.change.prevSelection : (prevRev?.selection ?? null);
  const rankMove = rankBefore === null ? null : rankBefore - doc.rank;
  const selText = (s: { postTitle: string } | null): string => (s ? s.postTitle : 'Not selected');
  return (
    <section className="sc-sec" aria-labelledby="sc-why-h" id="why">
      <h3 className="sc-h" id="sc-why-h">
        Why your marks changed
      </h3>
      <p>
        Between revision {doc.revision - 1} and revision {doc.revision} your raw marks moved by <b className="num">{fmtDelta(ex.rawDeltaX100)}</b> and your normalised marks by <b className="num">{fmtDelta(ex.normalisedDeltaX100)}</b>.
      </p>

      {ex.reasons.length ? (
        <div className="table-wrap">
          <table className="dt why-q">
            <caption className="sr-only">Questions that changed your raw marks</caption>
            <thead>
              <tr>
                <th scope="col" className="r">
                  Q
                </th>
                <th scope="col">What changed</th>
                <th scope="col">Your answer</th>
                <th scope="col" className="r">
                  Effect
                </th>
              </tr>
            </thead>
            <tbody>
              {ex.reasons.map((r) => (
                <tr key={`${r.q}-${r.kind}`}>
                  <th scope="row" className="r num">
                    {r.q}
                  </th>
                  <td>{reasonText(r)}</td>
                  <td>{yourAnswerText(r.yourAnswer)}</td>
                  <td className="num r">{fmtDelta(r.deltaX100)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>
                  Sum of the questions above {reconciles ? <span className="ok-text">equals the change in your raw marks</span> : <span className="warn-text">does not equal the change in your raw marks ({fmtDelta(ex.rawDeltaX100)}); quote your reference to the helpdesk</span>}
                </td>
                <td className="num r">{fmtDelta(sum)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : (
        <p className="muted">None of the answer-key changes touched your answers, so your raw marks did not move. Your normalised marks changed only because the normalisation parameters changed.</p>
      )}

      <div className="table-wrap">
        <table className="dt dense why-ba">
          <caption className="sr-only">Before and after</caption>
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Item</span>
              </th>
              <th scope="col" className="r">
                Revision {doc.revision - 1}
              </th>
              <th scope="col" className="r">
                Revision {doc.revision}
              </th>
              <th scope="col" className="r">
                Change
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Answer key version</th>
              <td className="num r">{ex.prev.keyVersion}</td>
              <td className="num r">{doc.keyVersion}</td>
              <td />
            </tr>
            <tr>
              <th scope="row">Normalisation version</th>
              <td className="num r">{ex.prev.specVersion}</td>
              <td className="num r">{doc.specVersion}</td>
              <td />
            </tr>
            <tr>
              <th scope="row">Raw marks</th>
              <td className="num r">{fmtMarks2(ex.prev.rawX100)}</td>
              <td className="num r">{fmtMarks2(doc.marks.rawX100)}</td>
              <td className="num r">{fmtDelta(ex.rawDeltaX100)}</td>
            </tr>
            <tr>
              <th scope="row">Normalised marks</th>
              <td className="num r">{fmtMarks2(ex.prev.normalisedX100)}</td>
              <td className="num r">{fmtMarks2(doc.marks.normalisedX100)}</td>
              <td className="num r">{fmtDelta(ex.normalisedDeltaX100)}</td>
            </tr>
            {rankBefore !== null ? (
              <tr>
                <th scope="row">Rank</th>
                <td className="num r">{fmtCount(rankBefore)}</td>
                <td className="num r">{fmtCount(doc.rank)}</td>
                <td className="num r">{rankMove === 0 ? 'none' : `${rankMove! > 0 ? 'up' : 'down'} ${fmtCount(Math.abs(rankMove!))}`}</td>
              </tr>
            ) : null}
            <tr>
              <th scope="row">Selection</th>
              <td className="r">{selText(selBefore)}</td>
              <td className="r">{selText(doc.selection)}</td>
              <td className="r">{selBefore?.postId === doc.selection?.postId ? 'none' : !selBefore ? 'gained' : !doc.selection ? 'lost' : 'changed'}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {nm ? (
        <>
          <h4 className="sc-h4">Normalisation parameters of shift {nm.shift}</h4>
          <div className="table-wrap">
            <table className="dt dense why-np">
              <thead>
                <tr>
                  <th scope="col">Parameter (raw marks)</th>
                  <th scope="col" className="r">
                    Before
                  </th>
                  <th scope="col" className="r">
                    Now
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Shift mean</th>
                  <td className="num r">{nm.prevShiftMean.toFixed(2)}</td>
                  <td className="num r">{nm.shiftMean.toFixed(2)}</td>
                </tr>
                <tr>
                  <th scope="row">Shift SD</th>
                  <td className="num r">{nm.prevShiftSd.toFixed(2)}</td>
                  <td className="num r">{nm.shiftSd.toFixed(2)}</td>
                </tr>
                <tr>
                  <th scope="row">Overall mean</th>
                  <td className="num r">{nm.prevOverallMean.toFixed(2)}</td>
                  <td className="num r">{nm.overallMean.toFixed(2)}</td>
                </tr>
                <tr>
                  <th scope="row">Overall SD</th>
                  <td className="num r">{nm.prevOverallSd.toFixed(2)}</td>
                  <td className="num r">{nm.overallSd.toFixed(2)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="muted small">The overall parameters are computed over every candidate, so a correction in one shift moves normalised marks in other shifts by small amounts too.</p>
        </>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ traceability (signed-in view) */
function TraceBlock({ doc, trace }: { doc: ResultDoc; trace?: Trace | null }) {
  const short = (h?: string | null) => (h ? `${h.slice(0, 16)}…${h.slice(-6)}` : null);
  return (
    <section className="sc-sec" aria-labelledby="sc-trace-h">
      <h3 className="sc-h" id="sc-trace-h">
        Traceability
      </h3>
      <p className="muted small">Every mark on this page is computed from one answer sheet, one answer key version and one normalisation version. These are the ones behind revision {doc.revision}.</p>
      <dl className="sc-kv sc-kv-wide">
        <div>
          <dt>Answer key version</dt>
          <dd className="num">{trace?.keyVersion ?? doc.keyVersion}</dd>
        </div>
        <div>
          <dt>Normalisation version</dt>
          <dd className="num">{trace?.specVersion ?? doc.specVersion}</dd>
        </div>
        {trace?.normRunId ? (
          <div>
            <dt>Normalisation run</dt>
            <dd className="mono">{trace.normRunId}</dd>
          </div>
        ) : null}
        {trace?.sheetId ? (
          <div>
            <dt>Answer sheet</dt>
            <dd className="mono">{trace.sheetId}</dd>
          </div>
        ) : null}
        {trace?.imageSha256 ? (
          <div>
            <dt>Sheet image SHA-256</dt>
            <dd className="mono hash" title={trace.imageSha256}>
              {short(trace.imageSha256)} <CopyButton text={trace.imageSha256} label="Copy" />
            </dd>
          </div>
        ) : null}
      </dl>
      {!trace ? <p className="muted small">The scoring service did not return the sheet details just now; the versions above come from your result.</p> : null}
    </section>
  );
}

/* ------------------------------------------------------------------ the document */
export function ResultScorecard({ doc, stats: statsIn = null, animate = false, authenticated = false, trace = null, prefs = [], extraActions, onReplay, objectionOpen = false, headingId }: ScorecardProps) {
  const { exam } = useExam();
  const autoId = useId();
  const hid = headingId ?? `sc-${autoId.replace(/:/g, '')}`;
  const stats = statsIn && statsIn.revision === doc.revision ? statsIn : null;
  const shortName = exam?.shortName ?? 'RESULT';
  const ref = docRef(shortName, doc.revision, doc.rollNo);
  const selected = !!doc.selection;
  const rev = doc.revisions.find((r) => r.revision === doc.revision);

  return (
    <article className="scorecard doc" data-animate={animate ? 'true' : 'false'} data-selected={selected ? 'true' : 'false'} aria-labelledby={hid}>
      <header className="sc-head">
        <Emblem size={58} />
        <div className="sc-issuer">
          <div className="org">{BOARD}</div>
          <h2 id={hid} tabIndex={-1}>
            Result scorecard
          </h2>
          <div className="exam">{exam?.name ?? 'Recruitment examination'}</div>
        </div>
        <div className="sc-ref">
          <span className="k">Document reference</span>
          <span className="v mono">{ref}</span>
        </div>
      </header>
      <div className="sc-guil">
        <Guilloche />
      </div>

      <section className="sc-id" aria-label="Candidate">
        <dl className="sc-kv">
          <div>
            <dt>Candidate</dt>
            <dd className="who">{doc.name}</dd>
          </div>
          <div>
            <dt>Roll number</dt>
            <dd className="mono">{doc.rollNo}</dd>
          </div>
          <div>
            <dt>Shift</dt>
            <dd>Shift {doc.marks.shift}</dd>
          </div>
          <div className="wide">
            <dt>Result</dt>
            <dd>
              <Badge tone="solid">Revision {doc.revision}</Badge> <span className="revname">{revisionTitle(doc.revision, doc.kind)}</span>
              <span className="muted small revwhen">Published {fmtWhen(doc.publishedAt)}</span>
            </dd>
          </div>
        </dl>
      </section>

      <Headline doc={doc} stats={stats} animate={animate} />
      <Verdict doc={doc} stats={stats} prefs={prefs} animate={animate} shortName={shortName} authenticated={authenticated} objectionOpen={objectionOpen} />
      <Ledger doc={doc} stats={stats} trace={trace} />
      {stats && stats.histogram.length > 1 ? <Distribution doc={doc} stats={stats} prefs={prefs} /> : null}
      <History doc={doc} />
      <Why doc={doc} />
      {authenticated ? <TraceBlock doc={doc} trace={trace} /> : null}

      <footer className="sc-foot">
        <p>
          <b>Revision {doc.revision} is the current result</b>{rev?.publishedAt ? `, published ${fmtWhen(rev.publishedAt)}` : ''}. No later revision has been announced. If the Board has to correct a result it is published here as revision {doc.revision + 1}, with its reason, and every candidate whose result changes is told by SMS or WhatsApp.
        </p>
        <p className="muted small">
          Percentile is the share of all candidates ranked below you, (N − rank) ÷ N; candidates with equal marks, equal wrong answers and equal dates of birth share a rank. Questions about this result: helpline {HELPLINE}, quoting <span className="mono">{ref}</span>.
        </p>
        <p className="print-only small">Printed from the result page. The Board's record is the page itself: check the reference above there. A printout is not proof of selection on its own.</p>
        <div className="sc-actions no-print">
          <Btn variant="outline" icon="print" onClick={() => window.print()}>
            Print or save as PDF
          </Btn>
          <CopyButton text={ref} label="Copy reference" />
          {onReplay ? (
            <Btn variant="ghost" icon="refresh" onClick={onReplay}>
              Replay the opening
            </Btn>
          ) : null}
          {extraActions}
          {objectionOpen ? (
            <Link className="btn ghost" to="/portal/answer-key">
              <Icon name="gavel" size={17} /> Answer key and objections
            </Link>
          ) : null}
          <Link className="btn ghost" to="/help">
            <Icon name="help" size={17} /> Help with this result
          </Link>
        </div>
      </footer>
    </article>
  );
}
