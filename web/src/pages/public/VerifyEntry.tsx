import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDocTitle } from '../../lib/hooks';
import { MOCK } from '../../lib/mockflag';
import { Alert, Btn, Field } from '../../ui/comp';
import { HELPLINE, PageHead } from '../../ui/shell';
import { readQrImage } from './card-qr';
import { tokenFrom } from './card-token';
import VerifyCamera from './VerifyCamera';
import './verify.css';

export default function VerifyEntry() {
  useDocTitle('Verify an admit card');
  const nav = useNavigate();
  const location = useLocation();
  const openScanner = (location.state as { openScanner?: boolean } | null)?.openScanner === true;
  const [text, setText] = useState('');
  const [touched, setTouched] = useState(false);
  const [scanning, setScanning] = useState(openScanner);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const token = tokenFrom(text, MOCK);
  const canPaste = typeof navigator !== 'undefined' && !!navigator.clipboard?.readText;
  const error = touched && !token ? 'Enter an admit card link or the full code printed below its QR.' : undefined;

  useEffect(() => () => { request.current++; }, []);

  useEffect(() => {
    if (openScanner) nav(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [openScanner, location.pathname, location.search, nav]);

  function openVerification(code: string, scanned = false): boolean {
    const candidate = tokenFrom(code, MOCK);
    if (!candidate) return false;
    request.current++;
    setReading(false);
    setScanning(false);
    nav(`/v/${encodeURIComponent(candidate)}`, { state: { scanned } });
    return true;
  }

  function closeCamera() {
    setScanning(false);
    window.requestAnimationFrame(() => document.getElementById('admit-card-camera-toggle')?.focus());
  }

  const chooseImage = () => fileInput.current?.click();

  const go = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    openVerification(text);
  };
  const paste = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) { setText(t); setProblem(''); }
      else setProblem('The clipboard is empty. Copy the link or code first.');
    } catch {
      setProblem('Clipboard access was blocked. Paste or type the link or code in the field.');
    }
  };

  async function readImage(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const current = ++request.current;
    setScanning(false);
    setReading(true);
    setProblem('');
    try {
      const code = await readQrImage(file, (value) => tokenFrom(value, MOCK) !== null);
      if (request.current !== current) return;
      if (!code) setProblem('No QR code was found. Try a clearer image that shows the whole code.');
      else if (!openVerification(code, true)) setProblem('This QR code does not contain a ParikshaHub admit card link or code.');
    } catch (cause) {
      if (request.current === current) setProblem(cause instanceof Error ? cause.message : 'We could not read this image.');
    } finally {
      if (request.current === current) setReading(false);
    }
  }

  return (
    <>
      <PageHead
        title="Verify an admit card"
        crumbs={[{ label: 'Verify document' }]}
        lede="Check whether an admit card is genuine and current. Anyone can check a card without signing in."
      />
      <div className="wrap verify-page">
        <section className="vcard vfind" aria-labelledby="v-find">
          <h2 id="v-find">Scan the QR code</h2>
          <p>Use your camera or choose a photo of the code. The page reads the image on your device.</p>
          {!scanning ? (
            <div className="vactions">
              <Btn id="admit-card-camera-toggle" size="lg" aria-controls="admit-card-camera" disabled={reading} onClick={() => {
                setProblem('');
                setScanning(true);
              }}>
                Scan with camera
              </Btn>
              <Btn variant="outline" size="lg" busy={reading} onClick={chooseImage}>
                Choose a QR image
              </Btn>
            </div>
          ) : null}
          <input ref={fileInput} type="file" accept="image/*" aria-label="Choose a QR image" hidden onChange={(event) => void readImage(event)} />
          <div id="admit-card-camera">
            {scanning ? <VerifyCamera onCode={(code) => openVerification(code, true)} onClose={closeCamera} onChooseImage={chooseImage} /> : null}
          </div>
          {problem ? <Alert tone="warn" role="alert" className="vscanner-problem">{problem}</Alert> : null}
          <form className="form" onSubmit={go} noValidate>
            <Field label="Admit card link or code" hint="Use the full link or the code printed below the QR." error={error}>
              <input value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url" placeholder="Paste link or code" aria-invalid={error ? true : undefined} />
            </Field>
            <div className="vactions">
              <Btn type="submit" size="lg">
                Check this card
              </Btn>
              {canPaste ? (
                <Btn variant="outline" size="lg" onClick={() => void paste()}>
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

        <p className="muted small vfoot">
          The result says where and when the card admits someone, and never shows a name, roll number or photograph. If the check cannot be completed it says so, and that never means the card is invalid. Helpline {HELPLINE}.
        </p>
      </div>
    </>
  );
}
