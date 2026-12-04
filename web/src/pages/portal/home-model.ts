/* The candidate's dashboard as data: where their examination stands, worked out from what the services say (application, fee,
   admit card, answer key and objections, result gate) and the examination's own clock. Nothing here is a guess: when a service
   could not be read, the line says so instead of assuming an answer. */
import { fmtInr } from '../../lib/api';
import type { Exam, ShiftInfo } from '../../lib/exam';
import { fmtCount, fmtDay, fmtDayShort, fmtEta } from '../../lib/format';
import type { Gate } from '../../lib/gate';
import type { AppDoc, CardStatus, IntentDoc, PaymentsDoc } from '../../lib/portal';
import { draftIssues, toDraft } from './application-model';
import { latestOf, objectionWindow, summariseObjections } from './answer-key-model';
import type { KeyList, ObjSummary, ObjectionsDoc } from './answer-key-model';
import { fmtWhen, istDate, istMs, leftText, shiftEndMs, shiftStartMs } from './kit';
import type { TagTone } from './kit';

export interface Facts {
  now: number;
  exam: Exam | null;
  /** undefined: not read yet (or the service did not answer); null: no application started */
  app: AppDoc | null | undefined;
  pay: PaymentsDoc | undefined;
  card: CardStatus | undefined;
  keys: KeyList | undefined;
  objs: ObjectionsDoc | undefined;
  gate: Gate | undefined;
  own: ShiftInfo | undefined;
}

export type TaskId = 'application' | 'fee' | 'card' | 'exam' | 'key' | 'result';
export type TaskTone = 'done' | 'doing' | 'todo' | 'wait' | 'closed';
export const TASK_TAG: Record<TaskTone, string> = { done: 'Completed', doing: 'In progress', todo: 'Not started', wait: 'Cannot start yet', closed: 'Closed' };
export const TASK_TONE: Record<TaskTone, TagTone> = { done: 'done', doing: 'doing', todo: 'todo', wait: 'wait', closed: 'bad' };

export interface Task {
  id: TaskId;
  label: string;
  to: string;
  tone: TaskTone;
  reason: string;
}
export interface Action {
  to: string;
  label: string;
}
export interface NextStep {
  tag: string;
  tone: TagTone;
  heading: string;
  body: string[];
  action: Action | null;
  /** a deadline worth a second look, in words */
  deadline: string | null;
}
export interface StatusRowData {
  label: string;
  tag: string;
  tone: TagTone;
  means: string;
  next: string;
  action: Action | null;
}
export interface DateRow {
  id: string;
  label: string;
  when: string;
  state: 'done' | 'now' | '';
}
export interface Stage {
  title: string;
  body: string;
}
export interface Dash {
  next: NextStep;
  tasks: Task[];
  completed: number;
  status: StatusRowData[];
  dates: DateRow[];
  stages: Stage[];
}

const ms = (iso?: string | null): number | null => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(t) ? t : null;
};
const SOON = 72 * 3_600_000;
const plural = (n: number, one: string, many = `${one}s`): string => `${fmtCount(n)} ${n === 1 ? one : many}`;
const LIVE_INTENT = ['CREATED', 'PENDING', 'CAPTURED', 'WAIVED', 'DISPUTED'];

type AppState = 'unknown' | 'none' | 'draft' | 'submitted' | 'complete' | 'withdrawn';
type FeeState = 'na' | 'due' | 'atbank' | 'pending' | 'disputed' | 'paid' | 'waived' | 'unknown';
type CardState = 'unknown' | 'none' | 'queued' | 'generating' | 'replaced' | 'ready';
type ExamState = 'unknown' | 'before' | 'during' | 'after';

const SECTION_COUNT = 5;

/** How many of the five saved sections of a draft (personal details, category, districts, posts, photograph) are filled in. */
function draftProgress(app: AppDoc, today: string): number {
  const issues = draftIssues(toDraft(app.profile), today);
  const ok = (['personal', 'category', 'districts', 'posts'] as const).filter((s) => !issues.some((i) => i.section === s)).length;
  return ok + (app.photo ? 1 : 0);
}

function draftStarted(app: AppDoc): boolean {
  const p = app.profile;
  return Boolean(app.photo || p?.name || p?.email || p?.phone || p?.dob || p?.category || p?.districtPrefs.some(Boolean) || p?.postPrefs.length || p?.waiverClaim || p?.needs.groundFloor || p?.needs.scribe);
}

