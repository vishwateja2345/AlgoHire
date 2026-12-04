import { Fragment, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { fmtInr } from '../../lib/api';
import type { Exam } from '../../lib/exam';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtDay, fmtDur } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { useJourney, examSpan } from '../../lib/journey';
import { searchItems } from '../../lib/search';
import { useSession } from '../../lib/session';
import { Alert, Btn, DateBadge, ErrorNote, KV, LinkBtn, Panel, Skeleton, Tabs } from '../../ui/comp';
import { BOARD, PageHead, resultNoteTitle, useFeed } from '../../ui/shell';
import type { FeedItem, FeedKind, ResultNote } from '../../ui/shell';
import { Nothing, fmtWhen, useHashScroll } from './infokit';
import './info.css';

type Cat = 'apply' | 'exam' | 'card' | 'key' | 'result';
const CATS: Array<{ id: Cat; label: string; none: string }> = [
  { id: 'apply', label: 'Applications', none: 'No notices about applications have been published for this examination.' },
  { id: 'exam', label: 'Examination', none: 'No examination notices have been published yet.' },
  { id: 'card', label: 'Admit cards', none: 'No admit card notice has been published. Cards are issued after centres are allotted; each candidate can see where theirs is under Help, and registered candidates are told when it is ready.' },
  { id: 'key', label: 'Answer key', none: 'No answer key notice has been published. The provisional key and its objection deadline are announced in the candidate corner, under Answer key and objections.' },
  { id: 'result', label: 'Results', none: 'No result has been published yet. A Result Notification appears here at the announced minute.' },
];
const CAT_LABEL: Record<FeedKind, string> = { apply: 'Applications', exam: 'Examination', card: 'Admit cards', key: 'Answer key', result: 'Results', info: 'Notice' };
const NEW_FOR_MS = 10 * 86_400_000;

interface Notice {
  id: string;
  at: number;
  title: string;
  kind: FeedKind;
  correction: boolean;
  hay: string;
  paras: ReactNode[];
  quote?: string;
  /** results that changed in a correction, when the service says */
  changed?: number | null;
  facts: Array<[string, ReactNode]>;
  extra?: ReactNode;
  cta?: { to: string; label: string };
}

const dayAt = (d: string): string => fmtDay(`${d}T00:00:00+05:30`);

