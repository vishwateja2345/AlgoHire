import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { fmtInr } from '../../lib/api';
import { useExam } from '../../lib/exam';
import { useDocTitle } from '../../lib/hooks';
import { useJourney } from '../../lib/journey';
import type { PhaseId } from '../../lib/journey';
import { DISTRICTS } from '../../lib/reference';
import { Btn } from '../../ui/comp';
import { BOARD, PageHead } from '../../ui/shell';
import { ContactLines, useHashScroll, useMediaQuery } from './infokit';
import './info.css';

/* ------------------------------------------------------------------ the ten stages */
interface Stage {
  n: number;
  name: string;
  who: string;
  lines: [string, string];
}
const stages = (fee: string): Stage[] => [
  { n: 1, name: 'Apply', who: 'Candidate', lines: ['Profile, preferences,', 'photograph'] },
  { n: 2, name: 'Pay', who: 'Candidate · Finance', lines: [`${fee} or a waiver;`, 'charged once'] },
  { n: 3, name: 'Allocate', who: 'Controller', lines: ['By district preference,', 'access needs first'] },
  { n: 4, name: 'Admit card', who: 'Controller', lines: ['Seat, shift and a QR', 'anyone can check'] },
  { n: 5, name: 'Examination', who: 'Exam centres', lines: ['3 shifts, 2 days,', 'paper OMR sheets'] },
  { n: 6, name: 'Scan', who: 'Scanning agency', lines: ['30 hubs upload; people', 'read unreadable sheets'] },
  { n: 7, name: 'Score', who: 'Platform', lines: ['+1, −0.25, 0 against', 'the key version'] },
  { n: 8, name: 'Key & objections', who: 'Subject experts', lines: ['Provisional key, paid', 'objections, revised key'] },
  { n: 9, name: 'Publish', who: 'Results officer', lines: ['Published at the', 'announced time'] },
  { n: 10, name: 'Departments', who: 'Recruiting departments', lines: ['Signed lists and', 'a feed to pull'] },
];
/** which stages the examination is in, from the same clock-and-configuration the home page uses */
const NOW_STAGES: Partial<Record<PhaseId, number[]>> = { apply: [1, 2], cards: [3, 4], exam: [5], keys: [6, 7, 8], results: [9, 10] };

const NW = 204;
const NH = 116;
const TW = 340;
const TH = 98;
const TGAP = 24;

function StageNode({ s, x, y, w, tall, here, first }: { s: Stage; x: number; y: number; w: number; tall: boolean; here: boolean; first: boolean }) {
  const h = tall ? TH : NH;
  const tx = x + 16;
  return (
    <g className={here ? 'now' : ''}>
      <rect className="node" x={x} y={y} width={w} height={h} rx="3" />
      {here ? <rect className="nowrule" x={x} y={y} width={w} height="5" rx="2" /> : null}
      <text className="num" x={tx} y={y + 36}>
        {s.n}
      </text>
      <text className="name" x={tx + 30} y={y + 36}>
        {s.name}
      </text>
      <text className="who" x={tx} y={y + (tall ? 56 : 60)}>
        {s.who.toUpperCase()}
      </text>
      <text className="note" x={tx} y={y + (tall ? 75 : 82)}>
        {s.lines[0]}
      </text>
      <text className="note" x={tx} y={y + (tall ? 92 : 100)}>
        {s.lines[1]}
      </text>
      {here && first ? (
        <g>
          <rect className="nowtag" x={x + w - 54} y={y - 12} width="48" height="19" rx="2" />
          <text className="nowtxt" x={x + w - 30} y={y + 2} textAnchor="middle">
            NOW
          </text>
        </g>
      ) : null}
    </g>
  );
}

const Arrow = () => (
  <defs>
    <marker id="flow-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0L10 5L0 10z" className="arrowhead" />
    </marker>
    <marker id="flow-arrow-loop" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0L10 5L0 10z" className="arrowhead loopHead" />
    </marker>
  </defs>
);

