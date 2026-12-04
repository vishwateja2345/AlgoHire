/* The admit card as a document: an A4 sheet laid out like the PDF the Board issues, zone for zone (same labels, same order, same wording).
   Everything on the sheet is sized in points, as in the PDF, so the sheet is the same object at any width: the page only scales it.
   Three ways to see it: `FitSheet` (the page: scaled to the screen, with a size switch), `PrintCopy` (the copy that browser printing uses),
   and `Sheet` itself. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create as qrCreate } from 'qrcode';
import { Emblem } from '../../ui/graphics';
import { ADMISSION_NOTICE, DECLARATION, instructionList, minutesText } from './admit-helpers';
import type { CardTimes } from './admit-helpers';

export interface SheetData {
  board: string;
  examLine: string;
  rollNo: string;
  name: string;
  dob: string;
  /** printed as written; the cell is left out when empty */
  category: string;
  photoUrl: string | null;
  photoAlt: string;
  arrangements: string;
  /** "Sat 12 Dec 2026" */
  dateText: string;
  shiftLabel: string;
  seatNo: string;
  times: CardTimes;
  centre: { name: string; address: string; district: string; code: string };
  /** what the QR carries, and the code under it; null while they are being fetched */
  qrUrl: string | null;
  token: string | null;
  verifyPage: string;
  version: number;
  issued: string;
  help: { phone: string; hours: string };
}

/** The sheet's size in CSS pixels (A4 at 96 dpi: 595.28 x 841.89 pt). */
export const SHEET_W = 793.7;
export const SHEET_H = 1122.5;

/* ------------------------------------------------------------------ small drawings */
/** The platform's answer-sheet roundel in black on white (the PDF draws the same mark in simple vector form). */
function Roundel() {
  return (
    <span className="ac-roundel">
      <Emblem variant="mono" size={61} title="ParikshaHub" />
    </span>
  );
}

/** A neutral passport-photo placeholder: used while the photograph loads, and when there is none. */
function Silhouette({ label }: { label: string }) {
  return (
    <svg className="ac-sil" viewBox="0 0 350 450" role="img" aria-label={label} preserveAspectRatio="xMidYMid slice">
      <rect width="350" height="450" fill="#dcdfe3" />
      <ellipse cx="175" cy="168" rx="68" ry="80" fill="#9ca1a9" />
      <path d="M44 450c0-92 56-138 131-138s131 46 131 138z" fill="#9ca1a9" />
    </svg>
  );
}

/** The QR code as one path of merged runs, in the same modules (byte mode, level M) as the PDF; black, so it prints as a document. */
function SheetQr({ url }: { url: string }) {
  const q = useMemo(() => {
    const { modules } = qrCreate([{ data: new TextEncoder().encode(url) as unknown as Buffer, mode: 'byte' }], { errorCorrectionLevel: 'M' });
    const n = modules.size;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; ) {
        if (modules.get(r, c) !== 1) {
          c++;
          continue;
        }
        let e = c;
        while (e < n && modules.get(r, e) === 1) e++;
        d += `M${c} ${r}h${e - c}v1h${c - e}z`;
        c = e;
      }
    }
    return { n, d };
  }, [url]);
  const pt = q.n * Math.min(2.4, 74 / q.n);
  return (
    <svg className="ac-qrsvg" width={`${pt}pt`} height={`${pt}pt`} viewBox={`0 0 ${q.n} ${q.n}`} shapeRendering="crispEdges" role="img" aria-label="QR code that verifies this admit card">
      <path d={q.d} fill="#000" />
    </svg>
  );
}

