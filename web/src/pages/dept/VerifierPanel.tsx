import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { serverNow } from '../../lib/api';
import { fmtCount } from '../../lib/format';
import { useDebounced, useNow } from '../../lib/hooks';
import { useTechnicalNames } from '../../lib/labels';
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

/** Two hex strings one above the other, the first character where they part company underlined. */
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

function Check({ ok, children }: { ok: boolean | null; children: ReactNode }) {
  return (
    <li className={ok === false ? 'bad' : ''}>
      <Icon name={ok === false ? 'x' : 'check'} size={16} stroke={2.2} />
      <span>{children}</span>
    </li>
  );
}

export function VerifierPanel({ entries, secretFromApi, target, onPull }: { entries: FeedEntry[]; secretFromApi: string | null; target: { entry: FeedEntry; nonce: number } | null; onPull?: () => Promise<void> }) {
  const [tech] = useTechnicalNames();
  const [body, setBody] = useState('');
  const [ts, setTs] = useState('');
  const [sig, setSig] = useState('');
  const [secret, setSecret] = useState('');
  const [reveal, setReveal] = useState(false);
  const [clock, setClock] = useState('');
  const [source, setSource] = useState('');
  const [loadedSeq, setLoadedSeq] = useState<number | null>(null);
  const [refreshSeq, setRefreshSeq] = useState<number | null>(null);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [digest, setDigest] = useState<DigestCheck | null>(null);
  const [usedClock, setUsedClock] = useState<number | null>(null);
  const [bodyOpen, setBodyOpen] = useState<boolean | null>(null);
  const loaded = useRef(false);
  const tick = useNow(15_000);

  useEffect(() => setBodyOpen(null), [tech]);

  const load = useCallback(
    (e: FeedEntry) => {
      setBody(e.rawBody);
      setTs(e.timestamp !== null ? String(e.timestamp) : '');
      setSig(e.signature ?? '');
      setClock('');
      setLoadedSeq(e.seq);
      setSource(`Notification ${e.seq} (revision ${e.revision}) from your notifications`);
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
  // after "pull a fresh copy": reload the same notification from the new answer
  useEffect(() => {
    if (refreshSeq === null) return;
    const hit = entries.find((e) => e.seq === refreshSeq);
    if (hit && String(hit.timestamp ?? '') !== ts.trim()) {
      load(hit);
      setRefreshSeq(null);
    }
  }, [entries, refreshSeq, ts, load]);

  const dBody = useDebounced(body, 250);
  const dTs = useDebounced(ts, 250);
  const dSig = useDebounced(sig, 250);
  const dSecret = useDebounced(secret, 250);
  const dClock = useDebounced(clock, 250);
  const clockValue = dClock.trim() === '' ? null : /^\d{1,12}$/.test(dClock.trim()) ? Number(dClock.trim()) : NaN;
  const missing = [!dBody && 'the message body', !dTs.trim() && 'the time stamp', !dSig.trim() && 'the signature', !dSecret && 'the shared secret'].filter(Boolean) as string[];
  const deviceNow = Math.floor(tick / 1000);

  useEffect(() => {
    let alive = true;
    if (missing.length || Number.isNaN(clockValue)) {
      setReport(null);
      setDigest(null);
      return;
    }
    void (async () => {
      const now = clockValue ?? deviceNow;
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
  }, [dBody, dTs, dSig, dSecret, clockValue, clockValue === null ? deviceNow : 0]);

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
    setLoadedSeq(null);
    setSource('A worked example made up in your browser. It is not your department’s data, and its secret is not a real one.');
  };
  const tamper = () => {
    setBody((b) => (/"rank":\d+/.test(b) ? b.replace(/("rank":)(\d+)/, (_m, k: string, d: string) => `${k}${Number(d) + 1}`) : `${b} `));
    setSource((s) => (s.endsWith('(message altered)') ? s : `${s ? `${s} ` : ''}(message altered)`));
  };
  const pull = async () => {
    if (!onPull || loadedSeq === null) return;
    setRefreshSeq(loadedSeq);
    await onPull();
  };

  const bytes = new TextEncoder().encode(body).length;
  const signed = ts.trim() && body ? `${ts.trim()}.${body}` : '';
  const verdict = report?.verdict;
  const ok = verdict === 'VALID';
  const isExample = loadedSeq === null && source.startsWith('A worked example');
  const names = (n: string) => (tech ? ` (${n})` : '');

  return (
    <div className="vfy">
      <div className="vfy-inputs stack">
        <p className="lede-sm">
          Paste a notification exactly as your server received it, with the signature that came with it and the shared secret the Board gave your department. The check runs here, in your browser, by the Board’s published method; nothing you paste is sent anywhere.
        </p>
        <div className="row vfy-load">
          {entries.length ? (
            <label className="row" style={{ gap: 8 }}>
              <span className="small">Load from my notifications</span>
              <select
                aria-label="Load a notification from your notifications"
                value=""
                onChange={(e) => {
                  const hit = entries.find((x) => String(x.seq) === e.target.value);
                  if (hit) load(hit);
                }}
              >
                <option value="">choose…</option>
                {[...entries].reverse().map((e) => (
                  <option key={e.seq} value={e.seq}>
                    Notification {e.seq} (revision {e.revision})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <Btn size="sm" variant="outline" onClick={() => void example()}>
            Worked example
          </Btn>
          <Btn size="sm" variant="outline" disabled={!body} onClick={tamper}>
            Alter the message to see it fail
          </Btn>
        </div>
        {source ? (
          <p className="small muted" style={{ margin: 0 }}>
            {source}
          </p>
        ) : null}

        <details
          className="more"
          open={bodyOpen ?? (tech || entries.length === 0)}
          onToggle={(e) => setBodyOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>Message body{body ? ` (${fmtCount(bytes)} bytes)` : ''}</summary>
          <Field label="Text of the message" hint="The exact text that was received. Text that has been re-formatted will not verify.">
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={7} spellCheck={false} autoCapitalize="off" autoCorrect="off" />
          </Field>
        </details>
        <Field label={`Time stamp${names('x-ph-timestamp')}`} hint="Seconds since 1 January 1970 (UTC) at which the Board signed this copy.">
          <input value={ts} inputMode="numeric" onChange={(e) => setTs(e.target.value)} className="mono" autoComplete="off" />
        </Field>
        <Field label={`Signature${names('x-ph-signature')}`} hint="v1= followed by 64 characters.">
          <input value={sig} onChange={(e) => setSig(e.target.value)} className="mono" spellCheck={false} autoComplete="off" />
        </Field>
        <Field
          label="Your department’s shared secret"
          hint={secretFromApi && !isExample ? 'Filled in from your account.' : isExample ? 'The example’s own secret; it is not a real one.' : 'Shown once when your department was registered; the portal does not keep it. If it is lost, ask the Board to issue a new one (the old one stops working).'}
        >
          {(id) => (
            <div className="secret-row">
              <input id={id} type={reveal ? 'text' : 'password'} value={secret} onChange={(e) => setSecret(e.target.value)} className="mono" spellCheck={false} autoComplete="off" />
              <button type="button" className="linkbtn" aria-pressed={reveal} onClick={() => setReveal((r) => !r)}>
                {reveal ? 'Hide' : 'Show'}
              </button>
            </div>
          )}
        </Field>
        <details className="more">
          <summary>Check against a different clock</summary>
          <Field label="Receiver’s clock" hint={`Seconds since 1 January 1970. Empty means this device’s clock, corrected to the server’s (now ${nowSeconds()}).`} error={Number.isNaN(clockValue) ? 'Digits only, in seconds' : undefined}>
            <input value={clock} inputMode="numeric" placeholder={String(nowSeconds())} onChange={(e) => setClock(e.target.value)} className="mono" autoComplete="off" />
          </Field>
        </details>
      </div>

      <div className="vfy-out stack" aria-live="polite">
        {!hasWebCrypto() ? (
          <Alert tone="info" title="Checking without the browser’s built-in cryptography">
            This address is not https, so the browser withholds its cryptography functions. The same HMAC-SHA256 is computed by code in this page; the result is identical.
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
                <b>{ok ? 'Valid' : 'Not valid'}</b>
                <p>
                  {verdict === 'VALID' && 'The signature matches and the time stamp is inside the 5-minute window. A receiver would accept this notification.'}
                  {verdict === 'BAD_SIGNATURE' && 'The computed signature differs from the one received. The body, the time stamp or the secret is not what was signed, or the body was re-formatted. A receiver would refuse it (401).'}
                  {verdict === 'STALE_TIMESTAMP' && 'The signature is genuine, but its time stamp is more than 5 minutes from the receiver’s clock, so a receiver refuses it as a possible replay.'}
                  {verdict === 'MALFORMED_TIMESTAMP' && 'The time stamp must be whole seconds: digits only.'}
                  {verdict === 'MISSING' && 'A time stamp and a signature are needed.'}
                </p>
                {verdict === 'STALE_TIMESTAMP' && loadedSeq !== null && onPull ? (
                  <Btn size="sm" variant="outline" icon="refresh" onClick={() => void pull()}>
                    Pull a fresh copy of notification {loadedSeq}
                  </Btn>
                ) : null}
              </div>
            </div>

            <ul className="checks" aria-label="What was checked">
              <Check ok={report.computed ? report.matches : null}>{report.matches ? 'The computed signature is identical to the one received (compared in constant time).' : 'The computed signature differs from the one received.'}</Check>
              <Check ok={report.skewSeconds === null ? null : !!report.withinWindow}>
                {report.skewSeconds === null ? (
                  'The time stamp could not be read.'
                ) : (
                  <>
                    Receiver’s clock minus time stamp: <span className="mono">{usedClock} − {ts.trim()} = {report.skewSeconds > 0 ? '+' : ''}{fmtCount(report.skewSeconds)} s</span>, {report.withinWindow ? `inside ±${MAX_SKEW_SECONDS} s.` : `outside ±${MAX_SKEW_SECONDS} s: refused.`}
                  </>
                )}
              </Check>
              {digest ? <Check ok={digest.ok}>{digest.ok ? 'The lists inside the message match the fingerprint that came with them.' : 'The lists inside the message do not match the fingerprint that came with them.'}</Check> : null}
            </ul>

            <div className="cmp">
              <h4>The signature, computed and received</h4>
              <p className="small muted" style={{ margin: '0 0 8px' }}>
                v1= + HMAC-SHA256( secret, time stamp + “.” + message body ), written in hexadecimal.
              </p>
              <Compare label="Received" value={report.received} other={report.computed} />
              {report.computed ? <Compare label="Computed" value={report.computed} other={report.received} /> : null}
              {!report.matches && report.computed ? (
                <p className="small" style={{ margin: '8px 0 0' }}>
                  They part at character {report.firstDiff + 1} (underlined).
                </p>
              ) : null}
              {signed ? (
                <p className="small muted" style={{ margin: '6px 0 0', overflowWrap: 'anywhere' }}>
                  Signed text: <code>{signed.length > 90 ? `${signed.slice(0, 90)}…` : signed}</code> ({fmtCount(new TextEncoder().encode(signed).length)} bytes)
                </p>
              ) : null}
            </div>

            {digest && !digest.ok ? (
              <div className="cmp">
                <h4>The lists inside the message</h4>
                <Compare label="With the lists" value={digest.received} other={digest.computed} />
                <Compare label="Recomputed" value={digest.computed} other={digest.received} />
              </div>
            ) : null}
          </>
        )}

        <details className="more">
          <summary>What your receiver does, in order</summary>
          <ol className="how">
            <li>Take the message exactly as it arrived. Do not parse it and save it again: the signature covers the exact characters.</li>
            <li>Compute the signature with your shared secret and compare it with the one received, in constant time. If they differ, refuse it (401).</li>
            <li>Refuse a time stamp more than 5 minutes from your own clock (401), so that a captured message cannot be replayed later.</li>
            <li>Ignore a notification you have already applied. The Board delivers at least once, so the same notification can arrive twice; answer with a success code without applying it again.</li>
            <li>Apply notifications in numbered order. If the number jumps (you hold 4 and receive 6), ask for everything after 4 before applying 6.</li>
            <li>Answer with a success code only after the notification is stored safely. Anything else is tried again.</li>
          </ol>
          {tech ? (
            <pre className="json" tabIndex={0} aria-label="The same check in Node.js">{`const expected = 'v1=' + crypto.createHmac('sha256', secret)
  .update(timestamp + '.' + rawBody).digest('hex');
const a = Buffer.from(expected), b = Buffer.from(signature);
if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return res.sendStatus(401);
// de-duplicate on the x-ph-event-id header, apply in x-ph-seq order`}</pre>
          ) : null}
        </details>
      </div>
    </div>
  );
}
