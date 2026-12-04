/* /portal/admit-card: every state of the admit card, from "not released" to a printable, verifiable card.

   The status comes from the lookup read model (useMyCard); it is polled every 2.5 s while a card is queued, being made or being replaced,
   and every 10 s while one is ready, so a card the Board replaces turns into "replaced" and then into the new card without a reload.
   The old card's QR is checked live against the public verify endpoint, so "the old card is no longer valid" is shown, not just stated. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiBlob } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import { fmtCount, fmtDay, fmtEta, fmtHm, fmtHms, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle, useStored } from '../../lib/hooks';
import { useMyApplication, useMyCard } from '../../lib/portal';
import type { AppDoc, CardStatus } from '../../lib/portal';
import { districtName } from '../../lib/reference';
import { saveBlob } from '../../lib/download';
import { Alert, Btn, CopyButton, ErrorNote, LinkBtn, Meter, SectionTitle, Skeleton, Spinner } from '../../ui/comp';
import { Emblem, QR } from '../../ui/graphics';
import { Icon } from '../../ui/Icon';
import { BOARD, HELPLINE, PageHead } from '../../ui/shell';
import { fmtDob } from './application-parts';
import { buildIcs, instructions, mapsUrl, reasonText, tokenFromEtag, verifyUrl, versionsFromTimeline } from './admit-helpers';
import type { CardVersion, TimelineEntry } from './admit-helpers';
import { HOURS, Live, Portrait, ServerError, StatusTable, StatusTag, fmtWhen, istMs, leftText, resolveShift, useExamClock, useMyPhoto } from './kit';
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
  const [s, set] = useState<{ token: string | null; loading: boolean; error: unknown }>({ token: null, loading: false, error: null });
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!ready) {
      set({ token: null, loading: false, error: null });
      return;
    }
    if (given) {
      set({ token: given, loading: false, error: null });
      return;
    }
    if (!path) return;
    let live = true;
    set((x) => ({ ...x, token: null, loading: true, error: null }));
    apiBlob(path)
      .then((r) => live && set({ token: tokenFromEtag(r.headers?.get('etag')), loading: false, error: null }))
      .catch((e) => live && set({ token: null, loading: false, error: e }));
    return () => {
      live = false;
    };
  }, [ready, version, given, path, again]);
  return { ...s, retry: () => setAgain((n) => n + 1) };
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

/** Cards generated per second, measured between polls when the service does not say. */
function useObservedRate(done: number | undefined, at: number | null): number | null {
  const prev = useRef<{ done: number; at: number } | null>(null);
  const [rate, setRate] = useState<number | null>(null);
  useEffect(() => {
    if (done === undefined || at === null) return;
    const p = prev.current;
    if (p && at > p.at && done >= p.done) {
      const r = ((done - p.done) / (at - p.at)) * 1000;
      if (r > 0) setRate((old) => (old ? old * 0.6 + r * 0.4 : r));
    }
    prev.current = { done, at };
  }, [done, at]);
  return rate;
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
      icon="ticket"
      crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Admit card' }]}
      lede={exam ? `${exam.name}. Your admit card, its QR code and what to do on the day.` : undefined}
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
        {!['NOT_RELEASED', 'QUEUED', 'GENERATING', 'REPLACED', 'READY'].includes(s.state) ? (
          <Alert tone="warn" title={`Unexpected status: ${s.state}`}>
            {s.message ?? 'The admit card service sent a status this page does not know. Call the helpline.'} {HELPLINE}
          </Alert>
        ) : null}
        <Help />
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
            next: 'Check this page for updates. It will show your queue position when card generation starts.',
          };
  return (
    <>
      <StatusTable caption="Your admit card status" rows={[{ label: 'Your admit card', tag: what.tag, means: what.means, next: what.next }]} />
      {!withdrawn ? (
        <section className="ad-explain" aria-labelledby="ad-ex-h">
          <h2 id="ad-ex-h">What your admit card will show</h2>
          <ul>
            <li>Your photograph, name, roll number and date of birth.</li>
            <li>Your examination centre, its address, your shift, date and time, and your seat number.</li>
            <li>Any arrangement you asked for: a ground-floor seat or a scribe.</li>
            <li>A QR code that anyone, including the invigilator, can scan to check that the card is genuine and current.</li>
          </ul>
          <p className="muted small">If your seat or photograph changes after the card is made, a new card replaces it and the old one stops verifying at once.</p>
        </section>
      ) : null}
    </>
  );
}

