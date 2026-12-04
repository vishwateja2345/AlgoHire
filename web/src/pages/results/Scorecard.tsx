import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { serverNow } from '../../lib/api';
import { useExam } from '../../lib/exam';
import type { ShiftInfo } from '../../lib/exam';
import { fmtCount, fmtDelta, fmtMarks2 } from '../../lib/format';
import { Btn, CopyButton } from '../../ui/comp';
import { Emblem } from '../../ui/graphics';
import { BOARD, HELPLINE, useFeed } from '../../ui/shell';
import { Histogram, describeHistogram } from './Chart';
import { applyNorm, changeLine, cutoffView, deptNameOf, docRef, fmtPercentile, fmtWhen, ledgerOf, normInputs, percentileOf, reasonText, revisionTitle, yourAnswerText } from './model';
import type { Cutoff, ResultDoc, ResultStats, RevisionEntry } from './model';
import './scorecard.css';

/** What the scoring service can say about the sheet behind a result (signed-in view only): the exact count of dropped questions. */
export interface Trace {
  bonus?: number | null;
}

export interface ScorecardProps {
  doc: ResultDoc;
  /** public statistics; they are used only when they describe this very revision */
  stats?: ResultStats | null;
  /** deprecated, ignored: a document does not animate (kept so older callers still compile) */
  animate?: boolean;
  /** accepted for older callers and ignored: the report reads the same signed in or not */
  authenticated?: boolean;
  trace?: Trace | null;
  /** the posts the candidate applied for, in order (signed-in view), so cut-offs can be compared with their own choices */
  prefs?: string[];
  /** extra buttons in the action row (e.g. "View my answer sheet") */
  extraActions?: ReactNode;
  /** deprecated, ignored (kept so older callers still compile) */
  onReplay?: () => void;
  /** the objection window is open: link to it */
  objectionOpen?: boolean;
  headingId?: string;
}

function Section({ id, title, children, className = '' }: { id: string; title: string; children: ReactNode; className?: string }) {
  return (
    <section className={`sc-sec ${className}`} aria-labelledby={id}>
      <h3 className="sc-h" id={id}>
        {title}
      </h3>
      {children}
    </section>
  );
}

/** the time this copy was produced: refreshed when the browser starts printing, so a printout carries the time it was printed */
function GeneratedAt() {
  const [at, setAt] = useState(() => serverNow());
  useEffect(() => {
    const refresh = () => setAt(serverNow());
    window.addEventListener('beforeprint', refresh);
    return () => window.removeEventListener('beforeprint', refresh);
  }, []);
  return <>{fmtWhen(at)}</>;
}

/* ------------------------------------------------------------------ issuer, title, candidate */
function Masthead({ doc, examName, headingId, reference }: { doc: ResultDoc; examName: string; headingId: string; reference: string }) {
  return (
    <>
      <header className="sc-head">
        <div className="sc-issuer">
          <Emblem size={50} />
          <div>
            <p className="org">{BOARD}</p>
            <p className="exam">{examName}</p>
          </div>
        </div>
        <div className="sc-ref">
          <span className="k">Document reference</span>
          <span className="v">{reference}</span>
        </div>
      </header>
      <div className="sc-titlebar">
        <h2 id={headingId} tabIndex={-1}>
          Score report
        </h2>
        <p className="rev">
          <span>
            <b>Revision {doc.revision}</b>: {revisionTitle(doc.revision, doc.kind)}
          </span>
          <span>Published {fmtWhen(doc.publishedAt)}</span>
        </p>
      </div>
    </>
  );
}

function Candidate({ doc, shift }: { doc: ResultDoc; shift?: ShiftInfo }) {
  const when = shift ? Date.parse(`${shift.date}T${shift.startTime}:00+05:30`) : NaN;
  return (
    <section className="sc-cand" aria-label="Candidate">
      <dl className="sc-grid">
        <div className="who">
          <dt>Candidate name</dt>
          <dd>{doc.name}</dd>
        </div>
        <div>
          <dt>Roll number</dt>
          <dd className="roll">{doc.rollNo}</dd>
        </div>
        <div>
          <dt>Shift</dt>
          <dd>
            {shift?.label ?? `Shift ${doc.marks.shift}`}
            {Number.isFinite(when) ? <span className="sub">{fmtWhen(when)}</span> : null}
          </dd>
        </div>
      </dl>
    </section>
  );
}

