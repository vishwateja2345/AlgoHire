import { useCallback, useEffect, useRef, useState } from 'react';
import { serverNow } from '../../lib/api';
import { fmtCount } from '../../lib/format';
import { useDebounced } from '../../lib/hooks';
import { Alert, Btn, Field } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { MAX_SKEW_SECONDS, departmentDigest, hasWebCrypto, hmacSha256Hex, stableStringify, verifyNotification } from './crypto';
import type { VerifyReport } from './crypto';
import type { FeedEntry } from './types';

const EXAMPLE_SECRET = 'example-secret-not-a-real-one';
const nowSeconds = (): number => Math.floor(serverNow() / 1000);

interface DigestCheck {
  ok: boolean;
  computed: string;
  received: string;
}

async function contentsCheck(raw: string): Promise<DigestCheck | null> {
  try {
    const b = JSON.parse(raw) as { posts?: unknown; digest?: unknown };
    if (!Array.isArray(b.posts) || typeof b.digest !== 'string') return null;
    const posts = b.posts.map((p: { postId?: unknown; selected?: unknown }) => ({
      postId: String(p.postId ?? ''),
      selected: (Array.isArray(p.selected) ? p.selected : []).map((s: { rollNo?: unknown; rank?: unknown; normalisedX100?: unknown }) => ({ rollNo: String(s.rollNo ?? ''), rank: Number(s.rank), normalisedX100: Number(s.normalisedX100) })),
    }));
    const computed = await departmentDigest(posts);
    return { ok: computed === b.digest, computed, received: b.digest };
  } catch {
    return null;
  }
}

/** Two hex strings one above the other, the first character where they part company marked. */
function Compare({ label, value, other }: { label: string; value: string; other: string | null }) {
  const at = other === null ? -1 : [...value].findIndex((c, i) => c !== other[i]);
  const cut = at >= 0 ? at : other !== null && value.length !== other.length ? Math.min(value.length, other.length) : -1;
  return (
    <div className="cmp-row">
      <span className="k">{label}</span>
      <code className="dg">
        {cut < 0 ? (
          value
        ) : (
          <>
            {value.slice(0, cut)}
            <mark>{value.slice(cut, cut + 1) || '·'}</mark>
            {value.slice(cut + 1)}
          </>
        )}
      </code>
    </div>
  );
}