/* ------------------------------------------------------------------ queued / generating */
function Making({ s, at }: { s: CardStatus; at: number | null }) {
  const p = s.position;
  const rate = useObservedRate(p?.runDone, at);
  const shownRate = p?.ratePerSec ?? rate;
  const finishing = s.state === 'GENERATING' && (p?.aheadOfYou ?? 1) === 0;
  const total = p?.runTotal ?? 0;
  const done = p?.runDone ?? 0;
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
      <section className="card accent sun ad-making" aria-labelledby="ad-mk-h">
        <div className="in">
          <h2 id="ad-mk-h">{finishing ? 'Your admit card is being finished' : 'Your admit card is being generated'}</h2>
          {p ? (
            <>
              <p className="ad-ahead">
                <b>{fmtCount(p.aheadOfYou)}</b> {p.aheadOfYou === 1 ? 'card is' : 'cards are'} ahead of yours
              </p>
              <p className="muted">
                {finishing ? 'Yours is next: it should be ready within a few seconds.' : `About ${fmtEta(p.etaSeconds).replace(/^about /, '')} at the current speed.`} You do not need to wait here: this page switches to your card by itself.
              </p>
              <div className="ad-meter">
                <Meter value={total ? done / total : 0} tone="sun" label="Cards generated in this run" />
                <span className="muted small">
                  {fmtCount(done)} of {fmtCount(total)} cards generated in this run
                </span>
              </div>
              <dl className="pp-facts">
                <div>
                  <dt>Your place in the run</dt>
                  <dd className="num">
                    {fmtCount(p.ordinal)} of {fmtCount(total)}
                  </dd>
                </div>
                <div>
                  <dt>Ahead of you</dt>
                  <dd className="num">{fmtCount(p.aheadOfYou)}</dd>
                </div>
                <div>
                  <dt>Speed</dt>
                  <dd className="num">{shownRate ? `${fmtCount(shownRate)} cards a second` : 'measuring…'}</dd>
                </div>
                <div>
                  <dt>Estimated wait</dt>
                  <dd className="num">{fmtEta(p.etaSeconds)}</dd>
                </div>
              </dl>
            </>
          ) : (
            <p>{s.message ?? 'Your admit card is waiting to be generated. This page updates by itself.'}</p>
          )}
          <p className="ad-checking">
            <Spinner />
            <span className="muted small">Checking every few seconds{at ? `. Last checked ${fmtHms(at)} IST` : ''}.</span>
          </p>
        </div>
      </section>
      <section className="ad-explain" aria-labelledby="ad-mk-ex">
        <h2 id="ad-mk-ex">While you wait</h2>
        <ul>
          <li>Cards are generated in roll-number order, so waiting is not a sign that anything is wrong.</li>
          <li>If your photograph or seat changes after your card is queued or made, a replacement is generated at once, ahead of the queue, and the older card stops verifying.</li>
          <li>You do not need to stay on this page: your card will be here when it is ready, and you can come back to download it at any time.</li>
        </ul>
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
        {s.message ? <p className="muted small">The service said: “{s.message}”</p> : null}
      </Alert>

      <section className="ad-replaced" aria-labelledby="ad-rp-h">
        <h2 id="ad-rp-h">The old card</h2>
        <dl className="pp-facts">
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
            <dd className="num">{old?.seatNo ?? oldVersion?.seatNo ?? '—'}</dd>
          </div>
          <div>
            <dt>Replaced</dt>
            <dd>{oldVersion?.replacedAt ? fmtStamp(oldVersion.replacedAt) : 'just now'}</dd>
          </div>
          {old?.token ? (
            <div>
              <dt>Its QR code says</dt>
              <dd>{chk.data ? <VerifyBadge v={chk.data} /> : <Spinner label="Checking" />}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      {cancelled ? null : (
        <section className="card ad-making" aria-labelledby="ad-new-h">
          <div className="in">
            <h2 id="ad-new-h">The new card is being generated</h2>
            <p className="ad-checking">
              <Spinner />
              <span>
                {p ? `${fmtCount(p.aheadOfYou)} ahead of you, ${fmtEta(p.etaSeconds)}.` : 'A replacement card goes ahead of the main queue, so this is usually quick.'} Checking every few seconds.
              </span>
            </p>
          </div>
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
  const report = startMs ? fmtHm(startMs - 60 * 60_000) : undefined;
  const gates = startMs ? fmtHm(startMs - 15 * 60_000) : undefined;
  const name = a?.profile?.name ?? '';
  const roll = a?.rollNo ?? '';
  const url = tok.token ? verifyUrl(tok.token) : null;
  const centre = s.centre;
  const acc = s.accommodations;
  const accText = [acc?.groundFloor ? 'Ground-floor seating' : null, acc?.scribe ? 'Scribe provided' : null].filter(Boolean).join(' + ') || 'None';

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
      summary: `${exam?.shortName ?? 'Examination'}: ${shift.label}`,
      location: place,
      description: `Roll number ${roll}. Seat ${s.seatNo ?? ''}. Reach the centre by ${report} IST (60 minutes before the start); entry closes at ${gates} IST. Bring your printed admit card and an original photo ID.`,
    });
    saveBlob(new Blob([ics], { type: 'text/calendar;charset=utf-8' }), `exam-${roll || 'admit-card'}.ics`);
  };

  // the roll number tiled faintly behind the text, as on a security print
  const wm = useMemo(() => {
    const t = roll.replace(/[^A-Za-z0-9-]/g, '');
    if (!t) return undefined;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="250" height="100"><text x="125" y="54" text-anchor="middle" transform="rotate(-18 125 50)" font-family="monospace" font-size="15" font-weight="700" letter-spacing="3" fill="#0d2144">${t}</text></svg>`;
    return { backgroundImage: `url("data:image/svg+xml,${encodeURIComponent(svg)}")` };
  }, [roll]);
  const micro = `${BOARD} · ParikshaHub · `.repeat(14);
  const title = exam?.name && exam.year && !exam.name.includes(String(exam.year)) ? `${exam.name} ${exam.year}` : (exam?.name ?? 'Examination');

  return (
    <>
      {version > 1 ? <Reissued s={s} prev={prev} cur={cur} prevCheck={prevCheck.data} /> : null}

      <div className="ad-tools no-print" role="group" aria-label="Admit card actions">
        <Btn icon="download" busy={busy === 'pdf'} onClick={() => void download()}>
          Download PDF
        </Btn>
        <Btn variant="outline" icon="print" onClick={() => window.print()}>
          Print
        </Btn>
        <Btn variant="outline" icon="calendar" onClick={calendar} disabled={startMs === null}>
          Add to calendar
        </Btn>
        <a className="btn outline" href={mapsUrl({ name: centre?.name, address: centre?.address, district: centre?.district })} target="_blank" rel="noopener noreferrer">
          <Icon name="map-pin" size={17} />
          Open centre in maps
        </a>
      </div>
      {err ? <ServerError error={err} title="The PDF could not be downloaded" onRetry={() => void download()} /> : null}
      <ShiftIn startMs={startMs} />
      <article className="doc pp-doc admit-doc" aria-labelledby="ad-doc-h">
        <div className="pp-micro top" aria-hidden="true">
          {micro}
        </div>
        <div className="ad-watermark" aria-hidden="true" style={wm} />
        <header className="ad-head">
          <Emblem size={64} />
          <div className="t">
            <p className="b">{BOARD}</p>
            <p className="x">{title}</p>
          </div>
          <div className="ver">
            <span className="k">Card version</span>
            <b>{version}</b>
            <small>Issued {fmtStamp(s.issuedAt)}</small>
          </div>
        </header>
        <h2 id="ad-doc-h" className="ad-title">
          ADMIT CARD
        </h2>

        <div className="ad-main">
          <div className="ad-id">
            <dl className="ad-cand">
              <div>
                <dt>Roll number</dt>
                <dd className="roll mono">{roll || '—'}</dd>
              </div>
              <div>
                <dt>Candidate’s name</dt>
                <dd className="nm">{name || '—'}</dd>
              </div>
              <div>
                <dt>Date of birth</dt>
                <dd>{a?.profile?.dob ? fmtDob(a.profile.dob) : '—'}</dd>
              </div>
            </dl>

            <h3>Examination centre</h3>
            <p className="ad-centre">
              <b>{centre?.name ?? '—'}</b>
              {centre?.address ? <span>{centre.address}</span> : null}
              {centre?.district ? <span>District: {districtName(centre.district)}</span> : null}
            </p>

            <h3>Schedule and seat</h3>
            <dl className="ad-sched">
              <div>
                <dt>Shift</dt>
                <dd>{shift?.label ?? '—'}</dd>
              </div>
              <div>
                <dt>Exam date</dt>
                <dd>{shift?.date ? fmtDay(`${shift.date}T00:00:00+05:30`) : '—'}</dd>
              </div>
              <div>
                <dt>Exam time</dt>
                <dd>{shift?.startTime ? `${shift.startTime}${shift.endTime ? ` to ${shift.endTime}` : ''} IST` : '—'}</dd>
              </div>
              <div>
                <dt>Report by</dt>
                <dd>{report ? `${report} IST` : '—'}</dd>
              </div>
              <div>
                <dt>Entry closes</dt>
                <dd>{gates ? `${gates} IST` : '—'}</dd>
              </div>
              <div>
                <dt>Seat number</dt>
                <dd className="seat num">{s.seatNo ?? '—'}</dd>
              </div>
              <div className="wide">
                <dt>Arrangements</dt>
                <dd>{accText}</dd>
              </div>
            </dl>
          </div>

          <div className="ad-side">
            <Portrait url={photo.url} name={name} size={118} loading={photo.loading} />
            <figure className="ad-qr">
              {tok.token ? (
                <QR text={verifyUrl(tok.token)} size={132} label="QR code that verifies this admit card" />
              ) : (
                <div className="qr-wait" role="status">
                  {tok.loading ? <Spinner label="Preparing QR code" /> : <span>QR code not available</span>}
                </div>
              )}
              <figcaption>Scan to verify this admit card</figcaption>
              {check.data ? (
                <p className="ad-chk no-print">
                  <VerifyBadge v={check.data} />
                  <span className="muted small">checked {fmtHms(check.updatedAt ?? Date.now())} IST</span>
                </p>
              ) : null}
              {url ? (
                <Link className="ad-vlink no-print" to={`/v/${tok.token}`}>
                  Check this card’s validity
                </Link>
              ) : null}
            </figure>
          </div>
        </div>

        {tok.error && !tok.token ? (
          <div className="no-print">
            <ServerError error={tok.error} title="The QR code could not be prepared" onRetry={tok.retry} />
          </div>
        ) : null}

        <div className="ad-sign">
          <div>
            <span>Candidate’s signature</span>
          </div>
          <div>
            <span>Invigilator’s signature</span>
          </div>
        </div>

        <section className="ad-instr" aria-labelledby="ad-in-h">
          <h3 id="ad-in-h">Instructions</h3>
          <ol>
            {instructions({ report, gates }).map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
        </section>

        <footer className="ad-foot">
          <span>
            Version {version} · issued {fmtStamp(s.issuedAt)}
          </span>
          {url ? <span className="mono">{url}</span> : null}
        </footer>
        <div className="pp-micro bottom" aria-hidden="true">
          {micro}
        </div>
      </article>

      <div className="ad-urlbox no-print">
        {url ? (
          <>
            <span className="muted small">If the QR code will not scan, anyone can open this address to check the card:</span>
            <code className="mono">{url}</code>
            <CopyButton text={url} label="Copy address" />
          </>
        ) : null}
      </div>

      <Checklist roll={roll} />
      <History versions={versions} version={version} />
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
      <Icon name="swap" size={22} />
      <div>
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
                    <tr key={r.k} className={diff ? 'hl' : ''}>
                      <th scope="row">{r.k}</th>
                      <td>{diff ? <del>{r.before}</del> : r.before}</td>
                      <td>{diff ? <ins>{r.after}</ins> : r.after}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {rows.length && !changed.length ? <p className="muted small">Nothing in the table above changed{reason === 'PHOTO_UPDATED' ? ': the new card carries your new photograph' : ''}.</p> : null}
      </div>
    </section>
  );
}

/** "Your shift starts Sat 12 Dec 2026, 14:30 IST, in 7 days 3 hours": on the examination's own clock. */
function ShiftIn({ startMs }: { startMs: number | null }) {
  const clock = useExamClock();
  if (startMs === null) return null;
  const left = startMs - clock;
  return (
    <p className="ad-until no-print muted small">
      {left > 0 ? `Your shift starts ${fmtWhen(startMs)}, in ${leftText(left)}.` : `Your shift started ${fmtWhen(startMs)}.`}
    </p>
  );
}

/** The ticket's own checklist, from its instructions: things to do before the day, ticked on this device. */
function Checklist({ roll }: { roll: string }) {
  const items = ['Print this admit card (or save the PDF and print it)', 'An original photo identity proof', 'A black or blue ball-point pen', 'I know the route to the centre and the time to report', 'I will leave mobile phones, smart watches and calculators behind'];
  const [done, setDone] = useStored<Record<string, boolean>>(`ph.checklist.${roll}`, {});
  const n = items.filter((i) => done[i]).length;
  return (
    <section className="ad-check no-print" aria-labelledby="ad-ck-h">
      <h2 id="ad-ck-h">Before you leave home</h2>
      <p className="muted small">
        {n} of {items.length} ticked. This list is kept on this device only.
      </p>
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
function History({ versions, version }: { versions: CardVersion[]; version: number }) {
  if (versions.length < 2) return null;
  return (
    <section className="ad-hist no-print" aria-labelledby="ad-hi-h">
      <SectionTitle id="ad-hi-h">Versions of this card</SectionTitle>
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
                <tr key={v.version} className={live ? 'hl' : ''}>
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
    </section>
  );
}

function Help() {
  return (
    <aside className="ad-help no-print" aria-labelledby="ad-help-h">
      <h2 id="ad-help-h">If something looks wrong</h2>
      <ul>
        <li>
          The QR code does not verify, or a detail on the card is wrong: call the helpline on <a href={`tel:${HELPLINE.replace(/-/g, '')}`}>{HELPLINE}</a> ({HOURS}) with your roll number. Carry the card you have until it is sorted out.
        </li>
        <li>
          Anyone can check a card without signing in on the <Link to="/verify">verification page</Link>. It shows the centre, shift and whether the card is still current; it never shows a name, roll number or photograph.
        </li>
      </ul>
    </aside>
  );
}
