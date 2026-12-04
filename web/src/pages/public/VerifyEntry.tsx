import { useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useDocTitle } from '../../lib/hooks';
import { MOCK } from '../../lib/mockflag';
import { Btn, Field } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { HELPLINE, PageHead } from '../../ui/shell';
import './verify.css';

/** Accept a pasted link (…/v/<token>) or the bare code printed under the QR. */
export function tokenFrom(input: string): string {
  const t = input.trim();
  const m = /\/v\/([^/?#\s]+)/.exec(t);
  let tok = m ? m[1]! : t;
  try {
    tok = decodeURIComponent(tok);
  } catch {
    /* keep it as typed */
  }
  return tok.replace(/\s+/g, '');
}

export default function VerifyEntry() {
  useDocTitle('Verify an admit card');
  const nav = useNavigate();
  const [text, setText] = useState('');
  const [touched, setTouched] = useState(false);
  const token = tokenFrom(text);
  const canPaste = typeof navigator !== 'undefined' && !!navigator.clipboard?.readText;
  const error = touched && !token ? 'Paste the link from the QR code, or type the code printed under it.' : undefined;

  const go = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (token) nav(`/v/${encodeURIComponent(token)}`);
  };
  const paste = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) setText(t);
    } catch {
      /* permission refused: the field still works by hand */
    }
  };

  return (
    <>
      <PageHead
        title="Verify an admit card"
        crumbs={[{ label: 'Verify document' }]}
        lede="Check whether an admit card is genuine and still current. No sign-in, and nothing personal is shown."
      />
      <div className="wrap verify-page">
        <section className="vcard vfind" aria-labelledby="v-find">
          <h2 id="v-find">Scan or paste</h2>
          <p>
            Point a phone camera at the QR code on the admit card: the check opens by itself. If you only have the link, or the code printed under the QR, paste it here.
          </p>
          <form className="form" onSubmit={go} noValidate>
            <Field label="Link or code" hint="For example the whole link, or the code under the QR" error={error}>
              <input value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url" placeholder="Paste the link or the code" aria-invalid={error ? true : undefined} />
            </Field>
            <div className="vactions">
              <Btn type="submit" size="lg" iconRight="arrow-right">
                Check this card
              </Btn>
              {canPaste ? (
                <Btn variant="outline" size="lg" icon="copy" onClick={() => void paste()}>
                  Paste from clipboard
                </Btn>
              ) : null}
            </div>
          </form>
          {MOCK ? (
            <p className="muted small" style={{ marginTop: 14 }}>
              Sandbox examples:{' '}
              {[
                ['valid', 'valid'],
                ['replaced', 'replaced'],
                ['withdrawn', 'withdrawn'],
                ['not found', 'unknown'],
              ].map(([label, t], i) => (
                <span key={t}>
                  {i ? ' · ' : ''}
                  <button type="button" className="linkbtn" onClick={() => nav(`/v/${t}-demo-token`)}>
                    {label}
                  </button>
                </span>
              ))}
            </p>
          ) : null}
        </section>

        <section className="vcard" aria-labelledby="v-what">
          <h2 id="v-what">What is checked</h2>
          <ol className="vchecks">
            <li>
              <Icon name="fingerprint" size={22} />
              <div>
                <b>Genuine</b>
                <span>The code carries the Board’s signature. Nobody else can make one that passes, and an altered code fails.</span>
              </div>
            </li>
            <li>
              <Icon name="file-check" size={22} />
              <div>
                <b>On record</b>
                <span>The Board’s records contain this exact admit card, issued for a real seat.</span>
              </div>
            </li>
            <li>
              <Icon name="shield-check" size={22} />
              <div>
                <b>Current</b>
                <span>No newer version has been issued, and the application has not been withdrawn. A replaced card shows REPLACED here at once.</span>
              </div>
            </li>
          </ol>
          <p className="muted small">
            The answer says where and when the card admits someone, never a name, photograph or roll number. If the check cannot be completed it says so, and that never means the card is invalid. Helpline {HELPLINE}.
          </p>
        </section>
      </div>
    </>
  );
}