function ProcessDiagram({ list, now }: { list: Stage[]; now: number[] }) {
  const tall = useMediaQuery('(max-width: 980px)');
  const desc = `Ten stages in order: ${list.map((s) => `${s.n}, ${s.name}`).join('; ')}. If the answer key or the normalisation is corrected after publication, the platform goes back to scoring and publishes a numbered correction.`;
  const node = (s: Stage, x: number, y: number, w: number) => <StageNode key={s.n} s={s} x={x} y={y} w={w} tall={tall} here={now.includes(s.n)} first={s.n === now[0]} />;

  if (tall) {
    const H = list.length * TH + (list.length - 1) * TGAP;
    const top = (i: number) => 16 + i * (TH + TGAP);
    return (
      <>
        <svg className="flow tall" viewBox={`0 0 ${TW} ${H + 24}`} role="img" aria-labelledby="flow-t flow-d">
          <title id="flow-t">How an examination runs, stage by stage</title>
          <desc id="flow-d">{desc}</desc>
          <Arrow />
          {list.map((s, i) => (
            <g key={s.n}>
              {node(s, 0, top(i), TW)}
              {i < list.length - 1 ? <path className="link" d={`M25 ${top(i) + TH} V${top(i + 1) - 2}`} markerEnd="url(#flow-arrow)" /> : null}
            </g>
          ))}
        </svg>
        <p className="muted small flow-note">If the key or the normalisation is corrected after publication, the platform goes back to scoring (stage 7), re-normalises and publishes a numbered revision with its reason.</p>
      </>
    );
  }

  const GX = (1200 - 5 * NW) / 4;
  const X = (i: number) => (i % 5) * (NW + GX);
  const Y = (i: number) => 26 + (i < 5 ? 0 : 1) * (NH + 64);
  const wrapY = Y(4) + NH;
  return (
    <svg className="flow wide" viewBox="0 0 1200 440" role="img" aria-labelledby="flow-t flow-d">
      <title id="flow-t">How an examination runs, stage by stage</title>
      <desc id="flow-d">{desc}</desc>
      <Arrow />
      {list.map((s, i) => node(s, X(i), Y(i), NW))}
      {list.slice(0, -1).map((s, i) =>
        i === 4 ? (
          <path key={`l${s.n}`} className="link" d={`M${X(4) + NW / 2} ${wrapY} V${wrapY + 32} H${X(5) + NW / 2} V${Y(5) - 2}`} markerEnd="url(#flow-arrow)" />
        ) : (
          <path key={`l${s.n}`} className="link" d={`M${X(i) + NW + 2} ${Y(i) + NH / 2} H${X(i + 1) - 3}`} markerEnd="url(#flow-arrow)" />
        ),
      )}
      <path className="loop" d={`M${X(8) + NW / 2} ${Y(8) + NH + 2} V${Y(8) + NH + 30} H${X(6) + NW / 2} V${Y(6) + NH + 3}`} markerEnd="url(#flow-arrow-loop)" />
      <text className="looptxt" x={(X(6) + X(8) + NW) / 2} y={Y(8) + NH + 54} textAnchor="middle">
        If the key or the normalisation is corrected after publication: re-score, re-normalise,
      </text>
      <text className="looptxt" x={(X(6) + X(8) + NW) / 2} y={Y(8) + NH + 73} textAnchor="middle">
        then publish a numbered revision with its reason.
      </text>
    </svg>
  );
}

