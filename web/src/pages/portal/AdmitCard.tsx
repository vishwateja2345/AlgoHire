/* /portal/admit-card: every state of the admit card, from "not released" to a printable, verifiable card.

   The status comes from the lookup read model (useMyCard); it is polled every 2.5 s while a card is queued, being made or being replaced,
   and every 10 s while one is ready, so a card the Board replaces turns into "replaced" and then into the new card without a reload.
   The old card's QR is checked live against the public verify endpoint, so "the old card is no longer valid" is shown, not just stated.
   The card itself (admit-sheet.tsx) is the PDF, drawn zone for zone; this file is the calm page around it. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { apiBlob } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtEta, fmtHms, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle, useStored } from '../../lib/hooks';
import { useMyApplication, useMyCard } from '../../lib/portal';
import type { AppDoc, CardStatus } from '../../lib/portal';
import { districtName } from '../../lib/reference';
import { saveBlob } from '../../lib/download';
import { Alert, Btn, CopyButton, ErrorNote, LinkBtn, Skeleton } from '../../ui/comp';
import { BOARD, HELPLINE, PageHead } from '../../ui/shell';
import { buildIcs, categoryText, fmtDate, fmtDay, mapsUrl, reasonText, timesOf, tokenFromEtag, verifyPage, verifyUrl, versionsFromTimeline } from './admit-helpers';
import type { CardVersion, TimelineEntry } from './admit-helpers';
import { CardQrButton } from './admit-qr';
import { FitSheet, PrintCopy } from './admit-sheet';
import type { SheetData } from './admit-sheet';
import { HOURS, Live, ServerError, StatusTable, StatusTag, fmtWhen, istMs, resolveShift, useExamClock, useMyPhoto } from './kit';
import './admit.css';

interface Verify {
  valid: boolean;
  status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN' | string;
  cardVersion?: number;
  invalidatedAt?: string;
  reason?: string;
}
interface Remembered {
  version: number;
  token?: string;
  centre?: CardStatus['centre'];
  shift?: CardStatus['shift'];
  seatNo?: number;
  issuedAt?: string;
}

/* ------------------------------------------------------------------ what the QR carries */

/** The QR token: the status carries it when the lookup service provides it; otherwise it is the ETag of the PDF download. */
function useCardToken(card: CardStatus | undefined): { token: string | null; loading: boolean; error: unknown; retry: () => void } {
  const ex = useExamPath();
  const ready = card?.state === 'READY';
  const version = card?.version;
  const given = card?.token;
  const path = card?.downloadUrl ?? ex('/cards/me/download');
  const key = ready && path && !given ? `${path}#${version ?? ''}` : null;
  const [s, set] = useState<{ key: string; token: string; error: null } | { key: string; token: null; error: unknown } | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!key || !path) return;
    const controller = new AbortController();
    apiBlob(path, { signal: controller.signal, headers: { 'Cache-Control': 'no-cache' } })
      .then(({ headers }) => {
        if (controller.signal.aborted) return;
        const downloadedVersion = headers?.get('x-card-version');
        const token = tokenFromEtag(headers?.get('etag'));
        if (version !== undefined && downloadedVersion && Number(downloadedVersion) !== version) {
          throw new Error('The admit card has changed. Check again for the latest version.');
        }
        if (!token) throw new Error('The download did not include a verification code.');
        set({ key, token, error: null });
      })
      .catch((error) => { if (!controller.signal.aborted) set({ key, token: null, error }); });
    return () => controller.abort();
  }, [key, path, version, again]);
  const current = s?.key === key ? s : null;
  return {
    token: ready ? given ?? current?.token ?? null : null,
    loading: Boolean(key && !current),
    error: current?.error ?? null,
    retry: () => { set(null); setAgain((n) => n + 1); },
  };
}

