import { Link, useParams } from 'react-router-dom';
import { ApiError } from '../../lib/api';
import { fmtDay, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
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
const reasonText = (r?: string): string => (r ? (REASON[r] ?? r.toLowerCase().replace(/_/g, ' ')) : 'a newer card was issued');

interface Verdict {
  tone: Tone;
  icon: IconName;
  word: string;
  sub: string;
  say: string;
  next: string[];
  checks: [Check, Check, Check];
}
type Check = { ok: boolean | null; label: string; text: string };

/** The status block, in plain words: what the card is, what that means, and what to do next. */
function verdictOf(d: VerifyDoc): Verdict {
  const v = d.cardVersion ? `version ${d.cardVersion}` : 'this version';
  const when = d.invalidatedAt ? ` on ${fmtStamp(d.invalidatedAt)}` : '';
  const genuine: Check = { ok: true, label: 'Genuine', text: 'The code carries the Board’s signature, so the Board issued it and it has not been altered.' };
  const onRecord: Check = { ok: true, label: 'On record', text: 'The Board’s records contain this exact card.' };
  if (d.valid || d.status === 'VALID') {
    return {
      tone: 'ok',
      icon: 'shield-check',
      word: 'VALID',
      sub: `Admit card ${v}, current`,
      say: 'This is the current admit card for this seat. It has not been replaced or withdrawn since it was issued.',
      next: ['Match the photograph and the roll number printed on the card with the candidate in front of you. This page shows neither, on purpose.'],
      checks: [genuine, onRecord, { ok: true, label: 'Current', text: 'No newer version has been issued and the application has not been withdrawn.' }],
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
      checks: [genuine, onRecord, { ok: false, label: 'Current', text: 'A newer version of this card has been issued, so this one is no longer valid.' }],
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
      checks: [genuine, onRecord, { ok: false, label: 'Current', text: 'The application behind this card was withdrawn.' }],
    };
  }
  return {
    tone: 'unknown',
    icon: 'help',
    word: 'NOT FOUND',
    sub: 'No admit card matches this code',
    say: 'The code could not be matched to any card issued by the Board. It may be damaged, mistyped, or not from the Board’s portal.',
    next: ['Do not rely on this card yet.', 'Scan the QR code again, or type the code printed under it into the check.', `If it still fails, check the candidate’s roll number with the helpdesk on ${HELPLINE}.`],
    checks: [
      { ok: null, label: 'Genuine', text: 'The signature or the record could not be confirmed.' },
      { ok: null, label: 'On record', text: 'No card with this code was found.' },
      { ok: null, label: 'Current', text: 'Not checked.' },
    ],
  };
}

const mark = (ok: boolean | null): { icon: IconName; word: string } => (ok === true ? { icon: 'check-circle', word: 'Passed' } : ok === false ? { icon: 'x-circle', word: 'Failed' } : { icon: 'minus', word: 'Not confirmed' });

export default function Verify() {
  useDocTitle('Admit card check');
  const { token = '' } = useParams();
  const q = useApi<VerifyDoc>(`/api/v1/verify/${encodeURIComponent(token)}`, { anonymous: true, pollMs: (d, e) => (e && !d ? 10_000 : null) });
  const d = q.data;
  const notFound = q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400);
  const doc: VerifyDoc | undefined = d ?? (notFound ? { valid: false, status: 'UNKNOWN' } : undefined);
  const v = doc ? verdictOf(doc) : null;
  const invalidAt = doc?.invalidatedAt;

  return (
    <>
      <PageHead title="Admit card verification" crumbs={[{ label: 'Verify document', to: '/verify' }, { label: 'Result' }]} />
      <div className="wrap verify-page">
        {!doc && q.error ? (
          <Alert tone="warn" title="Verification is temporarily unavailable">
            <p>We could not reach the Board’s verification service. This does not mean the card is invalid, and nothing about the card has changed.</p>
            <p>This page tries again every ten seconds. If it keeps failing, note the roll number printed on the card and refer the candidate to the helpdesk on {HELPLINE}.</p>
            <Btn size="sm" variant="outline" icon="refresh" onClick={() => void q.reload()}>
              Try again now
            </Btn>
            {q.error instanceof ApiError && q.error.traceId ? <span className="mono muted" style={{ display: 'block', fontSize: '0.78rem', marginTop: 6 }}>Reference {q.error.traceId}</span> : null}
          </Alert>
        ) : null}

        {!doc && !q.error ? (
          <div className="vstat vstat-wait" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <div>
              <b>Checking with the Board’s server…</b>
              <span>The signature, the record and whether a newer card exists.</span>
            </div>
          </div>
        ) : null}

        {doc && v ? (
          <>
            <section className="vstat" data-tone={v.tone} role="status" aria-live="polite" aria-label={`${v.word}. ${v.sub}`}>
              <div className="vstat-top">
                <Icon name={v.icon} size={64} stroke={1.6} />
                <div>
                  <span className="vstat-word">{v.word}</span>
                  <span className="vstat-sub">{v.sub}</span>
                </div>
              </div>
              <p className="vstat-say">{v.say}</p>
            </section>
            {q.error ? (
              <Alert tone="warn" icon="wifi" className="reconnect">
                Could not re-check just now; this is the last answer received.
              </Alert>
            ) : null}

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
                        <span className="vsub">Because {reasonText(doc.reason)}</span>
                      </dd>
                    </div>
                  ) : null}
                </dl>
              </section>
            ) : null}

            <section className="vcard" aria-labelledby="v-checks">
              <h2 id="v-checks">What was checked</h2>
              <ol className="vchecks">
                {v.checks.map((c) => {
                  const m = mark(c.ok);
                  return (
                    <li key={c.label} data-ok={c.ok === null ? 'na' : c.ok ? 'yes' : 'no'}>
                      <Icon name={m.icon} size={22} />
                      <div>
                        <b>
                          {c.label} <span className="sr-only">{m.word}</span>
                        </b>
                        <span>{c.text}</span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </section>

            <div className="vactions">
              <LinkBtn to="/verify" size="lg" icon="qr">
                Scan another
              </LinkBtn>
              <Btn variant="outline" size="lg" icon="refresh" busy={q.refreshing} onClick={() => void q.reload()}>
                Check this card again
              </Btn>
            </div>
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