/* ------------------------------------------------------------------ roles */
const ROLES: Array<{ who: string; does: string; sees: string }> = [
  { who: 'Candidate', does: 'Applies, pays, downloads the admit card, objects to the answer key, looks up the result.', sees: 'Only their own application, payments, admit card, answer sheet and result.' },
  { who: 'The Board', does: 'Decides the schedule, the fee and the minute results go live, and acts through the officers below.', sees: 'No earlier access to results than anyone else.' },
  { who: 'Controller of Examinations', does: 'Centres and seats, the allocation, admit cards, and moving candidates if a centre cancels.', sees: 'Allocation and card progress; not marks.' },
  { who: 'Finance', does: 'The fee ledger, refunds, and any payment the bank and the portal disagree about.', sees: 'Payments and refunds.' },
  { who: 'Scanning agency', does: 'Thirty district hubs upload the scanned sheets; reviewers read the sheets a machine could not.', sees: 'Sheets and the review queue.' },
  { who: 'Subject experts', does: 'Publish the provisional and the revised answer key and decide objections: an objection is upheld when the key changes for that question.', sees: 'Key versions and objections.' },
  { who: 'Results officer', does: 'Normalises the marks, stages a result revision and chooses the minute it goes live.', sees: 'Counts, digest and status of a revision; never a candidate’s result before its minute.' },
  { who: 'Helpdesk', does: 'Answers candidates: where is my admit card, why did my marks change.', sees: 'A candidate’s timeline with the name masked (V*** T***) and no date of birth, phone or email.' },
  { who: 'Recruiting departments', does: 'Receive the selection list for their own posts, and a signed notification for every revision.', sees: 'Only their own posts; another department’s page answers “not found”.' },
  { who: 'Platform operator', does: 'Creates exams and accounts and runs the platform.', sees: 'Holds an administrator login that every desk accepts.' },
];

/* ------------------------------------------------------------------ the ten promises */
interface Promise10 {
  n: number;
  promise: string;
  /** one sentence: the mechanism that keeps the promise */
  how: string;
}
const PROTECT: Array<{ group: string; lead: string; items: Promise10[] }> = [
  {
    group: 'Money',
    lead: 'Last year some applicants were charged twice.',
    items: [
      {
        n: 1,
        promise: 'An applicant pays the examination fee once, and an upheld objection is refunded once.',
        how: 'The database allows only one live payment per applicant and gives every ledger entry a unique reference, so a repeated message from the bank or a retried request lands on the entry that already exists instead of making a second one.',
      },
    ],
  },
  {
    group: 'Seats',
    lead: 'Two centres were sent more candidates than they had seats.',
    items: [
      {
        n: 2,
        promise: 'No centre and shift is ever given more candidates than it has seats.',
        how: 'Every centre and shift has a seat counter that the database itself refuses to raise above its capacity, in the same step that gives out the seat.',
      },
      {
        n: 3,
        promise: 'Each candidate holds exactly one seat, and running the allocation again on the same data gives the same result.',
        how: 'The seat table has one row per candidate, so a second seat cannot be recorded, and the allocation depends only on the applicants, the seats and a fixed seed, so a repeat run produces an identical result.',
      },
    ],
  },
  {
    group: 'Sheets and marks',
    lead: 'A revised key reached two shifts but not the third.',
    items: [
      {
        n: 4,
        promise: 'No answer sheet is lost, or scored twice, however many times it is uploaded.',
        how: 'Each upload is checked against a fingerprint of its content, a roll number can have only one sheet, and a score is recorded once per sheet and key version, so a second upload or a retry finds the first.',
      },
      {
        n: 5,
        promise: 'Every mark can be traced to the sheet image, the answer key version and the normalisation version that produced it.',
        how: 'Each normalised mark stores a reference to the sheet image and its fingerprint, the key version and the normalisation version, and key versions and settings are only ever added, never overwritten.',
      },
    ],
  },
  {
    group: 'Publication',
    lead: 'The results had to be withdrawn, and the site went down on the day.',
    items: [
      {
        n: 6,
        promise: 'A result is published only when every sheet has been scored against the final key, and nobody sees any result before the announced minute.',
        how: 'Preparing a result list is refused, with a list of what is missing, until every sheet is scored against the final key, and each public request decides visibility from the revision’s state and the exam clock, so before the minute the answer is “not yet” and no result data is sent.',
      },
      {
        n: 7,
        promise: 'A published result never changes silently: every correction is a numbered revision with a reason, visible to the candidate and to the departments affected.',
        how: 'Once published, a revision’s rows are locked against any edit or deletion by the database, so a correction can only be a new revision with a mandatory reason, which each affected department also receives as a signed notification.',
      },
      {
        n: 8,
        promise: 'An admit card or selection that has been replaced or withdrawn shows as invalid everywhere, including in its QR code.',
        how: 'A replaced or withdrawn card is recorded as invalid even if its “issued” message arrives late, the QR check reads that same record, and an older selection list answers as replaced by the revision that superseded it.',
      },
    ],
  },
  {
    group: 'Notifications',
    lead: 'Some candidates got the same SMS three times, and others never got one.',
    items: [
      {
        n: 9,
        promise: 'Every candidate is told their result through at least one channel, and never twice on the same channel.',
        how: 'A message is recorded once per candidate and channel before the vendor is called, an unclear outcome is never resent on the same channel, and anyone not reached by SMS is tried on WhatsApp and finally in the portal inbox.',
      },
    ],
  },
  {
    group: 'Privacy',
    lead: 'Public lookups must not become a way to read other people’s records.',
    items: [
      {
        n: 10,
        promise: 'No one sees another candidate’s personal details, photo or answer sheet.',
        how: 'Candidate pages answer “not found” for anyone else’s record, public lookups need the roll number and the date of birth and answer a wrong roll number exactly as a wrong date, the helpdesk sees masked names, and the QR check shows no personal data.',
      },
    ],
  },
];