export function VerifierPanel({ entries, secretFromApi, target }: { entries: FeedEntry[]; secretFromApi: string | null; target: { entry: FeedEntry; nonce: number } | null }) {
  const [body, setBody] = useState('');
  const [ts, setTs] = useState('');
  const [sig, setSig] = useState('');
  const [secret, setSecret] = useState('');
  const [reveal, setReveal] = useState(false);
  const [clock, setClock] = useState('');
  const [source, setSource] = useState('');
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [digest, setDigest] = useState<DigestCheck | null>(null);
  const [usedClock, setUsedClock] = useState<number | null>(null);
  const loaded = useRef(false);

  const load = useCallback(
    (e: FeedEntry) => {
      setBody(e.rawBody);
      setTs(e.timestamp !== null ? String(e.timestamp) : '');
      setSig(e.signature ?? '');
      setClock('');
      setSource(`Notification seq ${e.seq} (revision ${e.revision}) from your feed`);
      if (secretFromApi) setSecret(secretFromApi);
    },
    [secretFromApi],
  );

  // the newest notification is the sample until the user chooses another
  useEffect(() => {
    if (!loaded.current && entries.length) {
      loaded.current = true;
      load(entries[entries.length - 1]!);
    }
  }, [entries, load]);
  useEffect(() => {
    if (target) {
      loaded.current = true;
      load(target.entry);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.nonce]);
  useEffect(() => {
    if (secretFromApi && !secret) setSecret(secretFromApi);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secretFromApi]);

  const dBody = useDebounced(body, 250);
  const dTs = useDebounced(ts, 250);
  const dSig = useDebounced(sig, 250);
  const dSecret = useDebounced(secret, 250);
  const dClock = useDebounced(clock, 250);
  const clockValue = dClock.trim() === '' ? null : /^\d{1,12}$/.test(dClock.trim()) ? Number(dClock.trim()) : NaN;
  const missing = [!dBody && 'the raw body', !dTs.trim() && 'the timestamp', !dSig.trim() && 'the signature', !dSecret && 'the secret'].filter(Boolean) as string[];

  useEffect(() => {
    let alive = true;
    if (missing.length || Number.isNaN(clockValue)) {
      setReport(null);
      setDigest(null);
      return;
    }
    void (async () => {
      const now = clockValue ?? nowSeconds();
      const [r, d] = await Promise.all([verifyNotification({ secret: dSecret, timestamp: dTs, signature: dSig, rawBody: dBody, nowSeconds: now }), contentsCheck(dBody)]);
      if (!alive) return;
      setReport(r);
      setDigest(d);
      setUsedClock(now);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dBody, dTs, dSig, dSecret, clockValue]);

  const example = async () => {
    const posts = [
      { postId: 'example-P1', title: 'Example post', vacancies: 2, selected: [{ rollNo: 'SG26000001', name: 'Example Candidate', rank: 1, normalisedX100: 12345 }, { rollNo: 'SG26000002', name: 'Another Example', rank: 2, normalisedX100: 12211 }], added: ['SG26000001', 'SG26000002'], removed: [] as string[] },
    ];
    const raw = stableStringify({ eventId: '00000000-0000-4000-8000-00000000e001', seq: 1, kind: 'SELECTION_LIST', exam: 'example-exam', revision: 1, reason: 'Initial publication', publishedAt: new Date(serverNow()).toISOString(), department: { id: 'dept-example', name: 'Example Department' }, posts, digest: await departmentDigest(posts) });
    const stamp = String(nowSeconds());
    setBody(raw);
    setTs(stamp);
    setSig(`v1=${await hmacSha256Hex(EXAMPLE_SECRET, `${stamp}.${raw}`)}`);
    setSecret(EXAMPLE_SECRET);
    setReveal(true);
    setClock('');
    setSource('Worked example made up in your browser. It is not your department’s data, and its secret is not a real one.');
  };
  const tamper = () => {
    setBody((b) => (/"rank":\d+/.test(b) ? b.replace(/("rank":)(\d+)/, (_m, k: string, d: string) => `${k}${Number(d) + 1}`) : `${b} `));
    setSource((s) => (s.endsWith('(body altered)') ? s : `${s ? `${s} ` : ''}(body altered)`));
  };

  const bytes = new TextEncoder().encode(body).length;
  const signed = ts.trim() && body ? `${ts.trim()}.${body}` : '';
  const verdict = report?.verdict;
  const ok = verdict === 'VALID';

  return (
    <div className="vfy">
      <div className="vfy-inputs stack">
        <p className="lede-sm">
          Paste a notification exactly as your endpoint received it, with its headers and your shared secret. The check runs here, in your browser, and follows the platform’s published procedure: nothing you paste is sent anywhere.
        </p>
        <div className="row vfy-load">
          {entries.length ? (
            <label className="row" style={{ gap: 8 }}>
              <span className="small">Load from my feed</span>
              <select
                aria-label="Load a notification from your feed"
                value=""
                onChange={(e) => {
                  const hit = entries.find((x) => String(x.seq) === e.target.value);
                  if (hit) load(hit);
                }}
              >
                <option value="">choose…</option>
                {[...entries].reverse().map((e) => (
                  <option key={e.seq} value={e.seq}>
                    seq {e.seq} · revision {e.revision}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <Btn size="sm" variant="outline" onClick={() => void example()}>
            Worked example
          </Btn>
          <Btn size="sm" variant="outline" disabled={!body} onClick={tamper}>
            Alter one digit of the body
          </Btn>
        </div>
        {source ? (
          <p className="small muted" style={{ margin: 0 }}>
            <Icon name="info" size={14} style={{ verticalAlign: '-2px' }} /> {source}
          </p>
        ) : null}

        <Field label="Raw body" hint={`The exact bytes of the request body${body ? ` (${fmtCount(bytes)} bytes)` : ''}. Re-formatted JSON will not verify.`}>
          <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={7} spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        </Field>
        <div className="fgrid">
          <Field label="x-ph-timestamp" hint="Unix seconds when the platform signed this copy">
            <input value={ts} inputMode="numeric" onChange={(e) => setTs(e.target.value)} className="mono" autoComplete="off" />
          </Field>
          <Field label="Receiver’s clock" hint="Unix seconds. Empty = this device’s clock, corrected to the server’s." error={Number.isNaN(clockValue) ? 'Digits only, in seconds' : undefined}>
            <input value={clock} inputMode="numeric" placeholder={String(nowSeconds())} onChange={(e) => setClock(e.target.value)} className="mono" autoComplete="off" />
          </Field>
        </div>
        <Field label="x-ph-signature" hint="v1= followed by 64 hex characters">
          <input value={sig} onChange={(e) => setSig(e.target.value)} className="mono" spellCheck={false} autoComplete="off" />
        </Field>
        <Field label="Your department’s secret" hint={secretFromApi ? 'Filled from your account.' : 'Shown once when your department was registered; the portal does not keep it. It stays in this page and is never sent anywhere.'}>
          {(id) => (
            <div className="secret-row">
              <input id={id} type={reveal ? 'text' : 'password'} value={secret} onChange={(e) => setSecret(e.target.value)} className="mono" spellCheck={false} autoComplete="off" />
              <button type="button" className="linkbtn" aria-pressed={reveal} onClick={() => setReveal((r) => !r)}>
                {reveal ? 'Hide' : 'Show'}
              </button>
            </div>
          )}
        </Field>
      </div>

      <div className="vfy-out stack" aria-live="polite">
        {!hasWebCrypto() ? (
          <Alert tone="info" title="Plain-JavaScript mode">
            This address is not https or localhost, so the browser withholds WebCrypto. The same HMAC-SHA256 is computed by code in this page; the result is identical.
          </Alert>
        ) : null}

        {!report ? (
          <div className="verdict idle" role="status">
            <Icon name="shield" size={26} />
            <div>
              <b>Nothing to check yet</b>
              <p>{Number.isNaN(clockValue) ? 'Fix the receiver’s clock first.' : `Still needed: ${missing.join(', ')}.`}</p>
            </div>
          </div>
        ) : (
          <>
            <div className={`verdict ${ok ? 'ok' : 'bad'}`} role="status">
              <Icon name={ok ? 'check-circle' : 'x-circle'} size={30} />
              <div>
                <b>{ok ? 'VALID' : 'INVALID'}</b>
                <p>
                  {verdict === 'VALID' && 'The signature matches and the timestamp is inside the 5-minute window. A receiver would accept this notification.'}
                  {verdict === 'BAD_SIGNATURE' && 'The computed signature differs from the one received. The body, the timestamp or the secret is not what was signed, or the body was re-formatted. A receiver answers 401.'}
                  {verdict === 'STALE_TIMESTAMP' && 'The signature is genuine, but its timestamp is outside the 5-minute window, so a receiver rejects it as a possible replay. Pulled copies are signed afresh each time: pull again for a current timestamp.'}
                  {verdict === 'MALFORMED_TIMESTAMP' && 'x-ph-timestamp must be whole unix seconds: digits only.'}
                  {verdict === 'MISSING' && 'A timestamp and a signature are needed.'}
                </p>
              </div>
            </div>

            <div className="cmp">
              <h4>The signature, recomputed</h4>
              <p className="small muted" style={{ margin: '0 0 8px' }}>
                v1= + hex( HMAC-SHA256( secret, timestamp + &quot;.&quot; + raw body ) )
              </p>
              <Compare label="Received" value={report.received} other={report.computed} />
              {report.computed ? <Compare label="Computed" value={report.computed} other={report.received} /> : null}
              <p className="small" style={{ margin: '8px 0 0' }}>
                {report.matches ? (
                  <>
                    <Icon name="check" size={14} stroke={2.4} style={{ color: 'var(--green-600)', verticalAlign: '-2px' }} /> Identical, compared in constant time.
                  </>
                ) : report.computed ? (
                  <>
                    <Icon name="x" size={14} stroke={2.4} style={{ color: 'var(--red-600)', verticalAlign: '-2px' }} /> They part at character {report.firstDiff + 1} (marked).
                  </>
                ) : null}
              </p>
              {signed ? (
                <p className="small muted" style={{ margin: '6px 0 0', overflowWrap: 'anywhere' }}>
                  Signed string: <code>{signed.length > 90 ? `${signed.slice(0, 90)}…` : signed}</code> ({fmtCount(new TextEncoder().encode(signed).length)} bytes)
                </p>
              ) : null}
            </div>

            <div className="cmp">
              <h4>Replay window</h4>
              {report.skewSeconds === null ? (
                <p className="small muted" style={{ margin: 0 }}>
                  Needs a numeric timestamp.
                </p>
              ) : (
                <p style={{ margin: 0 }}>
                  {report.withinWindow ? <Icon name="check" size={16} stroke={2.4} style={{ color: 'var(--green-600)', verticalAlign: '-3px' }} /> : <Icon name="x" size={16} stroke={2.4} style={{ color: 'var(--red-600)', verticalAlign: '-3px' }} />}{' '}
                  <span className="mono">
                    {usedClock} − {ts.trim()} = {report.skewSeconds > 0 ? '+' : ''}
                    {fmtCount(report.skewSeconds)} s
                  </span>{' '}
                  {report.withinWindow ? `is within ±${MAX_SKEW_SECONDS} s.` : `is outside ±${MAX_SKEW_SECONDS} s: rejected.`}
                </p>
              )}
            </div>

            <div className="cmp">
              <h4>The lists inside the body</h4>
              {digest ? (
                <>
                  <p className="small muted" style={{ margin: '0 0 8px' }}>
                    The notification carries a digest of its own lists: sha256 of the rolls, ranks and marks per post. It proves the lists were not changed after the Board computed them; it does not prove who sent them, which is the signature’s job.
                  </p>
                  <Compare label="In the body" value={digest.received} other={digest.computed} />
                  <Compare label="Recomputed" value={digest.computed} other={digest.received} />
                </>
              ) : (
                <p className="small muted" style={{ margin: 0 }}>
                  The body is not a notification (no posts or digest to recompute).
                </p>
              )}
            </div>
          </>
        )}

        <details className="how">
          <summary>What your receiver does, in order</summary>
          <ol>
            <li>Take the raw request bytes. Do not parse and re-serialise the JSON: the signature covers the exact bytes.</li>
            <li>Recompute the signature with your secret and compare it with <code>x-ph-signature</code> in constant time. On any difference answer 401.</li>
            <li>Reject a timestamp more than 5 minutes from your own clock (answer 401).</li>
            <li>De-duplicate on <code>x-ph-event-id</code>: the platform delivers at least once, so answer 2xx to a repeat without applying it twice.</li>
            <li>Apply in <code>x-ph-seq</code> order. If seq jumps (you hold 4 and receive 6) pull the feed with <code>afterSeq=4</code>.</li>
            <li>Answer 2xx only after the notification is stored durably. Anything else is retried.</li>
          </ol>
          <pre className="json" tabIndex={0} aria-label="The same check in Node.js">{`const expected = 'v1=' + crypto.createHmac('sha256', secret)
  .update(timestamp + '.' + rawBody).digest('hex');
const a = Buffer.from(expected), b = Buffer.from(signature);
if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return res.sendStatus(401);`}</pre>
        </details>
      </div>
    </div>
  );
}