/** The last cards this tab saw, by version, so that a replaced card can still be checked (its token is not in the status any more). Kept per candidate and per tab only. */
function useRemembered(examId: string | undefined, roll: string | null | undefined, card: CardStatus | undefined, token: string | null): Record<number, Remembered> {
  const key = `ph.cards.${examId ?? ''}.${roll ?? ''}`;
  const read = (): Record<number, Remembered> => {
    if (!roll) return {};
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? '{}') as Record<number, Remembered>;
    } catch {
      return {};
    }
  };
  const [mem, setMem] = useState(read);
  useEffect(() => {
    setMem(read());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    if (!roll || card?.state !== 'READY' || !card.version || !token) return;
    const next = { ...read(), [card.version]: { version: card.version, token, centre: card.centre, shift: card.shift, seatNo: card.seatNo, issuedAt: card.issuedAt } };
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* private mode */
    }
    setMem(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card?.state, card?.version, token, roll]);
  return mem;
}

/* ------------------------------------------------------------------ page */
export default function AdmitCard() {
  useDocTitle('Admit card');
  const ex = useExamPath();
  const { exam } = useExam();
  const card = useMyCard({ readyPollMs: 10_000 });
  const app = useMyApplication();
  const s = card.data;

  const head = (
    <PageHead
      title="Admit card"
      crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Admit card' }]}
      lede={exam?.name ? `Your admit card for the ${exam.name}.` : undefined}
    />
  );

  const histPath = s?.state === 'READY' || s?.state === 'REPLACED' ? ex('/timeline/me') : null;
  const tl = useApi<{ entries: TimelineEntry[] }>(histPath, { pollMs: 12_000 });
  const versions = useMemo(() => versionsFromTimeline(tl.data?.entries), [tl.data]);
  // a new card or a replaced one is news: do not wait for the next poll to list it
  const seen = useRef('');
  useEffect(() => {
    const k = `${s?.state}:${s?.version}`;
    if (seen.current && seen.current !== k && histPath) void tl.reload();
    seen.current = k;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s?.state, s?.version]);
  const tok = useCardToken(s);
  const mem = useRemembered(exam?.id, app.data?.rollNo, s, tok.token);

  if (s === undefined) {
    return (
      <div className="admit-page">
        {head}
        <div className="ad-body">{card.error ? <ErrorNote error={card.error} onRetry={() => void card.reload()} title="We could not load your admit card status" /> : <Skeleton lines={6} h={20} />}</div>
      </div>
    );
  }

  const known = ['NOT_RELEASED', 'QUEUED', 'GENERATING', 'REPLACED', 'READY'].includes(s.state);
  return (
    <div className="admit-page">
      {head}
      <div className="ad-body">
        {card.error ? (
          <Alert tone="warn" icon="wifi">
            Showing the last status we received; we are reconnecting. This page updates by itself.
          </Alert>
        ) : null}
        {s.state === 'NOT_RELEASED' ? <NotReleased s={s} app={app.data} /> : null}
        {s.state === 'QUEUED' || s.state === 'GENERATING' ? <Making s={s} at={card.updatedAt} /> : null}
        {s.state === 'REPLACED' ? <Replaced s={s} versions={versions} mem={mem} /> : null}
        {s.state === 'READY' ? <Ready s={s} tok={tok} versions={versions} mem={mem} /> : null}
        {!known ? (
          <Alert tone="warn" title="We could not read the status of your admit card">
            {s.message ?? 'Try again in a few minutes.'} If it stays like this, call the helpline on {HELPLINE} ({HOURS}).
          </Alert>
        ) : null}
        {s.state !== 'READY' ? (
          <p className="muted small no-print">
            Questions about your admit card? Call the helpline on <a href={`tel:${HELPLINE.replace(/-/g, '')}`}>{HELPLINE}</a> ({HOURS}).
          </p>
        ) : null}
      </div>
      <Live text={s.state === 'READY' ? `Your admit card, version ${s.version}, is ready.` : s.state === 'REPLACED' ? 'Your admit card was replaced. A new card is being generated.' : ''} />
    </div>
  );
}