const round2 = (x: number): number => Math.round(x * 100) / 100;
const f2 = (x: number): string => x.toFixed(2);

/** A plain two-column summary list: what a form-based portal calls a "summary list". */
function Figures({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="figures">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function About() {
  useDocTitle('About');
  useHashScroll();
  const { exam } = useExam();
  const j = useJourney();

  const fee = fmtInr(exam?.feePaise ?? 50_000);
  const objection = fmtInr(exam?.objectionFeePaise ?? 10_000);
  const days = new Set((exam?.shifts ?? []).map((s) => s.date).filter(Boolean)).size || 2;
  const nShifts = exam?.shifts.length || 3;
  const questions = exam?.questionsPerShift ?? 150;
  const list = useMemo(() => stages(fee), [fee]);

  // the worked example is computed, not typed: raw 90.00 in a shift (mean 70.00, SD 25.00) when the whole population has mean 75.00 and SD 20.00
  const ex = { raw: 90, sm: 70, ssd: 25, om: 75, osd: 20 };
  const z = (ex.raw - ex.sm) / ex.ssd;
  const scaled = z * ex.osd;
  const norm = round2(scaled + ex.om);

  return (
    <>
      <PageHead
        title="About ParikshaHub"
        crumbs={[{ label: 'About' }]}
        lede={`The examination portal of the ${BOARD}: what it does from application to selection, who is responsible for each part, the exact marking and merit rules, and how results are protected.`}
        actions={
          <Btn variant="outline" onClick={() => window.print()} className="no-print">
            Print this page
          </Btn>
        }
      />
      <div className="wrap info-page about">
        <div className="main-sidebar">
          <div className="about-main">
            <section id="process" className="sec" aria-labelledby="process-h">
              <h2 id="process-h" className="sec-h">
                How an examination runs
              </h2>
              <Figures
                rows={[
                  ['Applicants', 'Large recruitment examinations, from the first application to the published result'],
                  ['Centres', `450, with 200 to 1,200 seats each, in ${DISTRICTS.length} districts`],
                  ['Examination', `${nShifts} shifts over ${days} days, with a different paper in each`],
                  ['Paper', `${questions} questions in each shift`],
                  ['Marking', '+1 for a correct answer, −0.25 for a wrong answer, 0 for a blank'],
                  ['Examination fee', `${fee}, with a full waiver for eligible applicants`],
                  ['Objection fee', `${objection} for each question, refunded if the objection is upheld`],
                ]}
              />
              <p className="muted small">Fee, shifts and paper size are read from the examination’s configuration; the centre figures are the Board’s planning numbers.</p>
              <p className="lede-p">
                The examination moves through ten stages, in order. {NOW_STAGES[j.phase] ? 'The saffron outline marks where this examination stands today.' : 'The saffron outline will mark where the examination stands once applications open.'}
              </p>
              <ProcessDiagram list={list} now={NOW_STAGES[j.phase] ?? []} />
              <p className="muted small flow-note">
                Stages 6 to 8 overlap: scoring of readable sheets does not wait for the unreadable ones; only the final normalisation and publication do.
              </p>
            </section>

            <section id="roles" className="sec" aria-labelledby="roles-h">
              <h2 id="roles-h" className="sec-h">
                Who runs what
              </h2>
              <div className="table-wrap">
                <table className="dt roles stackable">
                  <caption className="sr-only">Roles on the portal, what each does and what each can see</caption>
                  <thead>
                    <tr>
                      <th scope="col">Role</th>
                      <th scope="col">Responsible for</th>
                      <th scope="col">Can see</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ROLES.map((r) => (
                      <tr key={r.who}>
                        <th scope="row">{r.who}</th>
                        <td data-label="Responsible for">{r.does}</td>
                        <td data-label="Can see">{r.sees}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section id="marking" className="sec" aria-labelledby="marking-h">
              <h2 id="marking-h" className="sec-h">
                Marking and merit
              </h2>
              <h3>Marks for each question</h3>
              <div className="table-wrap">
                <table className="dt">
                  <thead>
                    <tr>
                      <th scope="col">What the sheet shows</th>
                      <th scope="col" className="r">
                        Marks
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>A correct answer</td>
                      <td className="num">+1.00</td>
                    </tr>
                    <tr>
                      <td>A wrong answer</td>
                      <td className="num">−0.25</td>
                    </tr>
                    <tr>
                      <td>No answer (blank)</td>
                      <td className="num">0.00</td>
                    </tr>
                    <tr>
                      <td>Two or more bubbles marked for one question (read as blank: the machine cannot tell which was meant; a decision of this platform)</td>
                      <td className="num">0.00</td>
                    </tr>
                    <tr>
                      <td>A question dropped from the key: everyone gets the mark, whatever they marked, blank included</td>
                      <td className="num">+1.00</td>
                    </tr>
                    <tr>
                      <td>A question with more than one correct answer: any of them is correct</td>
                      <td className="num">+1.00</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="small muted">A dropped question is counted separately, never as correct or wrong, so it does not affect the “fewer wrong answers” tie-break. Marks are kept in hundredths and shown to two decimal places; nothing is shown with more precision than it has.</p>

              <h3 id="normalisation">Normalisation across shifts</h3>
              <p>Each shift has a different paper, and one may be harder. So that no candidate gains or loses because of the shift they were given, every raw mark is put on the overall scale:</p>
              <figure className="formula">
                <p>
                  <var>normalised</var> = ( <var>raw</var> − <var>shift mean</var> ) ÷ <var>shift standard deviation</var> × <var>overall standard deviation</var> + <var>overall mean</var>
                </p>
                <figcaption>rounded to 2 decimal places, half up</figcaption>
              </figure>
              <div className="worked">
                <b>Worked example, with round numbers (not from any real shift).</b> A candidate scored {f2(ex.raw)} in a shift whose mean was {f2(ex.sm)} and standard deviation {f2(ex.ssd)}; all candidates together have mean {f2(ex.om)} and standard deviation {f2(ex.osd)}.
                <div className="mono steps">
                  ({f2(ex.raw)} − {f2(ex.sm)}) ÷ {f2(ex.ssd)} = {f2(z)}
                  <br />
                  {f2(z)} × {f2(ex.osd)} = {f2(scaled)}
                  <br />
                  {f2(scaled)} + {f2(ex.om)} = <b>{f2(norm)}</b>
                </div>
              </div>
              <ul className="plain-list">
                <li>The shift mean and standard deviation (population, dividing by the number of candidates) use every candidate of the shift whose sheet is readable and not flagged. If everyone in a shift has the same mark, its candidates receive the overall mean.</li>
                <li>The arithmetic is exact (integers and fractions, not floating point), and halves round up.</li>
                <li>The settings are versioned data. If a setting turns out to be wrong, the fix is a new version and a new numbered result revision, with its reason, in the same way as any other correction.</li>
              </ul>

              <h3>Merit and selection</h3>
              <ol className="steps-list">
                <li>Candidates are ranked by normalised marks, highest first.</li>
                <li>A tie is broken by <b>fewer wrong answers</b>, then by <b>earlier date of birth</b>.</li>
                <li>Candidates still tied share a rank number (1, 2, 2, 4). A selection cut-off needs a strict order, so for position, not rank, a last tie-break applies: earlier application time, then roll number. Each result notification says how many candidates this affects.</li>
                <li>In merit order, each candidate takes the first post in their own preference list that still has a vacancy. A post is never over-filled, and a candidate holds at most one post.</li>
              </ol>
              <p className="small muted">Reservation categories are not applied yet: each post is one open pool.</p>
            </section>

            <section id="safeguards" className="sec" aria-labelledby="safeguards-h">
              <h2 id="safeguards-h" className="sec-h">
                How results are protected
              </h2>
              <p className="lede-p">
                Ten promises, each an answer to something that went wrong last year, with the way it is kept in one sentence. Where a promise is enforced by the database itself, it holds even if a program has a bug.
              </p>
              {PROTECT.map((g) => (
                <div className="prot" key={g.group}>
                  <div className="prot-head">
                    <h3>{g.group}</h3>
                    <p>{g.lead}</p>
                  </div>
                  <ol className="prot-items">
                    {g.items.map((it) => (
                      <li key={it.n} value={it.n}>
                        <span className="pn">{it.n}.</span>
                        <div>
                          <b>{it.promise}</b>
                          <p>{it.how}</p>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
              <p className="small muted limit">
                What this does not promise: these properties hold while the platform runs as designed, and automated checks try to break them with duplicates, crashes, and late or reordered messages. They do not make a bank, an SMS vendor or a department’s own server reliable; the platform retries, reconciles and escalates around them, and tells you when it cannot.
              </p>
            </section>

            <section id="accessibility" className="sec" aria-labelledby="access-h">
              <h2 id="access-h" className="sec-h">
                Accessibility
              </h2>
              <div className="access-grid">
                <div>
                  <h3>Ground-floor seats and a scribe</h3>
                  <p>Candidates who need a ground-floor seat, a scribe, or both are seated first. They are placed only in a centre and shift that have the seats or scribes, and those seats are held back from everyone else until all such needs are met.</p>
                  <h4>How to ask</h4>
                  <ol className="steps-list">
                    <li>In your application, under access arrangements, tick ground-floor seat and/or scribe.</li>
                    <li>Submit the application. It cannot be edited afterwards, so decide before you submit.</li>
                    <li>Your admit card and its status page show the arrangement made for you.</li>
                  </ol>
                  <p className="small">If you did not declare a need, or it has changed, call the helpline as early as you can.</p>
                </div>
                <div>
                  <h3>Text size and contrast</h3>
                  <p>Use the A−, A and A+ buttons and the High contrast button at the top of every page. Your choice is remembered on this device.</p>
                  <h3>Keyboard and screen readers</h3>
                  <ul className="plain-list">
                    <li>The first control on every page is “Skip to main content”. Every control can be reached with the keyboard and shows where the focus is.</li>
                    <li>Tables have header cells; forms have labels, and an error is named next to its field.</li>
                    <li>Progress and status messages that update by themselves, such as an admit card’s place in the queue, are marked as live regions so that screen readers announce the change.</li>
                    <li>The admit card, fee receipt and scorecard print as clean one-page documents.</li>
                  </ul>
                  <p className="small muted">This portal has not had a formal external accessibility audit. If something does not work for you, tell us and we will fix it or give you another way.</p>
                </div>
              </div>
              <div className="contact-block">
                <h3>Contact</h3>
                <ContactLines />
              </div>
            </section>
          </div>

          <aside className="about-side no-print" aria-label="On this page">
            <nav className="toc" aria-label="On this page">
              <h2>On this page</h2>
              <ol>
                <li>
                  <a href="#process">How an examination runs</a>
                </li>
                <li>
                  <a href="#roles">Who runs what</a>
                </li>
                <li>
                  <a href="#marking">Marking and merit</a>
                </li>
                <li>
                  <a href="#safeguards">How results are protected</a>
                </li>
                <li>
                  <a href="#accessibility">Accessibility</a>
                </li>
              </ol>
            </nav>
          </aside>
        </div>
      </div>
    </>
  );
}
