import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Btn } from '../../ui/comp';
import { loadQrReader } from './card-qr';

function cameraError(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Allow camera access in your browser settings, or choose a QR image.';
  }
  if (name === 'NotFoundError' || name === 'NotReadableError') {
    return 'No camera is available. Choose a QR image or check whether another app is using the camera.';
  }
  return 'The camera could not start. Choose a QR image or paste the link.';
}

const SCAN_INTERVAL_MS = 180;

/** `keepOpen`: the camera stays on after a code is accepted (a desk checking one candidate after another); the caller ignores a card it has just read. `children` sit between the preview and the buttons, so the answer is in view with the camera. */
export default function VerifyCamera({ onCode, onClose, onChooseImage, keepOpen, children }: { onCode: (code: string) => boolean; onClose: () => void; onChooseImage: () => void; keepOpen?: boolean; children?: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const guideRef = useRef<HTMLSpanElement>(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const keepOpenRef = useRef(keepOpen);
  keepOpenRef.current = keepOpen;
  const [ready, setReady] = useState(false);
  const [wrongCode, setWrongCode] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const panel = panelRef.current;
    const video = videoRef.current;
    const guide = guideRef.current;
    if (!panel || !video || !guide) return;
    const scrollFrame = window.requestAnimationFrame(() => {
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: 'start', behavior: 'instant' });
    });

    let closed = false;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    let read: Awaited<ReturnType<typeof loadQrReader>> | undefined;
    let frame = 0;
    let framesWithoutCode = 0;

    function stop() {
      closed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
      if (video) video.srcObject = null;
    }

    function fail(message: string) {
      if (closed) return;
      stop();
      setError(message);
    }

    function schedule() {
      window.clearTimeout(timer);
      if (!closed && !document.hidden && read) timer = window.setTimeout(scan, SCAN_INTERVAL_MS);
    }

    function scan() {
      if (closed || document.hidden || !video || !guide || !read) return;
      const { videoWidth, videoHeight, clientWidth, clientHeight } = video;
      if (video.readyState >= video.HAVE_CURRENT_DATA && videoWidth && videoHeight && clientWidth && clientHeight) {
        // Match object-fit: contain. Prefer the guide and periodically read the complete camera frame.
        const fullPreview = frame++ % 4 === 3;
        const scale = Math.min(clientWidth / videoWidth, clientHeight / videoHeight);
        const width = fullPreview ? videoWidth : Math.min(videoWidth, guide.clientWidth * 1.2 / scale);
        const height = fullPreview ? videoHeight : Math.min(videoHeight, guide.clientHeight * 1.2 / scale);
        try {
          const code = read(video, videoWidth, videoHeight, {
            x: (videoWidth - width) / 2, y: (videoHeight - height) / 2, width, height,
          });
          if (code) {
            const accepted = onCodeRef.current(code);
            if (accepted && !keepOpenRef.current) {
              stop();
              return;
            }
            framesWithoutCode = 0;
            setWrongCode(!accepted);
          } else if (++framesWithoutCode === 8) {
            setWrongCode(false);
          }
        } catch {
          fail('The camera image could not be read. Choose a QR image or paste the link.');
          return;
        }
      }
      schedule();
    }

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        fail('Camera access is unavailable here. Use HTTPS or choose a QR image.');
        return;
      }
      try {
        const capture = navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 15 } },
          audio: false,
        }).then((active) => {
          if (closed) {
            active.getTracks().forEach((track) => track.stop());
            return;
          }
          stream = active;
          active.getVideoTracks()[0]?.addEventListener('ended', () => {
            fail('Camera access ended. Open the scanner again or choose a QR image.');
          }, { once: true });
        });
        [, read] = await Promise.all([capture, loadQrReader(960)]);
        if (closed || !video || !stream) return;
        video.srcObject = stream;
        await video.play();
        if (closed) return;
        setReady(true);
        document.addEventListener('visibilitychange', schedule);
        schedule();
      } catch (cause) {
        fail(cameraError(cause));
      }
    }

    void start();
    return () => {
      window.cancelAnimationFrame(scrollFrame);
      stop();
    };
  }, []);

  return (
    <div ref={panelRef} className="vscanner" role="region" aria-label="Admit card scanner" tabIndex={-1} onKeyDown={(event) => {
      if (event.key === 'Escape') onClose();
    }}>
      {error ? <Alert tone="warn" role="alert">{error}</Alert> : (
        <>
          <div className="vscanner-preview" data-ready={ready}>
            <video ref={videoRef} muted playsInline aria-label="Camera preview" />
            <span ref={guideRef} className="vscanner-guide" aria-hidden="true" />
            {!ready ? <span className="spinner vscanner-starting" aria-hidden="true" /> : null}
          </div>
          {wrongCode ? (
            <Alert tone="warn" title="Unrecognised QR code" role="alert">
              Scan the QR code printed on a ParikshaHub admit card.
            </Alert>
          ) : (
            <p className="vfoot small" role="status">{ready ? `Hold the admit card’s QR code inside the frame.${keepOpen ? ' The camera stays on for the next candidate.' : ''}` : 'Starting the camera…'}</p>
          )}
        </>
      )}
      {children}
      <div className="vscanner-actions">
        <Btn variant="outline" onClick={onClose}>{error ? 'Close scanner' : 'Stop camera'}</Btn>
        <Btn variant="outline" onClick={onChooseImage}>Choose a QR image</Btn>
      </div>
    </div>
  );
}