/* ------------------------------------------------------------------ not released */
function NotReleased({ s, app }: { s: CardStatus; app?: AppDoc | null }) {
  const clock = useExamClock();
  const { exam } = useExam();
  const appStatus = app?.status;
  const closes = app?.window?.closesAt ?? exam?.applicationClosesAt;
  const closed = app?.window ? app.window.state === 'CLOSED' || (closes ? Date.parse(closes) <= clock : false) : closes ? Date.parse(closes) <= clock : false;
  const withdrawn = s.reason === 'APPLICATION_WITHDRAWN' || appStatus === 'WITHDRAWN';
  const complete = appStatus === 'COMPLETE';
  const what = withdrawn
    ? { tag: <StatusTag tone="bad">Cancelled</StatusTag>, means: 'Your application was withdrawn, so no admit card is issued for it.', next: <>If this is a mistake, call the helpline: {HELPLINE}.</> }
    : !appStatus || appStatus === 'DRAFT'
      ? { tag: <StatusTag tone="wait">Cannot start yet</StatusTag>, means: 'Admit cards are made only for candidates who have submitted their application and paid or been waived the fee.', next: <LinkBtn to="/portal/application" size="sm" iconRight="arrow-right">Go to your application</LinkBtn> }
      : !complete
        ? { tag: <StatusTag tone="wait">Cannot start yet</StatusTag>, means: 'Your application is submitted but not complete: the fee is still due. Only complete applications are allotted a seat.', next: <LinkBtn to="/portal/fee" size="sm" iconRight="arrow-right">Pay the fee</LinkBtn> }
        : {
            tag: <StatusTag tone="todo">Not released</StatusTag>,
            means: closed
              ? 'Applications have closed. The Board issues admit cards after assigning seats.'
              : <>The Board assigns seats and issues admit cards after applications close{closes ? <> on <time dateTime={closes}>{fmtWhen(closes)}</time></> : null}.</>,
            next: 'Check this page for updates. It will show your place in the queue when card generation starts.',
          };
  return (
    <>
      <StatusTable caption="Your admit card status" rows={[{ label: 'Your admit card', tag: what.tag, means: what.means, next: what.next }]} />
      {!withdrawn ? <p className="muted">Your admit card will show your photograph, centre, shift, reporting time and seat, and a QR code that anyone can scan to check it. If your seat or photograph changes, a new card replaces it and the old one stops verifying.</p> : null}
    </>
  );
}

/* ------------------------------------------------------------------ queued / generating */
function Making({ s, at }: { s: CardStatus; at: number | null }) {
  const p = s.position;
  const finishing = s.state === 'GENERATING' && (p?.aheadOfYou ?? 1) === 0;
  const spoken = p ? `${fmtCount(p.aheadOfYou)} ahead of you, ${fmtEta(p.etaSeconds)}` : 'Your admit card is being prepared';
  // announce at most every 15 seconds, so a screen reader is not interrupted by every poll
  const [announced, setAnnounced] = useState(spoken);
  const last = useRef(0);
  useEffect(() => {
    const now = Date.now();
    if (now - last.current > 15_000) {
      last.current = now;
      setAnnounced(spoken);
    }
  }, [spoken]);
  return (
    <>
      <section className="ad-making" aria-labelledby="ad-mk-h">
        <h2 id="ad-mk-h">{finishing ? 'Your admit card is being finished' : 'Your admit card is being generated'}</h2>
        {p ? (
          <p>
            {finishing ? (
              'Yours is next: it should be ready within a few seconds.'
            ) : (
              <>
                {fmtCount(p.aheadOfYou)} {p.aheadOfYou === 1 ? 'card is' : 'cards are'} ahead of yours; {fmtEta(p.etaSeconds)} at the current speed.
              </>
            )}
          </p>
        ) : (
          <p>{s.message ?? 'Your admit card is waiting to be generated.'}</p>
        )}
        <p className="muted small">
          You do not need to wait here: this page switches to your card by itself and checks again every few seconds{at ? ` (last checked ${fmtHms(at)} IST)` : ''}.
        </p>
      </section>
      <Live text={announced} />
    </>
  );
}

