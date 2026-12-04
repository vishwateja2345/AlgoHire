import { useEffect, useRef } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { ApiError } from '../../lib/api';
import { fmtDay, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { humanise } from '../../lib/labels';
import { districtName } from '../../lib/reference';
import { Accordion, Alert, Btn, LinkBtn } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import type { IconName } from '../../ui/Icon';
import { HELPLINE, PageHead } from '../../ui/shell';
import './verify.css';

export interface VerifyDoc {
  valid?: boolean;
  status?: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN' | string;
  cardVersion?: number;
  examName?: string;
  centre?: { name: string; district?: string };
  shift?: { label: string; date: string; startTime: string };
  issuedAt?: string;
  invalidatedAt?: string;
  reason?: string;
}

type Tone = 'ok' | 'replaced' | 'withdrawn' | 'unknown';
const REASON: Record<string, string> = {
  SEAT_CHANGED: 'the candidate’s seat or centre changed',
  PHOTO_UPDATED: 'the candidate’s photograph was updated',
  WITHDRAWN: 'the application was withdrawn',
  REISSUED: 'the card was re-issued',
};
const reasonText = (r?: string): string => (r ? (REASON[r] ?? humanise(r).toLowerCase()) : 'a newer card was issued');
const missingCard = (error: unknown): boolean => error instanceof ApiError && (error.status === 404 || error.status === 400);

interface Verdict {
  tone: Tone;
  icon: IconName;
  word: string;
  sub: string;
  say: string;
  next: string[];
}

/** The status block, in plain words: what the card is, what that means, and what to do next. */
function verdictOf(d: VerifyDoc): Verdict {
  const v = d.cardVersion ? `version ${d.cardVersion}` : 'this version';
  const when = d.invalidatedAt ? ` on ${fmtStamp(d.invalidatedAt)}` : '';
  if (d.status === 'VALID' ? d.valid !== false : !d.status && d.valid === true) {
    return {
      tone: 'ok',
      icon: 'shield-check',
      word: 'VALID',
      sub: d.cardVersion ? `Card verified · Version ${d.cardVersion}` : 'Card verified',
      say: 'This admit card is current.',
      next: ['Compare the photograph and roll number on the admit card with the candidate’s details.'],
    };
  }
  if (d.status === 'SUPERSEDED') {
    return {
      tone: 'replaced',
      icon: 'swap',
      word: 'REPLACED',
      sub: 'A newer admit card exists',
      say: `This card (${v}) was replaced${when} because ${reasonText(d.reason)}. Only the newest version admits a candidate; this one does not.`,
      next: ['Do not admit on this card.', 'Ask the candidate to open the latest card in their account and show its QR code, then check that code here.', `If they cannot, refer them to the helpdesk on ${HELPLINE}.`],
    };
  }
  if (d.status === 'WITHDRAWN') {
    return {
      tone: 'withdrawn',
      icon: 'x-circle',
      word: 'WITHDRAWN',
      sub: 'This admit card has been cancelled',
      say: `The application behind this card was withdrawn${when}. The card is not valid at any centre.`,
      next: ['Do not admit on this card.', `If the candidate disputes this, refer them to the helpdesk on ${HELPLINE} with their roll number.`],
    };
  }
  return {
    tone: 'unknown',
    icon: 'help',
    word: 'NOT FOUND',
    sub: 'No admit card matches this code',
    say: 'Verification failed. Use the QR code or the verification code on the candidate’s latest admit card.',
    next: ['Ask the candidate to open their latest admit card and scan its QR code again.', `If the new check fails, contact the helpdesk on ${HELPLINE} with the candidate’s roll number.`],
  };
}

export default function Verify() {
  const { token = '' } = useParams();
  return <CardVerification key={token} token={token} />;
}

function CardVerification({ token }: { token: string }) {
  useDocTitle('Admit card check');
  const scanned = (useLocation().state as { scanned?: boolean } | null)?.scanned === true;
  const resultRef = useRef<HTMLDivElement>(null);
  const q = useApi<VerifyDoc>(`/api/v1/verify/${encodeURIComponent(token)}`, { anonymous: true, pollMs: (d, e) => (e && !d && !missingCard(e) ? 10_000 : null) });
  const d = q.data;
  const notFound = missingCard(q.error);
  const doc: VerifyDoc | undefined = d ?? (notFound ? { valid: false, status: 'UNKNOWN' } : undefined);
  const v = doc ? verdictOf(doc) : null;
  const invalidAt = doc?.invalidatedAt;
  const verifiedScan = scanned && v?.tone === 'ok';
  const phase = v?.tone ?? (q.error ? 'error' : 'checking');

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const result = resultRef.current;
      result?.focus({ preventScroll: true });
      result?.scrollIntoView({ block: 'start', behavior: 'instant' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [phase]);

  return (
    <>
      <PageHead title="Admit card verification" crumbs={[{ label: 'Verify document', to: '/verify' }, { label: 'Result' }]} />
      <div className="wrap verify-page">
        <div ref={resultRef} className="vresult" role="region" aria-label="Verification result" tabIndex={-1}>
          {!doc && q.error ? (
            <Alert tone="warn" title="Verification is temporarily unavailable">
              <p>We could not reach the Board’s verification service. This does not mean the card is invalid, and nothing about the card has changed.</p>
              <p>This page tries again every ten seconds. If it keeps failing, note the roll number printed on the card and refer the candidate to the helpdesk on {HELPLINE}.</p>
              <Btn size="sm" variant="outline" onClick={() => void q.reload()}>
                Try again now
              </Btn>
              {q.error instanceof ApiError && q.error.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem', marginTop: 6 }}>Reference {q.error.traceId}</span> : null}
            </Alert>
          ) : null}

          {!doc && !q.error ? (
            <div className={`vstat vstat-wait${scanned ? ' vscan-captured' : ''}`} role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              <div>
                <b>Checking the admit card…</b>
                <span>{scanned ? 'QR code scanned. Waiting for the Board’s verification result.' : 'Waiting for the Board’s verification result.'}</span>
              </div>
            </div>
          ) : null}

          {v ? (
            <>
              <section className={`vstat${verifiedScan ? ' vverified' : ''}`} data-tone={v.tone} role="status" aria-live="polite" aria-label={`${v.word}. ${v.sub}`}>
                <div className="vstat-top">
                  <Icon name={verifiedScan ? 'check' : v.icon} className={verifiedScan ? 'vverified-tick' : undefined} size={64} stroke={verifiedScan ? 2.2 : 1.6} />
                  <div>
                    <span className="vstat-word">{v.word}</span>
                    <span className="vstat-sub">{v.sub}</span>
                  </div>
                </div>
                <p className="vstat-say">{v.say}</p>
              </section>
              {q.error && d ? (
                <Alert tone="warn" className="reconnect">
                  Could not re-check just now; this is the last answer received.
                </Alert>
              ) : null}

              <div className="vactions">
                <LinkBtn to="/verify" state={{ openScanner: true }} size="lg">
                  {v.tone === 'unknown' ? 'Scan again' : 'Scan next card'}
                </LinkBtn>
                {v.tone === 'unknown' ? (
                  <LinkBtn to="/verify" variant="outline" size="lg">Enter a code</LinkBtn>
                ) : (
                  <Btn variant="outline" size="lg" busy={q.refreshing} onClick={() => void q.reload()}>Check this card again</Btn>
                )}
              </div>
            </>
          ) : null}
        </div>

        {doc && v ? (
          <>
            <section className="vcard" aria-labelledby="v-next">
              <h2 id="v-next">What to do</h2>
              <ul className="vnext">
                {v.next.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </section>

            {doc.status !== 'UNKNOWN' && (doc.centre || doc.shift || doc.issuedAt || doc.cardVersion) ? (
              <section className="vcard" aria-labelledby="v-facts">
                <h2 id="v-facts">This card</h2>
                <dl className="vfacts">
                  {doc.examName ? (
                    <div>
                      <dt>Examination</dt>
                      <dd>{doc.examName}</dd>
                    </div>
                  ) : null}
                  {doc.centre ? (
                    <div>
                      <dt>Centre</dt>
                      <dd>
                        {doc.centre.name}
                        {doc.centre.district ? <span className="vsub">{districtName(doc.centre.district)}</span> : null}
                      </dd>
                    </div>
                  ) : null}
                  {doc.shift ? (
                    <div>
                      <dt>Shift</dt>
                      <dd>
                        {doc.shift.label}
                        <span className="vsub">
                          {fmtDay(`${doc.shift.date}T12:00:00+05:30`)}, from {doc.shift.startTime} IST
                        </span>
                      </dd>
                    </div>
                  ) : null}
                  {doc.cardVersion ? (
                    <div>
                      <dt>Card version</dt>
                      <dd className="num">{doc.cardVersion}</dd>
                    </div>
                  ) : null}
                  {doc.issuedAt ? (
                    <div>
                      <dt>Issued</dt>
                      <dd className="num">{fmtStamp(doc.issuedAt)}</dd>
                    </div>
                  ) : null}
                  {invalidAt ? (
                    <div>
                      <dt>{doc.status === 'WITHDRAWN' ? 'Withdrawn' : 'Replaced'}</dt>
                      <dd className="num">
                        {fmtStamp(invalidAt)}
                        {doc.reason ? <span className="vsub">Because {reasonText(doc.reason)}</span> : null}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Checked</dt>
                    <dd className="num">{q.updatedAt ? fmtStamp(q.updatedAt, true) : '—'}</dd>
                  </div>
                </dl>
              </section>
            ) : null}
          </>
        ) : null}

        <section className="vcard vhow" aria-labelledby="v-how">
          <h2 id="v-how">How verification works</h2>
          <Accordion
            items={[
              {
                q: 'What is in the QR code?',
                a: <p>A short token, signed with a secret key that only the Board holds. It holds no name, photograph or roll number.</p>,
              },
              {
                q: 'What happens when I scan it?',
                a: <p>This page sends the token to the Board’s server. The server checks the signature, finds the card version the token belongs to and answers whether that version is still the current one. Nobody can make up a token that passes without the key.</p>,
              },
              {
                q: 'What if a card is replaced?',
                a: <p>The old token stops being valid at once, everywhere. A printout of an old card can no longer be passed off as the current one: it shows REPLACED here.</p>,
              },
              {
                q: 'What does this page not show?',
                a: <p>No name, photograph, roll number, date of birth or seat number. Anyone can open it; it only says whether the card is valid and where and when it admits someone.</p>,
              },
            ]}
          />
        </section>
        <p className="muted small vfoot">
          Helpline {HELPLINE}, Monday to Saturday, 9:00 to 18:00 IST. <Link to="/verify">Check a different card</Link>
        </p>
      </div>
    </>
  );
}