export function derive(f: Facts): Dash {
  const { now, exam, app, pay, card, keys, objs, gate, own } = f;
  const today = istDate(now);
  const feeAmount = app?.feeDue?.amountPaise ?? pay?.obligations.find((o) => o.purpose === 'EXAM_FEE')?.amountPaise ?? exam?.feePaise ?? 0;
  const objFee = exam?.objectionFeePaise ?? 10_000;

  /* ---------------------------------------------------------------- the application window */
  const opens = ms(app?.window?.opensAt ?? exam?.applicationOpensAt);
  const closes = ms(app?.window?.closesAt ?? app?.applicationClosesAt ?? exam?.applicationClosesAt);
  const win: 'NOT_OPEN' | 'OPEN' | 'CLOSED' = opens !== null && now < opens ? 'NOT_OPEN' : closes !== null && now >= closes ? 'CLOSED' : 'OPEN';

  const appState: AppState = app === undefined ? 'unknown' : app === null ? 'none' : app.status === 'WITHDRAWN' ? 'withdrawn' : app.status === 'COMPLETE' ? 'complete' : app.status === 'SUBMITTED' ? 'submitted' : draftStarted(app) ? 'draft' : 'none';
  const filled = app && appState === 'draft' ? draftProgress(app, today) : 0;
  const roll = app?.rollNo ?? '';

  /* ---------------------------------------------------------------- the fee */
  const feeIntents = (pay?.intents ?? []).filter((i) => i.purpose === 'EXAM_FEE').sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const live: IntentDoc | undefined = [...feeIntents].reverse().find((i) => LIVE_INTENT.includes(i.status));
  const fee: FeeState =
    appState === 'complete'
      ? app?.feeStatus === 'WAIVED' || app?.waived || live?.status === 'WAIVED'
        ? 'waived'
        : 'paid'
      : appState === 'submitted'
        ? live?.status === 'DISPUTED'
          ? 'disputed'
          : live?.status === 'PENDING' || live?.status === 'CREATED'
            ? live.orderId
              ? 'atbank'
              : 'pending'
            : pay === undefined
              ? 'unknown'
              : 'due'
        : 'na';
  const paidAt = live?.capturedAt ?? live?.createdAt;

  /* ---------------------------------------------------------------- the admit card */
  const cardState: CardState = card === undefined ? 'unknown' : card.state === 'READY' ? 'ready' : card.state === 'QUEUED' ? 'queued' : card.state === 'GENERATING' ? 'generating' : card.state === 'REPLACED' ? 'replaced' : 'none';

  /* ---------------------------------------------------------------- the examination */
  const shifts = (exam?.shifts ?? []).filter((s) => s.date);
  const first = shifts.length ? Math.min(...shifts.map(shiftStartMs)) : null;
  const last = shifts.length ? Math.max(...shifts.map(shiftEndMs)) : null;
  const startRef = own ? shiftStartMs(own) : first;
  const endRef = own ? shiftEndMs(own) : last;
  const examState: ExamState = startRef === null ? 'unknown' : now < startRef ? 'before' : endRef !== null && now <= endRef ? 'during' : 'after';
  const examOver = last !== null && now > last;

  /* ---------------------------------------------------------------- the answer key */
  const kwin = objectionWindow(keys, now);
  const latestKey = latestOf(keys);
  const mine: ObjSummary = summariseObjections(objs);
  const deadline = kwin.deadlineMs;

  /* ---------------------------------------------------------------- the result */
  // results cannot be out before the examination has begun: if the service says so, the page does not repeat it as news
  const resultLive = gate?.state === 'LIVE' && examState !== 'before';
  const publishMs = ms(gate?.publishAt);

  const centreName = card?.centre?.name;
  const shiftText = own ? `${own.label}, ${fmtDay(istMs(own.date, own.startTime))}, ${own.startTime} IST` : '';
  const cardReason = (r?: string): string => (r === 'PHOTO_UPDATED' ? 'your photograph was updated' : r === 'SEAT_CHANGED' ? 'your seat or centre changed' : r === 'WITHDRAWN' ? 'the application was withdrawn' : 'a newer card exists');

  /* ================================================================ tasks */
  const tasks: Task[] = [];

  {
    let tone: TaskTone;
    let reason: string;
    if (appState === 'unknown') [tone, reason] = ['wait', 'We could not read your application just now.'];
    else if (appState === 'withdrawn') [tone, reason] = ['closed', `Withdrawn ${fmtWhen(app?.withdrawnAt)}. Your seat was released and any admit card cancelled.`];
    else if (appState === 'submitted' || appState === 'complete') [tone, reason] = ['done', `Submitted ${fmtWhen(app?.submittedAt)}. Roll number ${roll}.`];
    else if (win === 'CLOSED') [tone, reason] = ['closed', appState === 'draft' ? `The window closed ${fmtWhen(closes)} and this draft was not submitted.` : `Applications closed ${fmtWhen(closes)}. No application was submitted.`];
    else if (win === 'NOT_OPEN') [tone, reason] = ['wait', `Applications open ${fmtWhen(opens)}.`];
    else if (appState === 'draft') [tone, reason] = ['doing', `${filled} of ${SECTION_COUNT} sections filled in. Applications close ${fmtWhen(closes)}.`];
    else [tone, reason] = ['todo', closes ? `Applications close ${fmtWhen(closes)}, ${leftText(closes - now)} from now.` : 'Applications are open.'];
    tasks.push({ id: 'application', label: 'Complete your application', to: '/portal/application', tone, reason });
  }
  {
    let tone: TaskTone;
    let reason: string;
    if (appState === 'withdrawn') [tone, reason] = ['closed', 'No fee is due: the application was withdrawn.'];
    else if (appState !== 'submitted' && appState !== 'complete') [tone, reason] = ['wait', 'You can pay after you submit your application.'];
    else if (fee === 'paid') [tone, reason] = ['done', `${fmtInr(live?.capturedAmountPaise ?? live?.amountPaise ?? feeAmount)} paid ${fmtWhen(paidAt)}.`];
    else if (fee === 'waived') [tone, reason] = ['done', 'Fee waived. There is nothing to pay.'];
    else if (fee === 'pending') [tone, reason] = ['doing', 'Payment pending verification. Do not pay again.'];
    else if (fee === 'disputed') [tone, reason] = ['doing', 'Under review by the Board’s finance desk. Do not pay again.'];
    else if (fee === 'atbank') [tone, reason] = ['doing', `A payment of ${fmtInr(live?.amountPaise ?? feeAmount)} is open at the bank and not confirmed yet. If you have paid, it is confirmed by itself.`];
    else if (fee === 'unknown') [tone, reason] = ['wait', 'We could not read your payments just now.'];
    else [tone, reason] = ['todo', `${fmtInr(feeAmount)} is due. Your application is complete only when it is paid.`];
    tasks.push({ id: 'fee', label: 'Pay the examination fee', to: '/portal/fee', tone, reason });
  }
  {
    let tone: TaskTone;
    let reason: string;
    if (appState === 'withdrawn') [tone, reason] = ['closed', 'Cancelled with the application.'];
    else if (appState !== 'complete') [tone, reason] = ['wait', 'Issued after your application is complete and a seat is allotted.'];
    else if (cardState === 'unknown') [tone, reason] = ['wait', 'We could not read your admit card status just now.'];
    else if (cardState === 'none') [tone, reason] = ['wait', win === 'CLOSED' ? 'Seats are being allotted. Your card is generated next.' : `Seats are allotted after applications close, ${fmtWhen(closes)}.`];
    else if (cardState === 'queued' || cardState === 'generating') {
      const p = card?.position;
      [tone, reason] = ['doing', p ? `${cardState === 'generating' ? 'Being generated' : `${ordinalPlace(p.ordinal)} in the queue`}; ${fmtEta(p.etaSeconds)}.` : 'Being prepared.'];
    } else if (cardState === 'replaced') [tone, reason] = ['doing', `Being replaced because ${cardReason(card?.reason)}. Do not use the old card.`];
    else if (examState === 'after') [tone, reason] = ['done', `Version ${card?.version ?? 1} was issued${card?.issuedAt ? ` ${fmtWhen(card.issuedAt)}` : ''}.`];
    else [tone, reason] = ['todo', `Ready. Download and print it before the examination${own ? ` (${own.label}, seat ${card?.seatNo ?? '—'})` : ''}.`];
    tasks.push({ id: 'card', label: 'Get your admit card', to: '/portal/admit-card', tone, reason });
  }
  {
    let tone: TaskTone;
    let reason: string;
    if (appState === 'withdrawn') [tone, reason] = ['closed', 'Cancelled with the application.'];
    else if (cardState !== 'ready' && !(appState === 'complete' && examOver)) [tone, reason] = ['wait', 'Your date, time and centre are printed on your admit card.'];
    else if (cardState !== 'ready') [tone, reason] = ['closed', 'The examination was held and no admit card was issued to you. Call the helpline if this is wrong.'];
    else if (examState === 'before') [tone, reason] = ['todo', own ? `${shiftText}${centreName ? `, ${centreName}` : ''}.` : 'The date is on your admit card.'];
    else if (examState === 'during') [tone, reason] = ['doing', own ? `Your shift runs until ${own.endTime} IST.` : 'The examination is under way.'];
    else [tone, reason] = ['done', own ? `Held ${fmtDay(istMs(own.date, own.startTime))}.` : 'The examination has been held.'];
    tasks.push({ id: 'exam', label: 'Sit the examination', to: '/portal/admit-card', tone, reason });
  }
  {
    let tone: TaskTone;
    let reason: string;
    const dl = deadline ? fmtWhen(deadline) : '';
    if (appState === 'withdrawn') [tone, reason] = ['closed', 'Cancelled with the application.'];
    else if (appState !== 'complete' || !examOver) [tone, reason] = ['wait', 'The provisional key is published after the examination.'];
    else if (kwin.state === 'none') [tone, reason] = ['wait', 'The Board has not published the provisional key yet.'];
    else if (kwin.state === 'open') {
      if (mine.awaiting) [tone, reason] = ['doing', `${plural(mine.awaiting, 'objection')} saved, ${fmtInr(mine.awaiting * objFee)} to pay${dl ? ` before ${dl}` : ''}.`];
      else if (mine.total) [tone, reason] = ['doing', `${plural(mine.total, 'objection')} ${mine.total === 1 ? 'is' : 'are'} with the Board. Objections close ${dl || 'when the key is final'}.`];
      else [tone, reason] = ['todo', `Objections are open${dl ? ` until ${dl}` : ''}. ${fmtInr(objFee)} per question, refunded if upheld.`];
    } else if (kwin.state === 'closed') {
      if (mine.filed) [tone, reason] = ['doing', `${plural(mine.filed, 'filed objection')} ${mine.filed === 1 ? 'is' : 'are'} with the Board; decisions come with the revised key.`];
      else if (mine.awaiting) [tone, reason] = ['closed', `The window closed with ${plural(mine.awaiting, 'saved objection')} unpaid, so ${mine.awaiting === 1 ? 'it was' : 'they were'} not filed.`];
      else [tone, reason] = ['done', `The window closed ${dl}. ${mine.total ? decisionLine(mine) : 'You filed no objections.'}`];
    } else [tone, reason] = ['done', `Key version ${latestKey?.version ?? ''} is final. ${mine.total ? decisionLine(mine) : 'You filed no objections.'}`];
    tasks.push({ id: 'key', label: 'Answer key and objections', to: '/portal/answer-key', tone, reason });
  }
  {
    let tone: TaskTone;
    let reason: string;
    if (appState === 'withdrawn') [tone, reason] = ['closed', 'There is no result for a withdrawn application.'];
    else if (resultLive && appState !== 'complete') [tone, reason] = ['closed', `The Board published the results ${fmtWhen(gate?.publishedAt ?? publishMs)}. Only complete applications were scored, so there is no result for yours.`];
    else if (resultLive) [tone, reason] = ['todo', `Published ${fmtWhen(gate?.publishedAt ?? publishMs)}. Open it to see your marks and rank.`];
    else if (gate?.state === 'ANNOUNCED' && publishMs) [tone, reason] = ['wait', publishMs > now ? `Published ${fmtWhen(publishMs)}, ${leftText(publishMs - now)} from now.` : 'Due to be published now.'];
    else [tone, reason] = ['wait', 'The Board has not announced the result date yet.'];
    tasks.push({ id: 'result', label: 'Result', to: '/portal/result', tone, reason });
  }
  const completed = tasks.filter((t) => t.tone === 'done').length;

  /* ================================================================ the next step */
  const left = (t: number | null): string | null => (t !== null && t > now && t - now <= SOON ? `Closes in ${leftText(t - now)}` : null);
  let next: NextStep;
  if (appState === 'unknown') {
    next = { tag: 'Status unavailable', tone: 'wait', heading: 'We could not read your application', body: ['The application service did not answer, so nothing on this page about your application is up to date. Nothing has been changed.'], action: null, deadline: null };
  } else if (appState === 'withdrawn') {
    next = {
      tag: 'Withdrawn',
      tone: 'todo',
      heading: 'Your application was withdrawn',
      body: [`You withdrew it ${fmtWhen(app?.withdrawnAt)}. Your seat was released and any admit card was cancelled, so you cannot sit this examination.`, 'If you withdrew by mistake, call the helpline.'],
      action: { to: '/portal/application', label: 'View application' },
      deadline: null,
    };
  } else if (resultLive && appState === 'complete') {
    next = {
      tag: 'Result published',
      tone: 'done',
      heading: 'Your result is published',
      body: [`The Board published the results ${fmtWhen(gate?.publishedAt ?? publishMs)}. Open yours to see your marks, your rank and, if your marks were revised, exactly what changed.`],
      action: { to: '/portal/result', label: 'View your result' },
      deadline: null,
    };
  } else if (appState === 'none' || appState === 'draft') {
    if (win === 'CLOSED') {
      next = {
        tag: 'Window closed',
        tone: 'bad',
        heading: 'The application window has closed',
        body: [`Applications closed ${fmtWhen(closes)}. ${appState === 'draft' ? 'Your draft was not submitted, so it cannot be submitted now.' : 'No application was submitted from this account.'} The Board cannot accept applications after the window closes.`, 'If you think this is wrong, call the helpline.'],
        action: appState === 'draft' ? { to: '/portal/application', label: 'View your draft' } : null,
        deadline: null,
      };
    } else if (win === 'NOT_OPEN') {
      next = {
        tag: 'Not open yet',
        tone: 'wait',
        heading: `Applications open ${fmtWhen(opens)}`,
        body: ['You can fill in a draft before then; it is saved on the Board’s server. Keep your photograph ready: PNG or JPEG, up to 1 MB.'],
        action: { to: '/portal/application', label: appState === 'draft' ? 'Continue your draft' : 'Start a draft' },
        deadline: null,
      };
    } else {
      next = {
        tag: appState === 'draft' ? 'In progress' : 'Not started',
        tone: appState === 'draft' ? 'doing' : 'todo',
        heading: 'Complete your application',
        body: [
          appState === 'draft' ? `${filled} of ${SECTION_COUNT} sections are filled in.${closes ? ` Applications close ${fmtWhen(closes)}, ${leftText(closes - now)} from now.` : ''}` : closes ? `Applications close ${fmtWhen(closes)}, ${leftText(closes - now)} from now.` : 'Applications are open.',
          appState === 'draft' ? 'Your draft is saved, so nothing is lost if you stop.' : 'You will need a photograph (PNG or JPEG, up to 1 MB), your category, up to three districts and the posts you want, in order.',
        ],
        action: { to: '/portal/application', label: appState === 'draft' ? 'Continue application' : 'Start application' },
        deadline: left(closes),
      };
    }
  } else if (appState === 'submitted') {
    const amt = fmtInr(live?.amountPaise ?? feeAmount);
    if (fee === 'pending') {
      next = { tag: 'Payment being checked', tone: 'warn', heading: 'Your payment is being confirmed: do not pay again', body: ['The bank has not yet confirmed your payment to the Board. This page and the fee page update by themselves.'], action: { to: '/portal/fee', label: 'See payment status' }, deadline: null };
    } else if (fee === 'disputed') {
      next = { tag: 'Payment under review', tone: 'warn', heading: 'Your payment is under review: do not pay again', body: ['The bank’s message and the Board’s own check of your payment disagree. A finance officer decides, and you are told by message.'], action: { to: '/portal/fee', label: 'See payment status' }, deadline: null };
    } else if (fee === 'atbank') {
      next = { tag: 'Payment not confirmed', tone: 'warn', heading: 'Your payment is not confirmed yet', body: [`A payment of ${amt} was started ${fmtWhen(live?.createdAt)} and the bank has not confirmed it. If you have paid, it is confirmed by itself and this page updates. If you have not, continue at the bank to finish.`], action: { to: '/portal/fee', label: 'Go to the fee page' }, deadline: left(closes) };
    } else if (fee === 'unknown') {
      next = { tag: 'Fee status unavailable', tone: 'wait', heading: 'We could not check your payment', body: ['The payments service did not answer. If you have already paid, do not pay again. Try again in a minute.'], action: { to: '/portal/fee', label: 'Open the fee page' }, deadline: null };
    } else {
      next = {
        tag: 'Fee due',
        tone: 'doing',
        heading: `Pay the examination fee of ${fmtInr(feeAmount)}`,
        body: [`Your application is submitted and your roll number is ${roll}. It is complete only when the fee is paid or waived, and only complete applications are allotted a seat.`, closes && closes > now ? `Applications close ${fmtWhen(closes)}.` : 'You are taken to the bank’s payment page and brought back here.'],
        action: { to: '/portal/fee', label: `Pay ${fmtInr(feeAmount)}` },
        deadline: left(closes),
      };
    }
  } else if (cardState === 'none' || cardState === 'unknown') {
    next = {
      tag: 'Application complete',
      tone: 'done',
      heading: 'Wait for your admit card',
      body: [`Your application is complete${fee === 'waived' ? ' (fee waived)' : ''}. ${win === 'CLOSED' ? 'Seats are being allotted.' : `Seats are allotted after applications close, ${fmtWhen(closes)}.`} Your admit card is generated next, and you are told by SMS when it is ready.`, 'There is nothing to do until then.'],
      action: null,
      deadline: null,
    };
  } else if (cardState === 'queued' || cardState === 'generating') {
    const p = card?.position;
    next = {
      tag: 'Admit card being prepared',
      tone: 'doing',
      heading: 'Your admit card is being prepared',
      body: [p ? (cardState === 'generating' ? `Your card is being generated: ${fmtEta(p.etaSeconds)}.` : `Your admit card is ${ordinalPlace(p.ordinal)} in the queue; ${fmtEta(p.etaSeconds)}.`) : 'Your card is being prepared.', 'This page updates by itself, and you are told by SMS when it is ready.'],
      action: { to: '/portal/admit-card', label: 'Track your admit card' },
      deadline: null,
    };
  } else if (cardState === 'replaced') {
    next = { tag: 'Admit card being replaced', tone: 'warn', heading: 'Your admit card is being replaced: do not use the old one', body: [`Your previous card is no longer valid because ${cardReason(card?.reason)}. A new card is being generated.`], action: { to: '/portal/admit-card', label: 'Open your admit card' }, deadline: null };
  } else if (examState === 'before') {
    next = {
      tag: 'Admit card ready',
      tone: 'done',
      heading: 'Download and print your admit card',
      body: [own ? `Your examination is ${shiftText}${centreName ? `, at ${centreName}` : ''}.` : 'Your examination date, time and centre are on your admit card.', 'Carry the printed card and a photo ID.'],
      action: { to: '/portal/admit-card', label: 'Open your admit card' },
      deadline: null,
    };
  } else if (examState === 'during') {
    next = { tag: 'Examination in progress', tone: 'doing', heading: 'Your examination is under way', body: [own ? `Your shift runs until ${own.endTime} IST.` : 'The examination is under way.'], action: { to: '/portal/admit-card', label: 'View your admit card' }, deadline: null };
  } else if (kwin.state === 'none') {
    next = {
      tag: 'Examination held',
      tone: 'done',
      heading: 'Wait for the provisional answer key',
      body: ['The Board publishes a provisional key after the examination. When it does, you can compare it with your answers and object to any answer you believe is wrong.'],
      action: { to: '/portal/answer-key', label: 'Read how objections work' },
      deadline: null,
    };
  } else if (kwin.state === 'open') {
    const dl = deadline ? fmtWhen(deadline) : 'the key is final';
    if (mine.awaiting) {
      next = { tag: 'Payment due', tone: 'warn', heading: `Pay ${fmtInr(mine.awaiting * objFee)} to file your ${plural(mine.awaiting, 'saved objection')}`, body: [`They are not filed until the fee is paid. Objections close ${dl}.`], action: { to: '/portal/answer-key', label: 'Pay and file' }, deadline: deadline && deadline - now <= SOON ? `Closes in ${leftText(deadline - now)}` : null };
    } else if (mine.total) {
      next = { tag: 'Objections filed', tone: 'doing', heading: `Your ${plural(mine.total, 'objection')} ${mine.total === 1 ? 'is' : 'are'} with the Board`, body: [`The Board decides them when it publishes the revised key. You can still contest other questions until ${dl}.`], action: { to: '/portal/answer-key', label: 'View your objections' }, deadline: deadline && deadline - now <= SOON ? `Closes in ${leftText(deadline - now)}` : null };
    } else {
      next = {
        tag: 'Answer key open',
        tone: 'doing',
        heading: 'Check the provisional answer key',
        body: [deadline ? `Objections close ${fmtWhen(deadline)}, ${leftText(deadline - now)} from now.` : 'Objections stay open until the key is final.', `The fee is ${fmtInr(objFee)} per question and is refunded if the Board upholds the objection.`],
        action: { to: '/portal/answer-key', label: 'View the answer key' },
        deadline: deadline && deadline - now <= SOON ? `Closes in ${leftText(deadline - now)}` : null,
      };
    }
  } else if (kwin.state === 'closed') {
    next = {
      tag: 'Objections closed',
      tone: 'todo',
      heading: 'The Board is reviewing objections',
      body: [mine.total ? `You objected to ${plural(mine.total, 'question')}. ${mine.filed ? 'The Board decides them when it publishes the revised key.' : decisionLine(mine)}` : 'You filed no objections.', 'When the Board publishes a revised or final key, your marks are worked out against it.'],
      action: { to: '/portal/answer-key', label: 'View the answer key' },
      deadline: null,
    };
  } else {
    next = {
      tag: 'Answer key final',
      tone: 'done',
      heading: 'Waiting for the result',
      body: [gate?.state === 'ANNOUNCED' && publishMs ? `Results are published ${fmtWhen(publishMs)}.` : 'The Board has not announced the result date yet.', 'Your marks are worked out against the final key and then normalised across shifts.'],
      action: { to: '/portal/answer-key', label: 'View the answer key' },
      deadline: null,
    };
  }

  /* ================================================================ the status table */
  const status: StatusRowData[] = [];
  {
    let row: StatusRowData;
    if (resultLive) row = { label: 'The examination', tag: 'Results published', tone: 'done', means: 'The Board has published the results for this examination.', next: 'Candidates can look up their result and, if marks were revised, see what changed.', action: { to: '/portal/result', label: 'View your result' } };
    else if (examOver && kwin.state === 'open') row = { label: 'The examination', tag: 'Answer key open', tone: 'doing', means: `The Board has published the provisional answer key. Candidates may object${deadline ? ` until ${fmtWhen(deadline)}` : ''}.`, next: `Check the key for your own paper. An objection costs ${fmtInr(objFee)} a question and is refunded if upheld.`, action: { to: '/portal/answer-key', label: 'View the answer key' } };
    else if (examOver && kwin.state === 'closed') row = { label: 'The examination', tag: 'Objections closed', tone: 'todo', means: 'The window for objections has closed. The Board decides them and publishes a revised or final key.', next: 'Nothing to do. Results follow once the key is final.', action: null };
    else if (examOver && kwin.state === 'final') row = { label: 'The examination', tag: 'Answer key final', tone: 'done', means: 'The key will not change. Marks are worked out against it and normalised across shifts.', next: publishMs && publishMs > now ? `Wait for the result, ${fmtWhen(publishMs)}.` : 'Wait for the result date.', action: null };
    else if (examOver) row = { label: 'The examination', tag: 'Examination held', tone: 'done', means: 'The examination has been held. The provisional answer key is published afterwards.', next: 'Nothing to do yet.', action: null };
    else if (examState === 'during' || (first !== null && last !== null && now >= first && now <= last)) row = { label: 'The examination', tag: 'In progress', tone: 'doing', means: 'The examination is being held, shift by shift.', next: 'Report to your centre for your own shift, with your admit card and a photo ID.', action: null };
    else if (win === 'CLOSED') row = { label: 'The examination', tag: 'Seats and admit cards', tone: 'doing', means: `Applications closed ${fmtWhen(closes)}. The Board allots seats to complete applications and then generates admit cards.`, next: 'If your application is complete, watch for your admit card; you are told by SMS.', action: null };
    else if (win === 'OPEN') row = { label: 'The examination', tag: 'Applications open', tone: 'doing', means: `Applications are open${closes ? ` until ${fmtWhen(closes)}` : ''}.`, next: 'Submit your application and pay the fee before then.', action: { to: '/portal/application', label: 'Open your application' } };
    else row = { label: 'The examination', tag: 'Not open yet', tone: 'wait', means: `Applications open ${fmtWhen(opens)}.`, next: 'You can fill in a draft before then.', action: { to: '/portal/application', label: 'Open your application' } };
    status.push(row);
  }
  status.push({ label: 'Your application', tag: next.tag, tone: next.tone, means: next.body[0] ?? next.heading, next: next.action ? next.heading : 'Nothing to do yet.', action: next.action });
  if (mine.total > 0) {
    status.push({
      label: 'Your objections',
      tag: mine.awaiting ? 'Payment due' : mine.filed ? 'Filed' : 'Decided',
      tone: mine.awaiting ? 'warn' : mine.filed ? 'doing' : 'done',
      means: [mine.awaiting ? `${plural(mine.awaiting, 'objection')} saved but not paid` : '', mine.filed ? `${plural(mine.filed, 'objection')} filed, not decided yet` : '', mine.upheld ? `${plural(mine.upheld, 'objection')} upheld` : '', mine.rejected ? `${plural(mine.rejected, 'objection')} rejected` : ''].filter(Boolean).join('; ') + '.',
      next: mine.awaiting ? 'Pay to file them before the window closes.' : mine.filed ? 'Wait for the revised key.' : 'Refunds for upheld objections are listed on the answer key page.',
      action: { to: '/portal/answer-key', label: 'View your objections' },
    });
  }

  /* ================================================================ the dates */
  const dates: DateRow[] = [];
  if (opens) dates.push({ id: 'opens', label: 'Applications open', when: fmtWhen(opens), state: now >= opens ? 'done' : '' });
  if (closes) dates.push({ id: 'closes', label: 'Last date to apply and pay the fee', when: fmtWhen(closes), state: now >= closes ? 'done' : '' });
  dates.push({ id: 'card', label: 'Your admit card', when: card?.issuedAt && cardState === 'ready' ? `Issued ${fmtWhen(card.issuedAt)}` : 'Issued after seats are allotted; you are told by SMS', state: cardState === 'ready' ? 'done' : '' });
  for (const s of own ? [own] : shifts) {
    const a = shiftStartMs(s);
    const b = shiftEndMs(s);
    dates.push({ id: `shift-${s.id}`, label: own ? `Your examination, ${s.label}` : `Examination, ${s.label}`, when: `${fmtDay(a)}, ${s.startTime}–${s.endTime} IST`, state: now > b ? 'done' : '' });
  }
  dates.push({
    id: 'key',
    label: kwin.state === 'none' ? 'Provisional answer key' : 'Objections to the answer key close',
    when: kwin.state === 'none' ? 'Published after the examination' : kwin.state === 'final' ? `Closed: key version ${latestKey?.version ?? ''} is final` : deadline ? fmtWhen(deadline) : 'When the key is final',
    state: kwin.state === 'closed' || kwin.state === 'final' ? 'done' : '',
  });
  dates.push({ id: 'result', label: 'Result', when: resultLive ? `Published ${fmtWhen(gate?.publishedAt ?? publishMs)}` : publishMs ? fmtWhen(publishMs) : 'To be announced', state: resultLive ? 'done' : '' });
  // "you are here": the first date still ahead
  const ahead = dates.find((d) => d.state === '');
  if (ahead) ahead.state = 'now';

  /* ================================================================ what happens next */
  const days = [...new Set(shifts.map((s) => s.date))].sort();
  const examDates = days.length ? (days.length === 1 ? fmtDay(istMs(days[0]!, '00:00')) : `${fmtDayShort(istMs(days[0]!, '00:00'))} to ${fmtDay(istMs(days.at(-1)!, '00:00'))}`) : 'on the dates in the notification';
  const all: Stage[] = [
    { title: 'Seats are allotted', body: `Complete applications are placed after applications close${closes ? ` (${fmtWhen(closes)})` : ''}: every first preference before any second, then by the time you submitted. Ground-floor and scribe requests are placed first.` },
    { title: 'Your admit card is issued', body: 'Cards are generated in a queue and you are told by SMS when yours is ready. If your seat or photograph changes, a new card replaces the old one and the old one stops verifying at once.' },
    { title: 'The examination', body: `${examDates}. Carry the printed admit card and a photo ID.` },
    { title: 'The answer key and objections', body: `Your answer sheet is scanned. The Board publishes a provisional key and you may object to any answer, ${fmtInr(objFee)} a question, refunded if upheld. A revised key can change marks for everyone who sat that paper.` },
    { title: 'The result', body: `${publishMs ? `Published ${fmtWhen(publishMs)}.` : 'Published on a date the Board announces.'} Everyone sees results at the same minute. If the Board later corrects the key or the normalisation, a revised result is published and you are told by message.` },
  ];
  // the first stage still to come
  const start =
    resultLive && appState === 'complete'
      ? -1
      : appState !== 'complete'
        ? 0
        : cardState === 'none' || cardState === 'unknown'
          ? 0
          : cardState !== 'ready'
            ? 1
            : examState === 'before'
              ? 2
              : examState === 'during'
                ? 3
                : kwin.state === 'final'
                  ? 4
                  : 3;
  const stages: Stage[] =
    start < 0
      ? [{ title: 'If your marks are revised', body: 'The Board can publish a revised result if it corrects the key or the normalisation. You are told by message, and the result page shows which questions moved your marks and by how much.' }]
      : all.slice(start, start + 3);

  return { next, tasks, completed, status, dates, stages };
}

function ordinalPlace(n: number): string {
  const v = n % 100;
  const suf = v >= 11 && v <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${fmtCount(n)}${suf}`;
}

/** "1 upheld, 1 rejected" */
function decisionLine(m: ObjSummary): string {
  const parts = [m.upheld ? `${m.upheld} upheld` : '', m.rejected ? `${m.rejected} rejected` : ''].filter(Boolean);
  return parts.length ? `Your objections: ${parts.join(', ')}.` : '';
}