/* ------------------------------------------------------------------ replaced */
function Replaced({ s, versions, mem }: { s: CardStatus; versions: CardVersion[]; mem: Record<number, Remembered> }) {
  const old = s.version ? mem[s.version] : undefined;
  const oldVersion = s.version ? versions.find((v) => v.version === s.version) : undefined;
  const chk = useApi<Verify>(old?.token ? `/api/v1/verify/${encodeURIComponent(old.token)}` : null, { anonymous: true, pollMs: 10_000 });
  const reason = s.reason ?? oldVersion?.reason;
  const cancelled = reason === 'WITHDRAWN';
  const p = s.position;
  return (
    <>
      <Alert tone="bad" title={`Your admit card${s.version ? ` (version ${s.version})` : ''} was replaced: do not use it`}>
        <p>
          It stopped being valid because {reasonText(reason)}. Its QR code now shows as not valid when anyone scans it.{' '}
          {cancelled ? 'No new card will be issued.' : 'A new card is being generated; this page switches to it by itself, and you will be told by SMS when it is ready.'}
        </p>
      </Alert>

      <section className="ad-replaced" aria-labelledby="ad-rp-h">
        <h2 id="ad-rp-h">The old card</h2>
        <dl className="ad-kv">
          <div>
            <dt>Version</dt>
            <dd>{s.version ?? '—'}</dd>
          </div>
          <div>
            <dt>Centre</dt>
            <dd>{old?.centre?.name ?? oldVersion?.centre?.name ?? '—'}</dd>
          </div>
          <div>
            <dt>Seat</dt>
            <dd>{old?.seatNo ?? oldVersion?.seatNo ?? '—'}</dd>
          </div>
          <div>
            <dt>Replaced</dt>
            <dd>{oldVersion?.replacedAt ? fmtStamp(oldVersion.replacedAt) : 'just now'}</dd>
          </div>
          {old?.token ? (
            <div>
              <dt>Its QR code says</dt>
              <dd>{chk.data ? <VerifyBadge v={chk.data} /> : 'Checking…'}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      {cancelled ? null : (
        <section className="ad-making" aria-labelledby="ad-new-h">
          <h2 id="ad-new-h">The new card is being generated</h2>
          <p>{p ? `${fmtCount(p.aheadOfYou)} ahead of you, ${fmtEta(p.etaSeconds)}.` : 'A replacement card goes ahead of the main queue, so this is usually quick.'} This page checks again every few seconds.</p>
        </section>
      )}
    </>
  );
}

function VerifyBadge({ v }: { v: Verify }) {
  const tone = v.status === 'VALID' ? 'done' : v.status === 'UNKNOWN' ? 'todo' : 'bad';
  const text = v.status === 'VALID' ? 'Valid' : v.status === 'SUPERSEDED' ? 'Replaced: not valid' : v.status === 'WITHDRAWN' ? 'Cancelled: not valid' : 'Not recognised';
  return <StatusTag tone={tone}>{text}</StatusTag>;
}

/* ------------------------------------------------------------------ ready */
function Ready({ s, tok, versions, mem }: { s: CardStatus; tok: ReturnType<typeof useCardToken>; versions: CardVersion[]; mem: Record<number, Remembered> }) {
  const ex = useExamPath();
  const { exam } = useExam();
  const app = useMyApplication();
  const a = app.data;
  const photo = useMyPhoto(a?.photo?.version);
  const [busy, setBusy] = useState<'pdf' | null>(null);
  const [err, setErr] = useState<unknown>(null);

  const version = s.version ?? 1;
  const shift = s.shift ? { ...s.shift, ...(resolveShift(exam, s.shift) ?? {}) } : undefined;
  const startMs = shift?.date && shift.startTime ? istMs(shift.date, shift.startTime) : null;
  const endMs = shift?.date && (shift.endTime || shift.startTime) ? istMs(shift.date, shift.endTime || shift.startTime) : null;
  const times = timesOf({ startTime: shift?.startTime, endTime: shift?.endTime });
  const roll = a?.rollNo ?? '';
  // the exam's title once: its name, with the year only when the name does not carry it; never the short code
  const examLine = exam?.name ? (exam.year && !exam.name.includes(String(exam.year)) ? `${exam.name} ${exam.year}` : exam.name) : 'Examination';
  const url = tok.token ? verifyUrl(tok.token) : null;
  const centre = s.centre;
  const acc = s.accommodations;
  const accText = [acc?.groundFloor ? 'Ground-floor seating' : null, acc?.scribe ? 'Scribe provided' : null].filter(Boolean).join(', ') || 'None';

  const check = useApi<Verify>(tok.token ? `/api/v1/verify/${encodeURIComponent(tok.token)}` : null, { anonymous: true, pollMs: 15_000 });

  const prevMem = mem[version - 1];
  const prev: CardVersion | undefined = versions.find((v) => v.version === version - 1) ?? (prevMem ? { version: version - 1, centre: prevMem.centre, shift: prevMem.shift, seatNo: prevMem.seatNo, issuedAt: prevMem.issuedAt } : undefined);
  const cur = versions.find((v) => v.version === version);
  const prevToken = prevMem?.token;
  const prevCheck = useApi<Verify>(version > 1 && prevToken ? `/api/v1/verify/${encodeURIComponent(prevToken)}` : null, { anonymous: true, pollMs: 20_000 });

  const download = async () => {
    setBusy('pdf');
    setErr(null);
    try {
      const r = await apiBlob(s.downloadUrl ?? ex('/cards/me/download')!);
      saveBlob(r.blob, r.filename ?? `admit-card-${roll || 'candidate'}-v${version}.pdf`);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(null);
    }
  };

  const calendar = () => {
    if (startMs === null || endMs === null || !shift) return;
    const place = [centre?.name, centre?.address, centre?.district ? districtName(centre.district) : ''].filter(Boolean).join(', ');
    const ics = buildIcs({
      uid: `${roll || 'card'}-v${version}-${shift.date}`,
      startMs,
      endMs,
      summary: `${examLine}: ${shift.label}`,
      location: place,
      description: `Roll number ${roll}. Seat ${s.seatNo ?? ''}. Report by ${times.report ?? 'the reporting time'} IST; the gate closes at ${times.gate ?? 'the gate closing time'} IST. Bring your printed admit card and an original photo ID.`,
    });
    saveBlob(new Blob([ics], { type: 'text/calendar;charset=utf-8' }), `exam-${roll || 'admit-card'}.ics`);
  };

  const sheet: SheetData = {
    board: BOARD,
    examLine,
    rollNo: roll,
    name: a?.profile?.name ?? '',
    dob: fmtDate(a?.profile?.dob),
    category: categoryText(a?.profile?.category),
    photoUrl: photo.url,
    photoAlt: a?.profile?.name ? `Photograph of ${a.profile.name}` : 'Your photograph',
    arrangements: accText,
    dateText: shift?.date ? fmtDay(shift.date) : '',
    shiftLabel: shift?.label ?? '',
    seatNo: s.seatNo === undefined ? '' : String(s.seatNo),
    times,
    centre: { name: centre?.name ?? '', address: centre?.address ?? '', district: centre?.district ? districtName(centre.district) : '', code: centre?.id ?? '' },
    qrUrl: url,
    token: tok.token,
    verifyPage: verifyPage(),
    version,
    issued: fmtStamp(s.issuedAt),
    help: { phone: HELPLINE, hours: HOURS },
  };

  return (
    <>
      {version > 1 ? <Reissued s={s} prev={prev} cur={cur} prevCheck={prevCheck.data} /> : null}

      <div className="ad-tools no-print" role="group" aria-label="Admit card actions">
        <Btn busy={busy === 'pdf'} onClick={() => void download()}>
          Download PDF
        </Btn>
        <Btn variant="outline" onClick={() => window.print()}>
          Print
        </Btn>
        {tok.token ? <CardQrButton key={tok.token} token={tok.token} /> : null}
        <Btn variant="outline" onClick={calendar} disabled={startMs === null}>
          Add to calendar
        </Btn>
        <a className="btn outline" href={mapsUrl({ name: centre?.name, address: centre?.address, district: centre?.district })} target="_blank" rel="noopener noreferrer">
          Open centre in maps
        </a>
      </div>
      {err ? <ServerError error={err} title="The PDF could not be downloaded" onRetry={() => void download()} /> : null}
      {tok.error && !tok.token ? <ServerError error={tok.error} title="The QR code could not be prepared" onRetry={tok.retry} /> : null}
      <ShiftIn startMs={startMs} endMs={endMs} day={shift?.date ? fmtDay(shift.date) : ''} times={times} />

      <FitSheet d={sheet} />
      <PrintCopy d={sheet} />

      <section className="ad-sec no-print" aria-labelledby="ad-vf-h">
        <h2 id="ad-vf-h">Checking this card</h2>
        <p>
          Anyone can check this card without signing in, by scanning the QR code or opening the address below. The check says whether the card is current; it never shows your name, roll number or photograph.
          {check.data ? (
            <>
              {' '}
              Right now it says: <VerifyBadge v={check.data} />
            </>
          ) : null}
        </p>
        {url ? (
          <div className="ad-urlbox">
            <code>{url}</code>
            <CopyButton text={url} label="Copy address" />
            <Link to={`/v/${tok.token}`}>Open the check</Link>
          </div>
        ) : null}
      </section>

      <Checklist roll={roll} />

      {versions.length > 1 ? (
        <details className="ad-more ad-sec no-print">
          <summary>Earlier versions of this card</summary>
          <VersionsTable versions={versions} version={version} />
        </details>
      ) : null}
    </>
  );
}

/** A card that replaced an earlier one: what changed, and what the old one's QR now says. */
function Reissued({ s, prev, cur, prevCheck }: { s: CardStatus; prev?: CardVersion; cur?: CardVersion; prevCheck?: Verify }) {
  const version = s.version ?? 2;
  const reason = prev?.reason;
  const rows: Array<{ k: string; before: string; after: string }> = [];
  const add = (k: string, before: string | undefined, after: string | undefined) => {
    if (before !== undefined && after !== undefined) rows.push({ k, before, after });
  };
  const shiftText = (x?: { label?: string; startTime?: string }) => (x?.label ? `${x.label}${x.startTime ? `, ${x.startTime}` : ''}` : undefined);
  add('Centre', prev?.centre?.name, s.centre?.name ?? cur?.centre?.name);
  add('Shift', shiftText(prev?.shift), shiftText(s.shift));
  add('Seat number', prev?.seatNo !== undefined ? String(prev.seatNo) : undefined, s.seatNo !== undefined ? String(s.seatNo) : undefined);
  const changed = rows.filter((r) => r.before !== r.after);
  return (
    <section className="ad-reissued no-print" aria-labelledby="ad-ri-h">
      <h2 id="ad-ri-h">This card replaces version {version - 1}</h2>
      <p>
        Version {version - 1} was replaced{prev?.replacedAt ? ` on ${fmtWhen(prev.replacedAt)}` : ''}
        {reason ? ` because ${reasonText(reason)}` : ''}. <b>The old card is no longer valid</b>; use only this one.
        {prevCheck ? (
          <>
            {' '}
            The old card’s QR code now says: <VerifyBadge v={prevCheck} />.
          </>
        ) : null}
      </p>
      {rows.length ? (
        <details>
          <summary>What changed</summary>
          <div className="table-wrap">
            <table className="dt dense">
              <caption className="sr-only">What changed between version {version - 1} and version {version}</caption>
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">Old card (v{version - 1})</th>
                  <th scope="col">This card (v{version})</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const diff = r.before !== r.after;
                  return (
                    <tr key={r.k}>
                      <th scope="row">{r.k}</th>
                      <td>{diff ? <del>{r.before}</del> : r.before}</td>
                      <td>{diff ? <ins>{r.after}</ins> : r.after}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!changed.length ? <p className="muted small">Nothing in the table changed{reason === 'PHOTO_UPDATED' ? ': the new card carries your new photograph' : ''}.</p> : null}
        </details>
      ) : null}
    </section>
  );
}

/** One short sentence about the day, in the right tense on the examination's own clock. */
function ShiftIn({ startMs, endMs, day, times }: { startMs: number | null; endMs: number | null; day: string; times: ReturnType<typeof timesOf> }) {
  const clock = useExamClock();
  if (startMs === null) return null;
  const gateMs = times.gateLead !== null ? startMs - times.gateLead * 60_000 : null;
  let line: ReactNode;
  if (endMs !== null && endMs > startMs && clock >= endMs) line = <>Your shift was on {day}.</>;
  else if (clock >= startMs) line = <>Your shift is under way.</>;
  else if (gateMs !== null && clock >= gateMs) line = <>The gate has closed; your shift starts at {times.start} IST.</>;
  else if (times.report && times.gate) {
    line = (
      <>
        Report by <b>{times.report} IST</b> on {day}; the gate closes at <b>{times.gate} IST</b>.
      </>
    );
  } else line = <>Your shift is on {day}.</>;
  return <p className="ad-until no-print">{line}</p>;
}

/** The ticket's own checklist, from its instructions: things to do before the day, ticked on this device. */
function Checklist({ roll }: { roll: string }) {
  const items = ['Print this admit card (or save the PDF and print it)', 'An original photo identity proof', 'A black or blue ball-point pen', 'I know the route to the centre and the time to report', 'I will leave mobile phones, smart watches and calculators behind'];
  const [done, setDone] = useStored<Record<string, boolean>>(`ph.checklist.${roll}`, {});
  return (
    <section className="ad-sec ad-check no-print" aria-labelledby="ad-ck-h">
      <h2 id="ad-ck-h">Before you leave home</h2>
      <ul>
        {items.map((i) => (
          <li key={i}>
            <label className="check">
              <input type="checkbox" checked={!!done[i]} onChange={(e) => setDone({ ...done, [i]: e.target.checked })} />
              <span>{i}</span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Every version of the card, and what became of it. */
function VersionsTable({ versions, version }: { versions: CardVersion[]; version: number }) {
  if (versions.length < 2) return null;
  return (
    <div className="table-wrap">
      <table className="dt ad-vtab">
          <thead>
            <tr>
              <th scope="col">Version</th>
              <th scope="col">Issued</th>
              <th scope="col">Centre, shift and seat</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {[...versions].reverse().map((v) => {
              const live = v.version === version && !v.replacedAt;
              return (
                <tr key={v.version}>
                  <td className="num" data-label="Version">
                    {v.version}
                  </td>
                  <td data-label="Issued">{v.issuedAt ? fmtStamp(v.issuedAt) : '—'}</td>
                  <td data-label="Centre, shift and seat">
                    {v.centre?.name ?? '—'}
                    <span className="muted small block">
                      {v.shift?.label ?? ''}
                      {v.shift?.startTime ? `, ${v.shift.startTime}` : ''}
                      {v.seatNo !== undefined ? ` · seat ${v.seatNo}` : ''}
                    </span>
                  </td>
                  <td data-label="Status">
                    {live ? <StatusTag tone="done">Valid now</StatusTag> : <StatusTag tone="bad">Replaced</StatusTag>}
                    {v.replacedAt ? (
                      <span className="muted small block">
                        {fmtStamp(v.replacedAt)}: {reasonText(v.reason)}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
  );
}