/* ------------------------------------------------------------------ headline figures */
function Headline({ doc, stats, max }: { doc: ResultDoc; stats: ResultStats | null; max: number | null }) {
  const n = stats?.candidates ?? null;
  const p = percentileOf(doc.rank, n);
  const first = doc.rank === 1;
  const pct = first ? '100' : p !== null ? fmtPercentile(p).replace('%', '') : '';
  return (
    <section className="sc-headline" aria-label="Result at a glance">
      <dl className="sc-figs">
        <div className="fig">
          <dt>Normalised marks</dt>
          <dd className="big">
            <span className="num">{fmtMarks2(doc.marks.normalisedX100)}</span>
          </dd>
          <dd className="sub">
            Raw marks <b className="num">{fmtMarks2(doc.marks.rawX100)}</b>
            {max ? ` out of ${fmtCount(max)}` : ''}, before normalisation
          </dd>
        </div>
        <div className="fig">
          <dt>Rank</dt>
          <dd className="big">
            <span className="num">{fmtCount(doc.rank)}</span>
            {n ? <small>of {fmtCount(n)}</small> : null}
          </dd>
        </div>
        {p !== null ? (
          <div className="fig">
            <dt>Percentile</dt>
            <dd className="big">
              <span className="num">{pct}</span>
              <span className="unit">%</span>
            </dd>
            <dd className="sub">{first ? 'Ranked first' : `Ranked above ${fmtPercentile(p)} of candidates`}</dd>
          </div>
        ) : null}
      </dl>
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

function Verdict({ doc, stats, prefs, objectionOpen }: { doc: ResultDoc; stats: ResultStats | null; prefs: string[]; objectionOpen: boolean }) {
  const sel = doc.selection;
  const cur = doc.revisions.find((r) => r.revision === doc.revision);
  const ch = cur?.change ?? null;
  const prevSel = ch?.prevSelection ?? null;
  const unchanged = doc.revision >= 2 && !ch;

  if (sel) {
    const cv = cutoffView(sel.postId, stats, doc.rank, doc.marks.normalisedX100);
    const dept = deptNameOf(sel.deptId);
    return (
      <section className="sc-verdict" aria-label="Selection">
        <h3 className="vd-flag">Selected</h3>
        <div className="vd-main">
          <p className="vd-post">{sel.postTitle}</p>
          {dept && !sel.postTitle.toLowerCase().includes(dept.toLowerCase()) ? <p className="vd-dept">Recruiting department: {dept}</p> : null}
          {unchanged ? <p className="vd-note">Revision {doc.revision} did not change your result.</p> : null}
          {ch && !prevSel ? <p className="vd-note">New in revision {doc.revision}: you were not selected in revision {ch.prevRevision}.</p> : null}
          {ch && prevSel && prevSel.postId !== sel.postId ? (
            <p className="vd-note">
              Changed in revision {doc.revision}: in revision {ch.prevRevision} you were selected for {prevSel.postTitle}.
            </p>
          ) : null}
          {cv ? (
            <p>
              Cut-off for this post in revision {doc.revision}: last selected rank <b className="num">{fmtCount(cv.cutoff.lastSelectedRank)}</b>, marks <b className="num">{fmtMarks2(cv.cutoff.lastSelectedNormalisedX100)}</b>. You are {plainGap(cv.rankGap, cv.marksGapX100, cv.inside)}.
            </p>
          ) : null}
          <dl className="vd-next">
            <dt>What to do next</dt>
            <dd>
              Keep this report. The Board sends the selection list to the recruiting department directly. If a later revision changes your selection, you are told by SMS or WhatsApp and this page shows the new revision.
            </dd>
          </dl>
        </div>
      </section>
    );
  }

  const cuts = stats?.cutoffs ?? [];
  const far = cuts.length ? cuts.reduce((a, c) => (c.lastSelectedRank > a.lastSelectedRank ? c : a), cuts[0]!) : null;
  const prefViews = prefs.map((id, i) => ({ i, id, cv: cutoffView(id, stats, doc.rank, doc.marks.normalisedX100) })).filter((x): x is { i: number; id: string; cv: NonNullable<ReturnType<typeof cutoffView>> } => !!x.cv);
  const lostCut = prevSel ? cutoffView(prevSel.postId, stats, doc.rank, doc.marks.normalisedX100) : null;
  return (
    <section className="sc-verdict" aria-label="Selection">
      <h3 className="vd-flag">Not selected</h3>
      <div className="vd-main">
        <p className="vd-post">{prevSel ? `Revision ${doc.revision} does not select you.` : 'No post has come to you in this revision.'}</p>
        {prevSel ? (
          <p>
            In revision {ch!.prevRevision} you were selected for <b>{prevSel.postTitle}</b>. The correction changed the merit list: your rank moved from <span className="num">{fmtCount(ch!.prevRank ?? 0)}</span> to <b className="num">{fmtCount(doc.rank)}</b>, and no post on your list has a place for you now.
            {lostCut ? (
              <>
                {' '}
                The cut-off for {prevSel.postTitle} in revision {doc.revision} is rank <span className="num">{fmtCount(lostCut.cutoff.lastSelectedRank)}</span> (marks <span className="num">{fmtMarks2(lostCut.cutoff.lastSelectedNormalisedX100)}</span>); you are {plainGap(lostCut.rankGap, lostCut.marksGapX100, lostCut.inside)}.
              </>
            ) : null}
          </p>
        ) : (
          <p>
            Your rank is <b className="num">{fmtCount(doc.rank)}</b>
            {stats ? (
              <>
                {' '}
                among <span className="num">{fmtCount(stats.candidates)}</span> candidates
              </>
            ) : null}
            . Every post on your list had been filled by higher-ranked candidates when your turn came.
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
          <p>
            For reference, the lowest-ranked candidate selected for any post was ranked <b className="num">{fmtCount(far.lastSelectedRank)}</b> (marks <span className="num">{fmtMarks2(far.lastSelectedNormalisedX100)}</span>).
          </p>
        ) : null}
        <dl className="vd-next">
          <dt>What to do next</dt>
          <dd>
            <ul>
              {prevSel && doc.explain ? <li>“Why your marks changed” below lists every question and parameter that moved.</li> : null}
              {cuts.length ? <li>Compare your marks with the cut-off of each post under “Cut-offs by post”.</li> : null}
              <li>Check the marks ledger below line by line.</li>
              {objectionOpen ? <li>The objection window is still open: file it from the answer key page.</li> : null}
              <li>If you think something is wrong, write to the helpdesk quoting your document reference. A correction is published as a new numbered revision, and you are told if it changes your result.</li>
              {prevSel ? <li>The Board has told the department concerned about the change.</li> : null}
            </ul>
          </dd>
        </dl>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ marks ledger and normalisation */
function Ledger({ doc, trace }: { doc: ResultDoc; trace?: Trace | null }) {
  const lg = ledgerOf(doc.marks, trace?.bonus);
  return (
    <Section id="sc-ledger-h" title="Marks ledger">
      <div className="sc-tw">
        <table className="sc-table ledger">
          <caption className="sr-only">Marks ledger: how the raw marks were counted</caption>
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
              <th scope="row">Raw marks</th>
              <td className="num r">{fmtCount(lg.questions)}</td>
              <td />
              <td className="num r">{fmtMarks2(doc.marks.rawX100)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </Section>
  );
}

function Normalisation({ doc, stats }: { doc: ResultDoc; stats: ResultStats | null }) {
  const p = normInputs(doc, stats);
  const raw = doc.marks.rawX100 / 100;
  const calc = p ? applyNorm(raw, p) : null;
  const exact = p !== null && calc !== null && Math.abs(calc - doc.marks.normalisedX100 / 100) <= 0.011;
  return (
    <Section id="sc-norm-h" title="Normalisation">
      <p className="sc-p sc-aside">
        Each shift has its own question paper, so raw marks are put on one scale before candidates are ranked together. Marks are kept in hundredths and rounded half up to two decimals; nothing else is rounded.
      </p>
      <dl className="sc-eq">
        <div>
          <dt>Formula</dt>
          <dd>Normalised marks = (raw − shift mean) ÷ shift SD × overall SD + overall mean</dd>
        </div>
        {exact && p ? (
          <div>
            <dt>Your numbers</dt>
            <dd className="num">
              ({raw.toFixed(2)} − {p.shiftMean.toFixed(2)}) ÷ {p.shiftSd.toFixed(2)} × {p.overallSd.toFixed(2)} + {p.overallMean.toFixed(2)} = <b>{fmtMarks2(doc.marks.normalisedX100)}</b>
            </dd>
          </div>
        ) : (
          <div>
            <dt>Your result</dt>
            <dd className="num">
              <b>{fmtMarks2(doc.marks.normalisedX100)}</b>
            </dd>
          </div>
        )}
      </dl>
      {exact && p ? (
        <p className="sc-p small">
          {raw.toFixed(2)} is your raw marks; {p.shiftMean.toFixed(2)} and {p.shiftSd.toFixed(2)} are the mean and SD of raw marks in shift {p.shift}; {p.overallSd.toFixed(2)} and {p.overallMean.toFixed(2)} are the SD and mean of raw marks over all shifts.
        </p>
      ) : (
        <p className="sc-p small">The shift parameters of this revision are published with the result notification; they are not available to this page right now.</p>
      )}
    </Section>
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
    <details className="sc-more no-print">
      <summary>Cut-offs by post, revision {doc.revision}</summary>
      <div className="more-body">
        <p className="sc-p small">
          <b>Last selected rank</b> is the rank of the lowest-ranked candidate selected for the post; <b>last selected marks</b> are that candidate's normalised marks. They describe revision {doc.revision} only: a later revision can change them.
        </p>
        <div className="cut-filter">
          <label htmlFor={id} className="sr-only">
            Filter posts
          </label>
          <input id={id} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter posts, for example Revenue" autoComplete="off" />
          <span className="small muted" role="status">
            {shown.length} of {rows.length} posts
          </span>
        </div>
        <div className="sc-tw cut-scroll">
          <table className="sc-table">
            <thead>
              <tr>
                <th scope="col">Post</th>
                <th scope="col" className="r">
                  Last selected rank
                </th>
                <th scope="col" className="r">
                  Last selected marks
                </th>
                <th scope="col" className="r">
                  Your position
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => {
                const gap = c.lastSelectedRank - doc.rank;
                const own = c.postId === mine ? 'Your post' : prefs.includes(c.postId) ? `Your choice ${prefs.indexOf(c.postId) + 1}` : null;
                return (
                  <tr key={c.postId} className={c.postId === mine ? 'hl' : ''}>
                    <th scope="row">
                      {c.postTitle}
                      {own ? <span className="own">{own}</span> : null}
                    </th>
                    <td className="num r">{fmtCount(c.lastSelectedRank)}</td>
                    <td className="num r">{fmtMarks2(c.lastSelectedNormalisedX100)}</td>
                    <td className="num r">{gap === 0 ? 'At the cut-off' : `${fmtCount(Math.abs(gap))} place${Math.abs(gap) === 1 ? '' : 's'} ${gap > 0 ? 'inside' : 'beyond'}`}</td>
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

function Distribution({ doc, stats, prefs, cutoffX100, cutoffText }: { doc: ResultDoc; stats: ResultStats; prefs: string[]; cutoffX100: number | null; cutoffText: string }) {
  const hist = stats.histogram;
  const text = describeHistogram(hist, stats.candidates, doc.marks.normalisedX100, cutoffX100, cutoffText);
  return (
    <Section id="sc-dist-h" title="Where you stand">
      <figure className="dist">
        <div className="no-print">
          <Histogram hist={hist} markX100={doc.marks.normalisedX100} cutoffX100={cutoffX100} />
        </div>
        <div className="print-only">
          <Histogram hist={hist} markX100={doc.marks.normalisedX100} cutoffX100={cutoffX100} compact />
        </div>
        <figcaption>
          Normalised marks of all {fmtCount(stats.candidates)} candidates in revision {doc.revision}, in bands of {(hist[0]!.to - hist[0]!.from) / 100} marks. Your band is marked{cutoffX100 !== null ? '; bands at or above the cut-off are darker' : ''}.
        </figcaption>
        <p className="sr-only">{text}</p>
      </figure>
      {stats.cutoffs.length ? <CutoffTable stats={stats} doc={doc} prefs={prefs} /> : null}
    </Section>
  );
}

/* ------------------------------------------------------------------ revision ledger */
function Revisions({ doc }: { doc: ResultDoc }) {
  const { notes } = useFeed();
  const versionsOf = (e: RevisionEntry): string | null => {
    const n = notes.find((x) => x.revision === e.revision);
    if (n?.keyVersion && n.specVersion) return `Answer key version ${n.keyVersion}, normalisation version ${n.specVersion}`;
    if (e.revision === doc.revision) return `Answer key version ${doc.keyVersion}, normalisation version ${doc.specVersion}`;
    if (doc.explain && e.revision === doc.revision - 1) return `Answer key version ${doc.explain.prev.keyVersion}, normalisation version ${doc.explain.prev.specVersion}`;
    return null;
  };
  return (
    <Section id="sc-hist-h" title="Revision ledger">
      <p className="sc-p small sc-aside">
        {doc.revisions.length < 2
          ? 'This is the only published revision. A correction would be added here as a numbered revision, with its reason.'
          : 'Every revision published for this roll number, oldest first. A published result never changes silently: each correction is a numbered revision with its reason.'}
      </p>
      <div className="sc-tw">
        <table className="sc-table rev-table">
          <caption className="sr-only">Revisions of this result</caption>
          <thead>
            <tr>
              <th scope="col">Revision</th>
              <th scope="col">Published</th>
              <th scope="col" className="r">
                Marks
              </th>
              <th scope="col" className="r">
                Rank
              </th>
              <th scope="col">Selection</th>
              <th scope="col">Reason and change</th>
            </tr>
          </thead>
          <tbody>
            {doc.revisions.map((e) => {
              const current = e.revision === doc.revision;
              const line = changeLine(e);
              const unchanged = e.revision >= 2 && e.change === null;
              const v = versionsOf(e);
              return (
                <tr key={e.revision} className={current ? 'cur' : ''}>
                  <th scope="row" data-label="Revision">
                    <span className="rv-n">Revision {e.revision}</span>
                    <span className="rv-t">{revisionTitle(e.revision, e.kind)}</span>
                    {current ? <span className="rv-cur">Current</span> : null}
                  </th>
                  <td data-label="Published">{fmtWhen(e.publishedAt)}</td>
                  <td className="num r" data-label="Marks">
                    {fmtMarks2(e.normalisedX100)}
                  </td>
                  <td className="num r" data-label="Rank">
                    {fmtCount(e.rank)}
                  </td>
                  <td data-label="Selection">{e.selection ? e.selection.postTitle : 'Not selected'}</td>
                  <td data-label="Reason and change">
                    <p className="rv-reason">{e.reason && e.revision > 1 ? e.reason : e.revision > 1 ? 'No reason recorded.' : 'First publication of the result.'}</p>
                    {v ? <p className="rv-ver">{v}</p> : null}
                    {unchanged ? <p className="rv-chg">No change for you.</p> : line ? <p className="rv-chg">{line}</p> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------------ why my marks changed */
function Why({ doc }: { doc: ResultDoc }) {
  const ex = doc.explain;
  if (!ex) return null;
  const cur = doc.revisions.find((r) => r.revision === doc.revision);
  const sum = ex.reasons.reduce((s, r) => s + r.deltaX100, 0);
  const reconciles = sum === ex.rawDeltaX100;
  const nm = ex.normalisation;
  const keyMoved = doc.keyVersion !== ex.prev.keyVersion;
  const specMoved = doc.specVersion !== ex.prev.specVersion;
  return (
    <Section id="sc-why-h" title="Why your marks changed" className="sc-why">
      <p className="sc-p">
        Between revision {doc.revision - 1} and revision {doc.revision} your raw marks moved by <b className="num">{fmtDelta(ex.rawDeltaX100)}</b> and your normalised marks by <b className="num">{fmtDelta(ex.normalisedDeltaX100)}</b>.
        {keyMoved || specMoved ? (
          <>
            {' '}
            The Board {keyMoved ? `corrected the answer key (version ${ex.prev.keyVersion} to ${doc.keyVersion})` : ''}
            {keyMoved && specMoved ? ' and ' : ''}
            {specMoved ? `recomputed the normalisation (version ${ex.prev.specVersion} to ${doc.specVersion})` : ''}.
          </>
        ) : null}
        {cur?.reason ? <> Reason published with the revision: {cur.reason}</> : null}
      </p>

      {ex.reasons.length ? (
        <div className="sc-tw">
          <table className="sc-table why-q">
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
                  Sum of the questions above{' '}
                  {reconciles ? <span>equals the change in your raw marks</span> : <span className="warn-text">does not equal the change in your raw marks ({fmtDelta(ex.rawDeltaX100)}); quote your reference to the helpdesk</span>}
                </td>
                <td className="num r">{fmtDelta(sum)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : (
        <p className="sc-p">None of the answer-key changes touched your answers, so your raw marks did not move. Your normalised marks changed only because the normalisation parameters changed.</p>
      )}

      {nm ? (
        <>
          <h4 className="sc-h4">Normalisation parameters of shift {nm.shift}</h4>
          <div className="sc-tw">
            <table className="sc-table why-np">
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
          <p className="sc-p small sc-aside">The overall parameters are computed over every candidate, so a correction in one shift moves normalised marks in other shifts by small amounts too.</p>
        </>
      ) : null}
    </Section>
  );
}

/* ------------------------------------------------------------------ notes and footer */
function Notes() {
  return (
    <Section id="sc-notes-h" title="Notes" className="sc-notes">
      <ol>
        <li>Normalised marks are the marks the merit list is ranked by. Raw marks are shown so that every step can be checked.</li>
        <li>Candidates are ranked by normalised marks. Equal marks are separated by fewer wrong answers, then by the earlier date of birth; candidates still equal share a rank (1, 2, 2, 4).</li>
        <li>Percentile is the share of all candidates ranked below you, (N − rank) ÷ N. It is not the percentage of marks obtained.</li>
        <li>Selection: candidates are taken in rank order and each takes the first post on their preference list that still has a vacancy. The cut-off of a post is its last selected rank and marks. Reservation categories are not applied in this edition.</li>
      </ol>
    </Section>
  );
}

/* ------------------------------------------------------------------ the document */
export function ResultScorecard({ doc, stats: statsIn = null, trace = null, prefs = [], extraActions, objectionOpen = false, headingId }: ScorecardProps) {
  const { exam } = useExam();
  const autoId = useId();
  const hid = headingId ?? `sc-${autoId.replace(/:/g, '')}`;
  const stats = statsIn && statsIn.revision === doc.revision ? statsIn : null;
  const reference = docRef(exam?.shortName ?? 'RESULT', doc.revision, doc.rollNo);
  const max = exam?.questionsPerShift ?? null;
  const shift = exam?.shifts.find((s) => s.id === doc.marks.shift);
  const own = cutoffView(doc.selection?.postId ?? prefs[0], stats, doc.rank, doc.marks.normalisedX100);
  const cutoffText = doc.selection ? 'The last selected marks for your post are' : own ? `The last selected marks for ${own.cutoff.postTitle}, your first choice, are` : '';

  return (
    <div className="sc-wrap">
      <div className="sc-toolbar no-print" role="group" aria-label="Actions for this report">
        <Btn size="sm" variant="outline" onClick={() => window.print()}>
          Print or save as PDF
        </Btn>
        <CopyButton text={reference} label="Copy reference" />
        {extraActions}
        {objectionOpen ? (
          <Link className="btn ghost sm" to="/portal/answer-key">
            Answer key and objections
          </Link>
        ) : null}
      </div>

      <article className="scorecard" aria-labelledby={hid}>
        <Masthead doc={doc} examName={exam?.name ?? 'Recruitment examination'} headingId={hid} reference={reference} />
        <Candidate doc={doc} shift={shift} />
        <Headline doc={doc} stats={stats} max={max} />
        <Verdict doc={doc} stats={stats} prefs={prefs} objectionOpen={objectionOpen} />
        <Ledger doc={doc} trace={trace} />
        <Normalisation doc={doc} stats={stats} />
        {stats && stats.histogram.length > 1 ? <Distribution doc={doc} stats={stats} prefs={prefs} cutoffX100={own?.cutoff.lastSelectedNormalisedX100 ?? null} cutoffText={cutoffText} /> : null}
        <Revisions doc={doc} />
        <Why doc={doc} />
        <Notes />
        <footer className="sc-foot">
          <p>
            <b>Issued {fmtWhen(doc.publishedAt)}</b> as revision {doc.revision}. Later revisions will appear here, with their reasons, and you will be notified by SMS or WhatsApp if your own result changes.
          </p>
          <p className="small">
            Questions about this report: helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST, quoting <span className="mono">{reference}</span>.
          </p>
          <p className="small print-only">
            Printed <GeneratedAt />. A printed copy is not proof on its own: look this result up on the Board&apos;s result page and compare the document reference.
          </p>
        </footer>
      </article>
    </div>
  );
}
