import { useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, api, fmtInr, serverNow } from '../../lib/api';
import type { Exam } from '../../lib/exam';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtDay, fmtEta, fmtHms, ordinal } from '../../lib/format';
import { useResultsGate } from '../../lib/gate';
import type { Gate } from '../../lib/gate';
import { useDocTitle, usePoll } from '../../lib/hooks';
import { districtName } from '../../lib/reference';
import { Accordion, Alert, Badge, Btn, ErrorNote, Field, KV, LinkBtn, Meter, Panel } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { PageHead } from '../../ui/shell';
import { ContactLines, Rich, fmtWhen, plain } from './infokit';
import './info.css';

/* ------------------------------------------------------------------ the public admit card status tool */
type CardState = 'NOT_RELEASED' | 'QUEUED' | 'GENERATING' | 'READY' | 'REPLACED';
interface CardStatus {
  state: CardState;
  version?: number;
  position?: { ordinal: number; aheadOfYou: number; runDone: number; runTotal: number; etaSeconds: number };
  centre?: { id?: string; name: string; district: string; address?: string } | null;
  shift?: { id?: number; label: string; date: string; startTime: string; endTime?: string } | null;
  seatNo?: number;
  accommodations?: { groundFloor: boolean; scribe: boolean } | null;
  issuedAt?: string;
  reason?: string;
  message?: string;
}