function shiftTable(exam: Exam) {
  return (
    <div className="table-wrap" key="shifts">
      <table className="dt dense">
        <caption className="sr-only">Shifts of the examination</caption>
        <thead>
          <tr>
            <th>Shift</th>
            <th>Date</th>
            <th>Time (IST)</th>
          </tr>
        </thead>
        <tbody>
          {exam.shifts.map((s) => (
            <tr key={s.id}>
              <td>{s.label}</td>
              <td>{s.date ? dayAt(s.date) : '—'}</td>
              <td className="num">
                {s.startTime}
                {s.endTime ? ` to ${s.endTime}` : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The full text of a notice, written from the same data the notice board is built from; nothing here is typed in by hand beyond the sentence structure. */
function describe(item: FeedItem, exam: Exam | null, notes: ResultNote[]): Notice {
  const name = exam?.name ?? 'the examination';
  const nm = exam?.shortName || name;
  const base: Notice = { id: item.id, at: item.at, title: item.title, kind: item.kind, correction: false, hay: `${item.title} ${item.detail ?? ''} ${CAT_LABEL[item.kind]}`.toLowerCase(), paras: [], facts: [], cta: item.to ? { to: item.to, label: 'Open' } : undefined };

  if (item.id === 'apply-open' && exam) {
    return {
      ...base,
      paras: [
        <>
          The {BOARD} invites online applications for <b>{exam.name}</b>. Applications open on {fmtWhen(exam.applicationOpensAt)}
          {exam.applicationClosesAt ? <> and close on {fmtWhen(exam.applicationClosesAt)}.</> : '.'}
        </>,
        'Register on this portal with an email address and a mobile number, complete the application (your details, up to three district preferences, post preferences, any access arrangements you need, and a photograph in PNG or JPEG format of at most 1 MB), submit it, and pay the fee. An application is complete only when the fee has been paid or waived.',
      ],
      facts: [
        ['Examination fee', fmtInr(exam.feePaise)],
        ['Fee waiver', 'Full waiver for eligible applicants (households below the poverty line, persons with disability, ex-servicemen), on the certificate number declared in the application'],
        ['Papers', `${exam.shifts.length} shifts, ${exam.questionsPerShift} questions per shift, a different paper for each shift`],
      ],
      cta: { to: '/register', label: 'Register and apply' },
    };
  }
  if (item.id === 'apply-close' && exam) {
    return {
      ...base,
      paras: [
        <>
          The last date to apply for {nm} is <b>{fmtWhen(exam.applicationClosesAt)}</b>. Submit your application and pay the fee before then.
        </>,
        'After that time a new application cannot be started and a submitted application cannot be changed. Only the photograph can still be replaced, until the examination; if an admit card has already been issued, a new photograph issues a new card and the old one stops being valid.',
      ],
      facts: [
        ['Closes', fmtWhen(exam.applicationClosesAt)],
        ['Examination fee', fmtInr(exam.feePaise)],
      ],
      cta: { to: '/portal/application', label: 'Go to my application' },
    };
  }
  if (item.id === 'exam-days' && exam) {
    const days = [...new Set(exam.shifts.map((s) => s.date).filter(Boolean))].sort();
    // the board's notice is dated by the first shift, not by the day before it (which is only how the ticker orders it)
    const first = examSpan(exam).firstStart;
    return {
      ...base,
      at: first ?? item.at,
      paras: [
        <>
          {nm} is held in <b>{exam.shifts.length} shifts</b> over {days.length} {days.length === 1 ? 'day' : 'days'}. Each shift has its own paper of {exam.questionsPerShift} questions, answered on an OMR sheet that is scanned afterwards.
        </>,
        'Your shift, centre and seat are printed on your admit card, which carries a QR code anyone can check on the portal. A card that has been replaced or withdrawn is not valid, even if it is printed.',
      ],
      extra: shiftTable(exam),
      facts: [
        ['Marking', '+1 for a correct answer, −0.25 for a wrong answer, 0 for a blank'],
        ['Dropped question', 'Everyone receives the mark for it'],
      ],
      cta: { to: '/about#marking', label: 'Marking and merit rules' },
    };
  }
  if (item.id === 'result-date') {
    return {
      ...base,
      paras: [
        <>
          Results are declared on <b>{fmtWhen(item.at)}</b>, at the same minute for everyone. Nothing about any result can be seen before that minute, by anyone, the Board included.
        </>,
        'Look up your result on the Results page with your roll number and the date of birth in your application. Registered candidates are also told by SMS or WhatsApp.',
      ],
      facts: [['What you need', 'Your roll number and date of birth']],
      cta: { to: '/results', label: 'Go to the results page' },
    };
  }
  const m = /^res-(\d+)$/.exec(item.id);
  if (m) {
    const rev = Number(m[1]);
    const note = notes.find((n) => n.revision === rev);
    const hasCount = note?.count !== undefined && note.count !== null;
    const changed = rev > 1 && note?.changedCount !== undefined && note.changedCount !== null ? note.changedCount : null;
    const facts: Array<[string, ReactNode]> = [
      ['Revision', rev <= 1 ? '1 (first publication)' : `${rev} (correction of revision ${rev - 1})`],
      ['Published', fmtWhen(note?.publishedAt ?? item.at)],
    ];
    if (changed !== null) facts.push(['Results that changed', hasCount ? `${fmtCount(changed)} of ${fmtCount(note!.count!)}` : fmtCount(changed)]);
    else if (hasCount) facts.push(['Candidates', fmtCount(note!.count!)]);
    if (note?.keyVersion !== undefined) facts.push(['Answer key version', note.keyVersion]);
    if (note?.specVersion !== undefined) facts.push(['Normalisation version', note.specVersion]);
    if (rev <= 1) {
      return {
        ...base,
        title: item.title,
        paras: [
          `The result of ${name} was declared on ${fmtWhen(note?.publishedAt ?? item.at)}. Look it up with your roll number and date of birth.`,
          'If a correction is ever needed it is published as a numbered Supplementary Result Notification with its reason. A published result is never edited silently.',
        ],
        facts,
        cta: { to: '/results', label: 'Check your result' },
      };
    }
    return {
      ...base,
      correction: true,
      hay: `${base.hay} supplementary correction ${note?.reason ?? ''}`.toLowerCase(),
      quote: note?.reason ?? item.detail ?? undefined,
      changed,
      paras: [
        `This notification corrects the result published earlier. Revision ${rev - 1} stays on record, and each candidate’s own result page shows both, with the reason.`,
        'Candidates whose own result changed are told by SMS or WhatsApp. If you were not told, your result page still shows every revision and whether anything changed for you. Every recruiting department affected is notified through its signed feed.',
      ],
      facts,
      cta: { to: '/results', label: 'See how your result changed' },
    };
  }
  return { ...base, paras: item.detail ? [item.detail] : [] };
}

export default function Notices() {
  useDocTitle('Notices');
  useHashScroll();
  const { exam, loading, error, reload } = useExam();
  const ex = useExamPath();
  const { items, notes } = useFeed();
  const { session } = useSession();
  const j = useJourney();
  const { now } = j;
  const notesQ = useApi<{ items: ResultNote[] }>(ex('/results/notifications'), { anonymous: true });
  const [params, setParams] = useSearchParams();
  const hash = useLocation().hash;
  const cat = (CATS.find((c) => c.id === params.get('cat'))?.id ?? 'all') as Cat | 'all';
  const q = params.get('q') ?? '';
  const [open, setOpen] = useState<Set<string>>(() => new Set(hash.startsWith('#notice-') ? [hash.slice('#notice-'.length)] : []));

  // newest first, by the date each notice shows (the feed orders by its own dates, which can differ for the exam schedule)
  const notices = useMemo(() => items.map((i) => describe(i, exam, notes)).sort((a, b) => b.at - a.at), [items, exam, notes]);
  const term = q.trim();
  const matching = useMemo(() => searchItems(notices, term, (notice) => notice.hay), [notices, term]);
  const inCat = (n: Notice, c: Cat | 'all') => c === 'all' || n.kind === c;
  const shown = matching.filter((n) => inCat(n, cat));

  const setParam = (k: string, v: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v) next.set(k, v);
        else next.delete(k);
        return next;
      },
      { replace: true },
    );
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  // the next date on the calendar, with what a candidate needs for it (all from the exam configuration and the results gate)
  const next = useMemo(() => {
    const evs: Array<{ at: number; label: string; need: string; to: string; cta: string }> = [];
    const fee = exam ? fmtInr(exam.feePaise) : 'the fee';
    if (j.opens && j.opens > now) evs.push({ at: j.opens, label: 'Online applications open', need: 'An email address and a mobile number to register, and a photograph (PNG or JPEG, up to 1 MB).', to: '/register', cta: 'Register' });
    if (j.closes && j.closes > now) evs.push({ at: j.closes, label: 'Applications close', need: `A submitted application and the fee of ${fee} paid, or your waiver certificate number declared in the application.`, to: '/portal/application', cta: 'My application' });
    if (j.span.firstStart && j.span.firstStart > now) evs.push({ at: j.span.firstStart, label: 'The examination begins', need: 'Your admit card, with the centre, shift and seat printed on it. Check it is the current version at Verify an admit card.', to: '/verify', cta: 'Verify an admit card' });
    if (j.gate?.state === 'ANNOUNCED' && j.publishMs && j.publishMs > now) evs.push({ at: j.publishMs, label: 'Results are declared', need: 'Your roll number and the date of birth in your application.', to: '/results', cta: 'Results page' });
    return evs.sort((a, b) => a.at - b.at)[0] ?? null;
  }, [j.opens, j.closes, j.span.firstStart, j.gate?.state, j.publishMs, now, exam]);

  const noteFailed = !!notesQ.error && !notesQ.data;
  const firstLoad = loading && !exam;

  return (
    <>
      <PageHead
        title="Notices"
        crumbs={[{ label: 'Notices' }]}
        lede={`Every notice of the ${BOARD} about this examination, newest first. Each one opens to its full text; nothing here is a scanned picture.`}
      />
      <div className="wrap info-page">
        {next ? (
          <section className="next-card" aria-label="Next date">
            <div className="when">
              <small>Next date</small>
              <b>{next.label}</b>
              <span>{fmtWhen(next.at)}</span>
              <span className="muted">in {fmtDur((next.at - now) / 1000)}</span>
            </div>
            <div className="need">
              <small>What you will need</small>
              <p>{next.need}</p>
            </div>
            <LinkBtn to={next.to} variant="outline">
              {next.cta}
            </LinkBtn>
          </section>
        ) : null}

        <div className="main-sidebar">
          <section aria-labelledby="registry-title">
            <h2 id="registry-title" className="sr-only">
              Notice register
            </h2>
            <div className="reg-tools">
              <label className="reg-search">
                <span className="sr-only">Search notices</span>
                <input type="search" placeholder="Search notices" value={q} onChange={(e) => setParam('q', e.target.value || null)} />
              </label>
              <span className="muted small" role="status" aria-live="polite">
                {shown.length === notices.length ? `${shown.length} ${shown.length === 1 ? 'notice' : 'notices'}` : `${shown.length} of ${notices.length} notices`}
              </span>
            </div>
            <div className="reg-tabs">
              <Tabs
                label="Notice categories"
                value={cat}
                onChange={(c) => setParam('cat', c === 'all' ? null : c)}
                tabs={[{ id: 'all' as const, label: 'All' }, ...CATS.map((c) => ({ id: c.id, label: c.label }))]}
              />
            </div>

            {noteFailed ? (
              <Alert tone="warn" title="Result notifications are not loading" className="reg-alert">
                The Result Notification entries come from a service that did not answer, so they may be missing from the list below. The other notices do not depend on it.{' '}
                <button type="button" className="linkbtn" onClick={() => void notesQ.reload()}>
                  Try again
                </button>
              </Alert>
            ) : null}

            {firstLoad ? (
              <div style={{ padding: '18px 0' }}>
                <Skeleton lines={6} h={22} />
              </div>
            ) : error && !exam ? (
              <div style={{ padding: '18px 0' }}>
                <ErrorNote error={error} onRetry={() => void reload()} title="We could not load the notices" />
              </div>
            ) : notices.length === 0 ? (
              <Nothing title="No notices have been published yet">
                Notices appear here as soon as the Board issues them: the application dates, the examination schedule and every result notification.
              </Nothing>
            ) : shown.length === 0 ? (
              <Nothing title={term ? `No notice matches “${q.trim()}”` : 'Nothing in this category'}>
                {term ? (
                  <button type="button" className="linkbtn" onClick={() => setParam('q', null)}>
                    Clear the search
                  </button>
                ) : (
                  <>
                    {CATS.find((c) => c.id === cat)?.none}{' '}
                    <button type="button" className="linkbtn" onClick={() => setParam('cat', null)}>
                      Show all notices
                    </button>
                  </>
                )}
              </Nothing>
            ) : (
              <div className="table-wrap reg-wrap">
                <table className="reg">
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Notice</th>
                      <th scope="col">Category</th>
                      <th scope="col">
                        <span className="sr-only">Open</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((n) => {
                      const isOpen = open.has(n.id);
                      const upcoming = n.at > now;
                      const fresh = !upcoming && now - n.at < NEW_FOR_MS;
                      return (
                        <Fragment key={n.id}>
                          <tr className={`nt-row ${isOpen ? 'is-open' : ''} ${n.correction ? 'is-supp' : ''}`} id={`notice-${n.id}`}>
                            <td className="c-date">
                              <DateBadge iso={n.at} tone="blue" />
                            </td>
                            <td className="c-title">
                              <button type="button" className="nt-title" aria-expanded={isOpen} aria-controls={isOpen ? `body-${n.id}` : undefined} onClick={() => toggle(n.id)}>
                                {n.title}
                              </button>{' '}
                              {fresh ? <span className="nt-flag">New</span> : null}
                              {upcoming ? <span className="nt-flag">Upcoming</span> : null}
                              {n.correction && n.quote && !isOpen ? (
                                <p className="nt-excerpt">
                                  <b>Reason:</b> {n.quote}
                                  {n.changed ? <> {fmtCount(n.changed)} results changed.</> : null}
                                </p>
                              ) : null}
                              <div className="nt-meta">
                                <span className="meta-cat">
                                  {CAT_LABEL[n.kind]}
                                  {n.correction ? ', supplementary' : ''}
                                </span>
                                <span>{fmtWhen(n.at)}</span>
                              </div>
                            </td>
                            <td className="c-cat">
                              <span className="nt-cat">{CAT_LABEL[n.kind]}</span>
                              {n.correction ? <span className="nt-cat strong">Supplementary</span> : null}
                            </td>
                            <td className="c-act">
                              <Btn size="sm" variant="outline" tabIndex={-1} aria-hidden="true" iconRight={isOpen ? 'chevron-up' : 'chevron-down'} onClick={() => toggle(n.id)}>
                                {isOpen ? 'Close' : 'Read'}
                              </Btn>
                            </td>
                          </tr>
                          {isOpen ? (
                            <tr className="nt-detail">
                              <td colSpan={4}>
                                <article id={`body-${n.id}`} className="nt-doc" aria-label={n.title}>
                                  <p className="nt-ref">
                                    {BOARD} · notice dated {fmtWhen(n.at)}
                                  </p>
                                  <h3 className="serif">{n.title}</h3>
                                  {n.quote ? (
                                    <p>
                                      <b>Reason for this revision:</b> {n.quote}
                                    </p>
                                  ) : null}
                                  {n.paras.map((p, i) => (
                                    <p key={i}>{p}</p>
                                  ))}
                                  {n.extra}
                                  {n.facts.length ? <KV items={n.facts} table /> : null}
                                  {n.cta ? (
                                    <div style={{ marginTop: 14 }}>
                                      <LinkBtn to={n.cta.to}>
                                        {n.cta.label}
                                      </LinkBtn>
                                    </div>
                                  ) : null}
                                </article>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted small" style={{ marginTop: 10 }}>
              The date of a notice is the day it takes effect or was published. A Result Notification is the first publication of the result; a “{resultNoteTitle({ revision: 2 }, 'the examination').split(':')[0]}” is a correction, with its number and reason. An earlier result is never overwritten.{' '}
              <Link to="/about#safeguards">How results are protected</Link>
            </p>
          </section>

          <aside aria-label="Notices by SMS and WhatsApp">
            <Panel title="Notices by SMS and WhatsApp" dense>
              <p className="small" style={{ marginTop: 0 }}>
                The notices on this page are public. Three kinds of message are also sent to a registered candidate personally, by SMS or WhatsApp, on the mobile number in the application:
              </p>
              <ul className="plain-list">
                <li>Your result, when it is published. After a correction you are told again only if your own result changed.</li>
                <li>A new admit card, when the one you hold is replaced. The old card is then no longer valid.</li>
                <li>A refund, when an upheld objection or a duplicate charge is paid back.</li>
              </ul>
              <p className="small">
                If a message does not get through on one channel it is tried on the other, and every message is kept under Messages in your candidate portal. A genuine message ends with this portal’s address and never asks for a password, a code or money.
              </p>
              {session?.role === 'candidate' ? (
                <LinkBtn to="/portal/notifications" variant="outline" size="sm" block>
                  Open my messages
                </LinkBtn>
              ) : (
                <LinkBtn to="/register" variant="outline" size="sm" block>
                  Register to receive them
                </LinkBtn>
              )}
            </Panel>
          </aside>
        </div>
      </div>
    </>
  );
}