/* ------------------------------------------------------------------ the sheet */
export function Sheet({ d }: { d: SheetData }) {
  const t = d.times;
  const items = instructionList(t, d.help);
  const hasCategory = d.category.trim() !== '';
  return (
    <article className="ac-sheet" aria-label={`Admit card of roll number ${d.rollNo}`}>
      <div className="ac-frame">
        <header className="ac-head">
          <Roundel />
          <div>
            <p className="ac-board">{d.board}</p>
            <p className="ac-exam">{d.examLine}</p>
          </div>
        </header>
        <h2 className="ac-title">ADMIT CARD</h2>

        <div className="ac-id">
          <dl className="ac-idcells">
            <div className="ac-cell">
              <dt>Roll number</dt>
              <dd className="ac-roll">{d.rollNo || '-'}</dd>
            </div>
            <div className="ac-cell">
              <dt>Candidate&rsquo;s name</dt>
              <dd className="ac-line">{d.name.toUpperCase() || '-'}</dd>
            </div>
            <div className={`ac-pair ${hasCategory ? 'two' : ''}`}>
              <div className="ac-cell">
                <dt>Date of birth</dt>
                <dd>{d.dob || '-'}</dd>
              </div>
              {hasCategory ? (
                <div className="ac-cell">
                  <dt>Category</dt>
                  <dd className="ac-line">{d.category}</dd>
                </div>
              ) : null}
            </div>
            <div className="ac-cell">
              <dt>Arrangements</dt>
              <dd className="ac-line">{d.arrangements}</dd>
            </div>
          </dl>
          <div className="ac-photo">
            <div className="ac-photobox">{d.photoUrl ? <img src={d.photoUrl} alt={d.photoAlt} /> : <Silhouette label="No photograph to show yet" />}</div>
          </div>
        </div>

        <div className="ac-band">Examination details</div>
        <dl className="ac-row ac-when">
          <div className="ac-cell">
            <dt>Date of examination</dt>
            <dd>{d.dateText || '-'}</dd>
          </div>
          <div className="ac-cell">
            <dt>Shift</dt>
            <dd className="ac-line">{d.shiftLabel || '-'}</dd>
          </div>
          <div className="ac-cell">
            <dt>Seat number</dt>
            <dd className="ac-seat">{d.seatNo || '-'}</dd>
          </div>
        </dl>
        <dl className="ac-row ac-times">
          <div className="ac-cell">
            <dt>Reporting time at centre</dt>
            <dd className="ac-time">{t.report ? `${t.report} IST` : '-'}</dd>
            {t.reportLead !== null ? <dd className="ac-sub">{minutes(t.reportLead)} before the test starts</dd> : null}
          </div>
          <div className="ac-cell">
            <dt>Entry gate closing time</dt>
            <dd className="ac-time">{t.gate ? `${t.gate} IST` : '-'}</dd>
            {t.gateLead !== null ? <dd className="ac-sub">{minutes(t.gateLead)} before the test starts</dd> : null}
          </div>
          <div className="ac-cell">
            <dt>Timing of test</dt>
            <dd className="ac-time">{`${t.start} to ${t.end} IST`}</dd>
            {t.duration ? <dd className="ac-sub">Duration {t.duration}</dd> : null}
          </div>
        </dl>
        <div className="ac-centre">
          <p className="ac-k">Examination centre</p>
          <p className="ac-cname">{d.centre.name || '-'}</p>
          <p className="ac-caddr">{d.centre.address}</p>
          <p className="ac-cdist">
            District: {d.centre.district || '-'} &nbsp;&middot;&nbsp; Centre code: {d.centre.code || '-'}
          </p>
        </div>

        <div className="ac-verify">
          <div className="ac-qr">{d.qrUrl ? <SheetQr url={d.qrUrl} /> : <span className="ac-noqr">QR code not available</span>}</div>
          <div className="ac-vtext">
            <p className="ac-k">Verification</p>
            <p className="ac-how">
              {d.token ? `Scan the QR code with any phone camera, or open ${d.verifyPage} and type the code below. The page says whether this card is genuine and still current.` : 'Scan the QR code with any phone camera. The page it opens says whether this card is genuine and still current.'}
            </p>
            {d.token ? (
              <>
                <p className="ac-k">Verification code</p>
                <p className="ac-code">{d.token}</p>
              </>
            ) : null}
            <p className="ac-vnote">A replaced card stops verifying at once. Only the latest version is valid.</p>
          </div>
        </div>
      </div>

      <section className="ac-instr">
        <h3>Instructions to the candidate</h3>
        <p className="ac-notice">{ADMISSION_NOTICE}</p>
        <ol>
          {items.map((s, i) => (
            <li key={i}>
              <span>{i + 1}.</span>
              {s}
            </li>
          ))}
        </ol>
      </section>
      <section className="ac-decl">
        <h3>Declaration by the candidate</h3>
        <p>{DECLARATION}</p>
        <div className="ac-sign">
          <div>Candidate&rsquo;s signature (sign here in the presence of the invigilator only)</div>
          <div>Invigilator&rsquo;s signature (after checking this card and the identity proof)</div>
        </div>
      </section>
      <footer className="ac-foot">
        <p className="ac-foot1">
          <span>
            Version {d.version} &nbsp;&middot;&nbsp; Issued {d.issued}
          </span>
          <span>Page 1 of 1</span>
        </p>
        <p>Issued electronically by the {d.board}. The QR code and the verification code are the proof of issue: no signature or seal is needed.</p>
        <p>
          Helpline {d.help.phone} &nbsp;&middot;&nbsp; {d.help.hours}
        </p>
      </footer>
    </article>
  );
}

const minutes = minutesText;

/* ------------------------------------------------------------------ on the page: the whole sheet, scaled to the screen */
export function FitSheet({ d }: { d: SheetData }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<'fit' | 'actual'>('fit');
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fit = width > 0 ? Math.min(1, width / SHEET_W) : 1;
  const small = fit < 0.995;
  const k = zoom === 'actual' || !small ? 1 : fit;
  return (
    <div className="ac-fit">
      {small ? (
        <div className="ac-zoom no-print" role="group" aria-label="Size of the card on screen">
          <span className="muted small">Showing the whole card at {Math.round(k * 100)}%.</span>
          <button type="button" aria-pressed={zoom === 'fit'} onClick={() => setZoom('fit')}>
            Fit to screen
          </button>
          <button type="button" aria-pressed={zoom === 'actual'} onClick={() => setZoom('actual')}>
            Actual size
          </button>
        </div>
      ) : null}
      <div className="ac-viewport" ref={box} data-zoom={zoom === 'actual' && small ? 'actual' : 'fit'} style={{ height: Math.ceil(SHEET_H * k) + 2 }}>
        <div className="ac-scaler" style={{ transform: `scale(${k})` }}>
          <Sheet d={d} />
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ printing: a second copy that is the only thing the browser prints */
export function PrintCopy({ d }: { d: SheetData }) {
  const [host] = useState(() => {
    const el = document.createElement('div');
    el.className = 'ph-print-root';
    return el;
  });
  useEffect(() => {
    document.body.appendChild(host);
    return () => {
      host.remove();
    };
  }, [host]);
  return createPortal(<Sheet d={d} />, host);
}