const ROLL_RE = /^[A-Z0-9-]{3,24}$/;
const DOB_RE = /^\d{4}-\d{2}-\d{2}$/;
const todayIso = (): string => new Date(serverNow() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** What each status means and what to do next, in the three-column form of a status table. */
const STATUS: Record<CardState, { tag: string; tone: 'ok' | 'warn' | 'info' | undefined; means: string; next: string }> = {
  NOT_RELEASED: { tag: 'Not released', tone: undefined, means: 'Admit cards have not been released for this roll number yet, or the application was withdrawn.', next: 'Nothing to do yet. Cards are made after centres are allotted. Check again later.' },
  QUEUED: { tag: 'Waiting to be generated', tone: 'info', means: 'Your card is in the queue of the background run, in a fixed order.', next: 'Nothing to do. The place in the queue and the time left are shown here and update by themselves.' },
  GENERATING: { tag: 'Being generated', tone: 'info', means: 'The run has reached your card and it is being made now.', next: 'Wait a moment. This page checks again by itself.' },
  READY: { tag: 'Ready', tone: 'ok', means: 'Your admit card is issued. It names your centre, shift and seat, and carries a QR code anyone can check.', next: 'Sign in to download it, and carry it to the centre.' },
  REPLACED: { tag: 'Replaced', tone: 'warn', means: 'The card you had is no longer valid: your seat or centre changed, or you updated your photograph. A new card is being made.', next: 'Do not use the old card, printed or not. Check again for the new one.' },
};

const fmtShift = (s: NonNullable<CardStatus['shift']>): string => `${s.label}, ${s.date ? fmtDay(`${s.date}T00:00:00+05:30`) : ''}${s.startTime ? `, ${s.startTime}${s.endTime ? ` to ${s.endTime}` : ''} IST` : ''}`;

function CardLookup() {
  const ex = useExamPath();
  const [roll, setRoll] = useState('');
  const [dob, setDob] = useState('');
  const [errs, setErrs] = useState<{ roll?: string; dob?: string }>({});
  const [data, setData] = useState<CardStatus | null>(null);
  const [asked, setAsked] = useState<{ roll: string; dob: string } | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const [at, setAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const fetchStatus = async (p: { roll: string; dob: string }): Promise<CardStatus> => {
    const path = ex('/cards/lookup');
    if (!path) throw new ApiError(0, 'NO_EXAM', 'The examination is not known yet. Try again in a moment.');
    // the date of birth travels in the body, not in the address, so it never lands in browser history or a server log
    return api<CardStatus>(path, { method: 'POST', body: { rollNo: p.roll, dob: p.dob }, anonymous: true });
  };

  const check = async (p: { roll: string; dob: string }) => {
    setBusy(true);
    setProblem(null);
    try {
      const body = await fetchStatus(p);
      setData(body);
      setAsked(p);
      setAt(serverNow());
    } catch (err) {
      setData(null);
      setAsked(null);
      setProblem(err);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const r = roll.trim().toUpperCase();
    const next: { roll?: string; dob?: string } = {};
    if (!ROLL_RE.test(r)) next.roll = 'Enter your roll number, for example SG26000123.';
    if (!DOB_RE.test(dob) || dob > todayIso()) next.dob = 'Enter your date of birth as in your application.';
    setErrs(next);
    if (!next.roll && !next.dob) void check({ roll: r, dob });
  };

  const waiting = !!data && (data.state === 'QUEUED' || data.state === 'GENERATING' || (data.state === 'REPLACED' && !!data.position));
  // a correct roll number and date of birth is never throttled, so looking again by itself is safe
  usePoll(async () => {
    if (!asked) return;
    try {
      setData(await fetchStatus(asked));
      setAt(serverNow());
      setProblem(null);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 429)) setProblem(err);
    }
  }, waiting ? 20_000 : null);

  const miss = problem instanceof ApiError && problem.status === 404;
  const limited = problem instanceof ApiError && problem.status === 429;
  const invalid = problem instanceof ApiError && problem.status === 400;
  const down = !!problem && !miss && !limited && !invalid;
  const st = data ? STATUS[data.state] : null;

  return (
    <Panel title="Where is my admit card?" icon="ticket">
      <p className="tool-lede">Enter your roll number and date of birth to see where your admit card is. No login is needed.</p>
      <form className="form" onSubmit={submit} noValidate>
        <div className="fgrid">
          <Field label="Roll number" hint="As on your application receipt" error={errs.roll} required>
            <input value={roll} onChange={(e) => setRoll(e.target.value.toUpperCase())} className="mono" autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="SG26000123" maxLength={24} />
          </Field>
          <Field label="Date of birth" hint="The date you gave in your application" error={errs.dob} required>
            <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} min="1940-01-01" max={todayIso()} autoComplete="off" />
          </Field>
        </div>
        <div className="row">
          <Btn type="submit" busy={busy} icon="search">
            Check status
          </Btn>
          <span className="muted small">The date of birth is sent in the body of the request, never in the page address.</span>
        </div>
      </form>

      <div className="tool-out" aria-live="polite">
        {miss ? (
          <Alert tone="warn" title="No match" className="tool-alert">
            We could not match that roll number and date of birth. Check both and try again. The answer is the same whether the roll number or the date is wrong, so the page cannot be used to find out which roll numbers exist.
          </Alert>
        ) : null}
        {limited ? (
          <Alert tone="warn" title="Too many attempts" className="tool-alert">
            Too many wrong attempts for this roll number. Wait a few minutes and try once more; if you are sure the details are right, call the helpline.
          </Alert>
        ) : null}
        {invalid ? (
          <Alert tone="warn" title="Check what you entered" className="tool-alert">
            The roll number or the date of birth is not in a form we can look up.
          </Alert>
        ) : null}
        {down ? <ErrorNote error={problem} title="The status lookup is not answering" onRetry={asked ? () => void check(asked) : undefined} /> : null}

        {data && st ? (
          <div className={`status-card ${data.state.toLowerCase()}`}>
            <div className="status-head">
              <Badge tone={st.tone}>{st.tag}</Badge>
              {data.version ? <span className="muted small">Version {data.version}</span> : null}
            </div>
            {data.position && (data.state === 'QUEUED' || data.state === 'REPLACED') ? (
              <p className="status-big">
                Your admit card is <b>{ordinal(data.position.ordinal)}</b> in the queue; {data.position.aheadOfYou > 0 ? <><b>{fmtEta(data.position.etaSeconds)}</b> to go.</> : 'it is being finished now.'}
              </p>
            ) : data.state === 'GENERATING' ? (
              <p className="status-big">Your admit card is being generated now.</p>
            ) : data.state === 'READY' ? (
              <p className="status-big">Your admit card is ready{data.issuedAt ? <>, issued {fmtWhen(data.issuedAt)}</> : null}.</p>
            ) : (
              <p className="status-big">{data.message ?? st.means}</p>
            )}
            {data.position && data.position.runTotal > 0 ? (
              <div className="queue-meter">
                <Meter value={data.position.runDone / data.position.runTotal} label="Cards generated so far" />
                <span className="muted small">
                  {fmtCount(data.position.runDone)} of {fmtCount(data.position.runTotal)} cards generated · {fmtCount(data.position.aheadOfYou)} ahead of you
                </span>
              </div>
            ) : null}
            {data.state === 'READY' && (data.centre || data.shift || data.seatNo) ? (
              <KV
                table
                items={[
                  ['Centre', data.centre ? `${data.centre.name}, ${districtName(data.centre.district)}` : '—'],
                  ['Shift', data.shift ? fmtShift(data.shift) : '—'],
                  ['Seat', data.seatNo ?? '—'],
                  ['Arrangements', data.accommodations && (data.accommodations.groundFloor || data.accommodations.scribe) ? [data.accommodations.groundFloor ? 'Ground-floor seat' : '', data.accommodations.scribe ? 'Scribe' : ''].filter(Boolean).join(' and ') : 'None requested'],
                ]}
              />
            ) : null}
            <div className="table-wrap">
              <table className="dt dense stat-table stackable">
                <thead>
                  <tr>
                    <th scope="col">Your status</th>
                    <th scope="col">What this means</th>
                    <th scope="col">What to do next</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <Badge tone={st.tone}>{st.tag}</Badge>
                    </td>
                    <td data-label="What this means">{data.state === 'REPLACED' && data.message ? data.message : st.means}</td>
                    <td data-label="What to do next">{st.next}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="row status-foot">
              {data.state === 'READY' ? (
                <LinkBtn to="/portal/admit-card" iconRight="arrow-right">
                  Sign in to download
                </LinkBtn>
              ) : null}
              <Btn variant="outline" size="sm" icon="refresh" busy={busy} onClick={() => asked && void check(asked)}>
                Check again
              </Btn>
              <span className="muted small">
                Checked {at ? fmtHms(at) : ''} IST{waiting ? '. This page looks again every 20 seconds.' : '.'}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

/* ------------------------------------------------------------------ the QR check */
const VERIFY_ROWS: Array<{ tag: string; tone: 'ok' | 'warn' | 'bad' | undefined; means: string; next: string }> = [
  { tag: 'Valid', tone: 'ok', means: 'The card is genuine and is the current version. The page shows the centre and shift it admits to.', next: 'Carry it. Admit the candidate if the printed card matches what the page shows.' },
  { tag: 'Replaced', tone: 'warn', means: 'A newer version exists, because the seat or centre changed or the photograph was updated. This one is not valid any more.', next: 'Use the newer card from the candidate corner.' },
  { tag: 'Withdrawn', tone: 'bad', means: 'The application was withdrawn, so the card is cancelled.', next: 'Do not admit. The candidate should call the helpline.' },
  { tag: 'Not recognised', tone: undefined, means: 'The code was not recognised: it may be mistyped, cut off, or not from this portal.', next: 'Scan the QR again or paste the whole address. If it still fails, call the helpline.' },
];

function VerifyCard() {
  return (
    <Panel title="Check an admit card" icon="qr">
      <p className="tool-lede">
        Anyone can check a card, with no login. Scan the QR code on it, or paste the code into the checker. The result shows where and when the card admits someone, and never a name, roll number or photograph.
      </p>
      <LinkBtn to="/verify" variant="outline" iconRight="arrow-right">
        Open the admit card checker
      </LinkBtn>
      <div className="table-wrap" style={{ marginTop: 14 }}>
        <table className="dt dense stat-table stackable">
          <caption className="sr-only">What each result of the admit card checker means</caption>
          <thead>
            <tr>
              <th scope="col">The checker says</th>
              <th scope="col">What this means</th>
              <th scope="col">What to do next</th>
            </tr>
          </thead>
          <tbody>
            {VERIFY_ROWS.map((r) => (
              <tr key={r.tag}>
                <td>
                  <Badge tone={r.tone}>{r.tag}</Badge>
                </td>
                <td data-label="What this means">{r.means}</td>
                <td data-label="What to do next">{r.next}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/* ------------------------------------------------------------------ the questions */
interface Faq {
  q: string;
  /** paragraphs in the mini-markup of infokit (`[label](/path)`, `**bold**`), or a ready-made element */
  a: string[] | ReactNode;
  /** plain text for search when `a` is an element */
  text?: string;
}
interface Topic {
  id: string;
  title: string;
  items: Faq[];
}

function topics(exam: Exam | null, gate: Gate | undefined): Topic[] {
  const fee = fmtInr(exam?.feePaise ?? 50_000);
  const obj = fmtInr(exam?.objectionFeePaise ?? 10_000);
  const shifts = (exam?.shifts ?? []).filter((s) => s.date);
  const shiftsText = shifts.map((s) => `${s.label}: ${fmtDay(`${s.date}T00:00:00+05:30`)}, ${s.startTime} to ${s.endTime} IST`).join('; ');
  const resultWhen =
    gate?.state === 'LIVE'
      ? 'Results are live now: go to the [Results](/results) page.'
      : gate?.state === 'ANNOUNCED' && gate.publishAt
        ? `Results go live on **${fmtWhen(gate.publishAt)}**.`
        : 'The minute has not been announced yet; it will be on the [Notices](/notices) page.';
  return [
    {
      id: 'application',
      title: 'Application',
      items: [
        { q: 'How do I apply?', a: ['Register with your email address and mobile number, sign in, and complete the application: your details, up to three district preferences, post preferences, any access arrangements, and a photograph (PNG or JPEG, up to 1 MB). Then submit it and pay the fee.', 'An application is complete only when the fee has been paid or waived. The dates are on the [Notices](/notices) page.'] },
        { q: 'Can I change my application after I submit it?', a: ['Everything can be edited until you submit. After that only the photograph can be replaced, even after the window closes, until the examination.', 'If an admit card has already been issued, a new photograph issues a new card and the old one stops being valid. Only your card is made again, and it goes ahead of the bulk run.'] },
        { q: 'How are centres and seats allotted?', a: ['By your district preferences, then by the time you applied. Everyone’s first preference is considered before anyone’s second, and so on. If none of your districts has a seat left you may be placed in another district rather than left without a centre.', 'Candidates who need a ground-floor seat or a scribe are seated first. [More about accessibility](/about#accessibility).'] },
        { q: 'Who gets the fee waiver?', a: ['Eligible applicants: households below the poverty line, persons with disability and ex-servicemen. Choose the category in the application and enter the certificate number. The fee then shows as waived and the application completes without a payment.'] },
      ],
    },
    {
      id: 'fee',
      title: 'Fee and payment',
      items: [
        { q: 'I was charged twice. What now?', a: [`The portal takes one fee of ${fee} per applicant. If the bank captures the payment twice anyway, the second amount is refunded automatically, once. Open [Fee and receipts](/portal/fee): you will see the charge and a refund line for the duplicate, so the net is one fee.`, 'A refund travels through the bank, which sets how long it takes. If the refund line is missing, call the helpline with your roll number and the payment reference.'] },
        { q: 'The bank took the money but the portal says pending.', a: ['A payment stays pending until the bank confirms it. The portal asks the bank for the authoritative answer, and your application completes as soon as the bank confirms the amount. A timeout is never treated as a failure, and a callback alone is not trusted.', 'Do not pay again: while one payment is pending a second cannot be started. If the bank’s answers disagree, the payment is held for review by Finance instead of being guessed, and its status shows on your Fee page.'] },
        { q: 'Where is my receipt?', a: ['In [Fee and receipts](/portal/fee) in your candidate corner, where it can be printed. A receipt exists only for a payment the bank has confirmed.'] },
      ],
    },
    {
      id: 'admit-card',
      title: 'Admit card',
      items: [
        { q: 'Where is my admit card?', a: ['Cards are made in a background run after centres are allotted. Use **Where is my admit card?** at the top of this page: with your roll number and date of birth it shows your place in the queue and about how long is left, and your centre, shift and seat once the card is issued.', 'Then sign in to [download it](/portal/admit-card).'] },
        {
          q: 'What do the admit card statuses mean?',
          text: 'not released queued generating ready replaced what this means what to do next',
          a: (
            <div className="table-wrap">
              <table className="dt dense stat-table stackable">
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    <th scope="col">What this means</th>
                    <th scope="col">What to do next</th>
                  </tr>
                </thead>
                <tbody>
                  {(Object.keys(STATUS) as CardState[]).map((k) => (
                    <tr key={k}>
                      <td>
                        <Badge tone={STATUS[k].tone}>{STATUS[k].tag}</Badge>
                      </td>
                      <td data-label="What this means">{STATUS[k].means}</td>
                      <td data-label="What to do next">{STATUS[k].next}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ),
        },
        { q: 'My admit card shows as replaced or invalid.', a: ['A card is replaced when your seat or centre changes, for example when a centre cancels, or when you update your photograph. The new card is issued automatically and the old one, its QR code included, shows as invalid at once, even if you printed it. Use the newest card; its version number is printed on it.', 'Check any card with the [admit card checker](/verify). A replaced card must not be used.'] },
        { q: 'I changed my photograph. Which card do I use?', a: ['The new one. Only your card is made again, and it goes ahead of the bulk run. Until it is issued, the status above shows Replaced, with your place in the queue.'] },
        { q: 'What does the QR check show?', a: ['Whether the card is valid, and the centre and shift it admits to. It never shows a name, roll number or photograph, so anyone can check a card without seeing anyone’s details.'] },
      ],
    },
    {
      id: 'exam-day',
      title: 'Examination day',
      items: [
        {
          q: 'When is my examination?',
          text: `your centre shift and seat are printed on your admit card ${shiftsText}`,
          a: (
            <>
              <p>Your centre, shift and seat are printed on your admit card.{shifts.length ? ' The shifts of this examination:' : ''}</p>
              {shifts.length ? (
                <ul className="plain-list">
                  {shifts.map((s) => (
                    <li key={s.id}>
                      <b>{s.label}</b>: {fmtDay(`${s.date}T00:00:00+05:30`)}, {s.startTime} to {s.endTime} IST
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ),
        },
        { q: 'What should I carry?', a: ['Your admit card, printed or on your phone. Its QR code is checked against the portal, so a card that was replaced or withdrawn is not accepted even if it is printed. Your centre, shift and seat are printed on it.'] },
        { q: 'How do I mark my answers?', a: ['Mark one bubble per question on the paper OMR sheet. A correct answer earns 1 mark, a wrong answer loses 0.25 and a blank earns nothing. Two or more bubbles for one question are read as blank.', 'Sheets are scanned afterwards. A sheet a machine cannot read is read by a person, and no sheet is scored twice. [All the marking rules](/about#marking).'] },
        { q: 'My centre was cancelled.', a: ['Only that centre’s candidates are moved, and as little as possible: the same district and shift when there is room, accessibility needs first. You get a new admit card and are told once by SMS or WhatsApp; the old card shows as invalid.'] },
        { q: 'I need a ground-floor seat or a scribe.', a: ['Declare it in your application: it is the only way the allotment can see it. [How to ask](/about#accessibility).'] },
      ],
    },
    {
      id: 'answer-key',
      title: 'Answer key and objections',
      items: [
        { q: 'How do objections work?', a: [`After the examination a provisional answer key is published with a deadline for objections. In [Answer key and objections](/portal/answer-key) you choose the questions you challenge, give the answer you claim and a reason, and pay ${obj} for each question. The Board’s experts then publish a revised key. A key version applies to every shift at once.`, 'You can object once to a question, and only against the latest published key.'] },
        { q: 'When is the objection fee refunded?', a: [`The fee is ${obj} a question. An objection is **upheld** if the revised key changes the answer to that question: the answer changed, another answer is also accepted, or the question was dropped. An upheld objection is refunded in full, exactly once, even if the decision is delivered twice. Otherwise it is not upheld and the fee stays with the Board.`, 'You see the decision for each question, and a refund appears as a line in [Fee and receipts](/portal/fee).'] },
        { q: 'What happens to a dropped question?', a: ['Everyone receives the mark for it, whatever they marked, blank included. It counts as neither correct nor wrong, so it does not touch any tie-break.'] },
        { q: 'Some questions have two correct answers.', a: ['Either is accepted: a candidate who marked any of the listed answers gets the mark.'] },
      ],
    },
    {
      id: 'results',
      title: 'Results',
      items: [
        { q: 'When will the result be published?', a: [`At the announced minute, for everyone at once. ${resultWhen}`, 'Before that minute nobody can see any result, the Board included. See [Result day checklist](#result-day) on this page.'] },
        { q: 'Why did my marks change?', a: ['A published result changes only through a numbered correction, a Supplementary Result Notification, which states the reason. There are two kinds of reason. A revised key can change your raw marks: an answer changed, another answer is accepted, or a question was dropped. And normalisation depends on every candidate in your shift, so when raw marks move, or a normalisation setting is corrected, normalised marks can move even if your raw marks did not.', 'Your result page lists every revision with its reason, your marks and rank before and after, and the questions behind a change in raw marks, for example “Q17: key changed from B to C, +1.25”.'] },
        { q: 'How are marks normalised, and why?', a: ['Each shift has a different paper, so raw marks are put on one scale: (raw − shift mean) ÷ shift standard deviation × overall standard deviation + overall mean, rounded to 2 decimal places. [The rule, with a worked example](/about#marking).'] },
        { q: 'Two candidates have the same marks but different ranks.', a: ['Ties are broken by fewer wrong answers, then by earlier date of birth. Candidates still tied share a rank number.'] },
        { q: 'I was not told about a correction. Did my result change?', a: ['Only candidates whose own result changed are told. Your result page shows every revision of your result and what changed for you in each; if nothing changed for you it says so.'] },
      ],
    },
    {
      id: 'privacy',
      title: 'Privacy',
      items: [
        { q: 'Who can see my details?', a: ['You can. Nobody can see another candidate’s details, photograph or answer sheet. The helpdesk sees a timeline of your application with your name masked (for example V*** T***) and no date of birth, phone or email. A recruiting department sees the name, roll number, rank and normalised marks of candidates selected for its own posts, and nothing more.', 'The admit card checker shows no personal data at all.'] },
        { q: 'Why do lookups ask for my date of birth?', a: ['A roll number alone does not prove it is you. The date of birth is checked against a keyed hash, and the lookup keeps no copy of it in clear. A wrong roll number and a wrong date of birth get the same answer, so the page cannot be used to find which roll numbers exist, and repeated wrong attempts lock that roll number for a while.'] },
        { q: 'Does the lookup put my date of birth in the page address?', a: ['No. It is sent in the body of the request, so it does not end up in your browser history or in a server log.'] },
      ],
    },
  ];
}

const textOf = (f: Faq): string => `${f.q} ${Array.isArray(f.a) ? (f.a as string[]).map(plain).join(' ') : (f.text ?? '')}`.toLowerCase();

export default function Help() {
  useDocTitle('Help');
  const { exam } = useExam();
  const { gate } = useResultsGate();
  const [q, setQ] = useState('');
  const all = useMemo(() => topics(exam, gate), [exam, gate]);
  const term = q.trim().toLowerCase();
  const shown = all.map((t) => ({ ...t, items: t.items.filter((f) => !term || textOf(f).includes(term)) })).filter((t) => t.items.length);
  const hits = shown.reduce((n, t) => n + t.items.length, 0);

  return (
    <>
      <PageHead title="Help and FAQs" crumbs={[{ label: 'Help' }]} lede="Two tools that work without logging in, the questions candidates ask most, and how to reach a person." />
      <div className="wrap info-page help">
        <div className="main-sidebar">
          <div className="stack help-main">
            <CardLookup />
            <VerifyCard />

            <section aria-labelledby="faq-h">
              <div className="faq-top">
                <h2 id="faq-h">Frequently asked questions</h2>
                <label className="reg-search">
                  <span className="sr-only">Search the questions</span>
                  <Icon name="search" size={17} />
                  <input type="search" placeholder="Search the questions" value={q} onChange={(e) => setQ(e.target.value)} />
                </label>
              </div>
              <nav className="topic-chips" aria-label="Topics">
                {all.map((t) => (
                  <a key={t.id} href={`#faq-${t.id}`}>
                    {t.title}
                  </a>
                ))}
              </nav>
              <p className="muted small" role="status" aria-live="polite" style={{ margin: '0 0 8px' }}>
                {term ? `${hits} ${hits === 1 ? 'question matches' : 'questions match'} “${q.trim()}”.` : ''}
              </p>
              {shown.length === 0 ? (
                <Alert tone="info" title="Nothing matches that">
                  Try one word, such as “refund” or “photo”, or call the helpline: the numbers are on this page.{' '}
                  <button type="button" className="linkbtn" onClick={() => setQ('')}>
                    Clear the search
                  </button>
                </Alert>
              ) : (
                shown.map((t) => (
                  <section key={t.id} id={`faq-${t.id}`} className="faq-topic" aria-labelledby={`h-${t.id}`}>
                    <h3 id={`h-${t.id}`}>{t.title}</h3>
                    <Accordion
                      key={`${t.id}-${term}`}
                      items={t.items.map((f) => ({
                        q: f.q,
                        open: !!term,
                        a: Array.isArray(f.a)
                          ? (f.a as string[]).map((p, i) => (
                              <p key={i}>
                                <Rich text={p} />
                              </p>
                            ))
                          : f.a,
                      }))}
                    />
                  </section>
                ))
              )}
            </section>
          </div>

          <aside className="stack" aria-label="Contact and result day">
            <Panel title="Contact the helpdesk" icon="headset" dense>
              <ContactLines compact />
              <p className="small" style={{ margin: '10px 0 0' }}>
                Have ready your <b>roll number</b>; for a payment, the payment reference. With the roll number the helpdesk can read a timeline of your application in plain words; your name is masked on their screen.
              </p>
            </Panel>
            <div id="result-day">
              <Panel title="Result day checklist" icon="check-circle" dense className="checklist">
                <p className="small" style={{ marginTop: 0 }}>
                  {gate?.state === 'ANNOUNCED' && gate.publishAt ? (
                    <>
                      Results go live on <b>{fmtWhen(gate.publishAt)}</b>.
                    </>
                  ) : gate?.state === 'LIVE' ? (
                    <>
                      Results are live. <Link to="/results">Check yours</Link>.
                    </>
                  ) : (
                    <>The minute has not been announced yet; it will be on the Notices page.</>
                  )}
                </p>
                <h4>Get ready now</h4>
                <ul className="check-list">
                  <li>Find your roll number: it is on your application receipt and your admit card.</li>
                  <li>Remember the date of birth you gave in your application. The lookup expects that one.</li>
                  <li>Result messages go to the mobile number in your application.</li>
                </ul>
                <h4>On the day</h4>
                <ul className="check-list">
                  <li>
                    Open the <Link to="/results">Results</Link> page a few minutes early. Its countdown follows the server’s clock, not your phone’s, and the page opens by itself at the minute. There is nothing to refresh.
                  </li>
                  <li>If the page is slow, wait and do not refresh again and again. It keeps checking by itself, and if the connection drops it keeps what it has shown and says it is reconnecting.</li>
                  <li>Your result is the same whether you open it in the first second or an hour later. Nothing is lost by waiting.</li>
                  <li>“No matching record” means the roll number or the date of birth is wrong. The answer is the same for either, by design.</li>
                  <li>If your marks are revised later, a Supplementary Result Notification gives the reason.</li>
                </ul>
              </Panel>
            </div>
          </aside>
        </div>
      </div>
    </>
  );
}
