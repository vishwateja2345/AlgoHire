import type PDFDocumentType from 'pdfkit';
import QRCode from 'qrcode';
import { DISTRICTS } from '@ph/contracts';

export const BOARD_NAME = 'Saptagiri State Recruitment Board';
/** The same line the portal prints in its footer; an input can override it. */
export const HELPLINE = { phone: '1800-123-4567', hours: 'Monday to Saturday, 9:00 to 18:00 IST' };
/** The Board's rule: candidates report an hour before the test starts and the gate closes a quarter of an hour before it. */
export const REPORT_LEAD_MIN = 60;
export const GATE_LEAD_MIN = 15;

/**
 * pdfkit is loaded with a real dynamic import(), not `require`: its CommonJS entry requires `fontkit`, which is ESM-only,
 * and that fails on Node < 20.19 ("ERR_REQUIRE_ESM") - exactly what the esbuild CJS bundle of the service would do.
 * Its ESM entry works everywhere. A non-literal specifier keeps esbuild from rewriting the import into a require.
 */
let pdfkit: Promise<typeof PDFDocumentType> | null = null;
function loadPdfkit(): Promise<typeof PDFDocumentType> {
  const specifier = 'pdfkit';
  pdfkit ??= import(specifier).then((m) => (m.default ?? m) as typeof PDFDocumentType);
  return pdfkit;
}

/** A card that can never render with the data it has (undecodable photo...): retrying will not help. */
export class CardRenderError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly permanent: boolean,
  ) {
    super(message);
    this.name = 'CardRenderError';
  }
}

export interface CardPdfInput {
  examName: string;
  /** part of the caller's contract; the card never prints it (the short code is a backend name) */
  examShortName: string;
  year: number;
  /** `category` is a code (GEN, OBC, SC, ST, EWS); the cell is left out of the card when it is not given */
  candidate: { rollNo: string; name: string; dob: string; category?: string };
  photo: Buffer;
  centre: { id: string; name: string; district: string; address: string };
  /** `reportingTime` / `gateClosingTime` (HH:MM) default to REPORT_LEAD_MIN / GATE_LEAD_MIN before `startTime` */
  shift: { id: number; label: string; date: string; startTime: string; endTime: string; reportingTime?: string; gateClosingTime?: string };
  seatNo: number;
  accommodations: { groundFloor: boolean; scribe: boolean };
  version: number;
  /** ISO timestamp printed on the card; fixed per card so every render of a version is byte-identical */
  issuedAt: string;
  /** what the QR encodes: `${publicBaseUrl}/v/${token}` */
  qrUrl: string;
  helpline?: { phone: string; hours: string };
}

const INK = '#000000';
const GREY = '#444444';
const BAND = '#efefef';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const REG = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const MONO = 'Courier-Bold';

/** Standard PDF fonts only cover Latin-1; anything else would print as garbage, so show '?' instead. */
export const printable = (s: string): string => String(s ?? '').normalize('NFC').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');

/** 2026-12-12 -> 12 Dec 2026 (string work only: no Date, no time zones). */
export function fmtDate(d: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (!m) return printable(d);
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/** 2026-12-12 -> Sat 12 Dec 2026. The weekday is worked out arithmetically (Sakamoto), so no Date and no host time zone is involved. */
export function fmtDay(d: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (!m) return printable(d);
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const yy = mo < 3 ? y - 1 : y;
  const dow = (yy + Math.floor(yy / 4) - Math.floor(yy / 100) + Math.floor(yy / 400) + (t[mo - 1] ?? 0) + da) % 7;
  return `${DAYS[dow] ?? ''} ${da} ${MONTHS[mo - 1] ?? m[2]} ${y}`.trim();
}

/** 2026-12-05T04:30:00.000Z -> 2026-12-05 04:30:00 UTC */
export function fmtStamp(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]} ${m[2]} UTC` : printable(iso);
}

/** 2026-12-05T04:30:00.000Z -> 5 Dec 2026, 10:00 IST (the way the portal writes it). Needs an explicit offset; otherwise the UTC form is used. */
export function fmtIssued(iso: string): string {
  const ms = /(Z|[+-]\d{2}:\d{2})$/.test(iso) ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(ms)) return fmtStamp(iso);
  const t = new Date(ms + 330 * 60_000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}, ${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())} IST`;
}

const toMin = (hm: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm ?? '').trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const fromMin = (n: number): string => {
  const x = ((n % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
};
/** 60 -> "1 hour", 150 -> "2 hours 30 minutes", 15 -> "15 minutes" */
export const minutesText = (n: number): string => {
  const h = Math.floor(n / 60);
  const m = n % 60;
  return [h ? `${h} hour${h === 1 ? '' : 's'}` : '', m ? `${m} minute${m === 1 ? '' : 's'}` : ''].filter(Boolean).join(' ');
};

export interface CardTimes {
  start: string;
  end: string;
  /** HH:MM, or null when the shift start is not a clock time */
  report: string | null;
  gate: string | null;
  reportLead: number | null;
  gateLead: number | null;
  duration: string | null;
}
/** The three times on the card (reporting, gate closing, test), all IST, worked out from the shift. */
export function timesOf(s: CardPdfInput['shift']): CardTimes {
  const start = toMin(s.startTime);
  const end = toMin(s.endTime);
  const given = (v: string | undefined) => (v && toMin(v) !== null ? toMin(v) : null);
  const report = given(s.reportingTime) ?? (start === null ? null : start - REPORT_LEAD_MIN);
  const gate = given(s.gateClosingTime) ?? (start === null ? null : start - GATE_LEAD_MIN);
  return {
    start: s.startTime,
    end: s.endTime,
    report: report === null ? null : fromMin(report),
    gate: gate === null ? null : fromMin(gate),
    reportLead: start === null || report === null ? null : start - report,
    gateLead: start === null || gate === null ? null : start - gate,
    duration: start !== null && end !== null && end > start ? minutesText(end - start) : null,
  };
}

const CATEGORY_LABEL: Record<string, string> = { GEN: 'General' };
const categoryText = (c: string): string => CATEGORY_LABEL[c.trim().toUpperCase()] ?? c.trim().toUpperCase();

/** The exam's title as printed: its name, with the year added only when the name does not already carry it. The short code (CRE-2026) is never printed. */
export const examTitle = (name: string, year: number): string => (name.includes(String(year)) ? name : `${name} ${year}`);

const districtName = (d: string): string => DISTRICTS.find((x) => x.code === d)?.name ?? d;

function imageKind(b: Buffer): 'png' | 'jpeg' | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}

/** The instructions as printed (`{gateLead}` / `{phone}` / `{hours}` are filled in). */
export const ADMISSION_NOTICE = 'You will not be admitted to the examination hall without this admit card and an original photo identity proof.';
export const INSTRUCTIONS = [
  'Print this card on A4 paper, preferably with a laser printer, so that the photograph and the QR code are clear. Carry one original photo identity proof (Aadhaar, passport, voter ID, PAN card or driving licence).',
  'Report by the reporting time shown above. The gate closes {gateLead} before the test starts; no candidate is admitted after it.',
  'Take the examination only at the centre, on the date, in the shift and at the seat printed on this card. It is not valid for any other.',
  'Mobile phones, smart watches, calculators, notes and any other electronic or communication device are not allowed in the examination hall.',
  'Mark the OMR answer sheet with a black or blue ball-point pen only. Do not fold, tear or stain the sheet, and do not use correction fluid, a blade or an eraser on it.',
  'Sign this card only in the box provided and only in the presence of the invigilator. Do not change or damage any entry on it.',
  'If a detail on this card is wrong (name, date of birth, photograph or centre), call the helpline on {phone} ({hours}) before the examination, and still appear with this card.',
  'A card is replaced if your seat or photograph changes. Only the latest version is valid; an older printout shows as not valid when its QR code is scanned. Download the latest card before you leave home.',
];
export const DECLARATION =
  'I have read the instructions on this admit card. The particulars and the photograph printed on it are mine and are correct. I will follow the directions of the invigilator and will not use unfair means or help anyone else to use them. I understand that this card is valid only for the centre, date, shift and seat printed on it.';

/* ------------------------------------------------------------------ layout (A4 portrait, points, origin top left) */
const PAGE = { w: 595.28, h: 841.89 };
const X0 = 40;
const X1 = PAGE.w - 40;
const W = X1 - X0;
const PAD = 7;
const MM = 72 / 25.4;
/** passport size, 35 x 45 mm */
const PHOTO = { w: 35 * MM, h: 45 * MM };
const PHOTO_CELL = 122;

const ROWS = (() => {
  let y = 30;
  const take = (h: number) => {
    const r = { y, h };
    y += h;
    return r;
  };
  const header = take(58);
  const title = take(22);
  const identity = take(140);
  const band = take(15);
  const when = take(35);
  const times = take(44);
  const centre = take(66);
  const verify = take(92);
  return { header, title, identity, band, when, times, centre, verify, bottom: y };
})();
const ID_ROW = ROWS.identity.h / 4;
const LEFT_W = W - PHOTO_CELL;
const C1 = X0 + W * 0.45;
const C2 = X0 + W * 0.7;
const TH = W / 3;

/** Where (and how big) the QR is drawn: shared with the tests, which rebuild the module matrix from the PDF to prove what it encodes. */
export const QR_BOX = { maxSize: 74, maxModule: 2.4, cell: 120, top: ROWS.verify.y, height: ROWS.verify.h, left: X0 };
export function qrLayout(modules: number): { module: number; x: number; y: number } {
  const module = Math.min(QR_BOX.maxModule, QR_BOX.maxSize / modules, QR_BOX.height / (modules + 8));
  const size = modules * module;
  return { module, x: QR_BOX.left + (QR_BOX.cell - size) / 2, y: QR_BOX.top + (QR_BOX.height - size) / 2 };
}

/** The QR code as a module matrix (true = dark), error-correction level M. A URL with lower-case letters is byte data anyway, so one byte segment skips the segment optimiser. */
export function qrMatrix(url: string): boolean[][] {
  const { modules } = QRCode.create([{ data: Buffer.from(url, 'utf8'), mode: 'byte' }], { errorCorrectionLevel: 'M' });
  const n = modules.size;
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => modules.get(r, c) === 1));
}

/* ------------------------------------------------------------------ drawing */
type Doc = PDFKit.PDFDocument;
type TextOpts = PDFKit.Mixins.TextOptions;
type Pdfkit = typeof PDFDocumentType;

/** pdfkit's own number formatting for content-stream operands */
const num = (n: number): number => Math.round(n * 1e6) / 1e6;

const text = (d: Doc, s: string, x: number, y: number, o: TextOpts = {}) => d.text(printable(s), x, y, { lineBreak: false, ...o });
const label = (d: Doc, s: string, x: number, y: number) => {
  d.font(BOLD).fontSize(7).fillColor(GREY);
  text(d, s.toUpperCase(), x, y, { characterSpacing: 0.35 });
};
const value = (d: Doc, s: string, x: number, y: number, size = 11, o: TextOpts = {}) => {
  d.font(BOLD).fontSize(size).fillColor(INK);
  text(d, s, x, y, o);
};
const small = (d: Doc, s: string, x: number, y: number, size = 7.4, o: TextOpts = {}) => {
  d.font(REG).fontSize(size).fillColor(GREY);
  text(d, s, x, y, o);
};
/** A one-line value needs the (slow) wrapping path only when it could be wider than its box: the widest Latin glyph is 0.95 em. */
const oneLine = (s: string, size: number, maxW: number): TextOpts => (s.length * size * 0.95 <= maxW ? {} : { width: maxW, ellipsis: true, height: size * 1.3 });

/** Fonts get their resource names (F1, F2, F3) in the order they are first used, so every document takes them in the same order. */
function useFonts(d: Doc): void {
  for (const f of [REG, BOLD, MONO]) {
    d.font(f);
    const cur = (d as any)._font as { id: string; ref: () => unknown };
    const fonts = (d.page as any).fonts as Record<string, unknown>;
    if (fonts[cur.id] == null) fonts[cur.id] = cur.ref();
  }
  d.font(REG);
}

/** Everything on the card that does not depend on the candidate. Part of the cache key of the static layer. */
interface StaticCtx {
  examLine: string;
  hasCategory: boolean;
  reportLead: number | null;
  gateLead: number | null;
  help: { phone: string; hours: string };
  /** the public address the QR points into (`https://host`), or null when the QR URL is not of the form `<base>/v/<token>` */
  verifyBase: string | null;
}

const leadText = (m: number | null): string => (m === null ? '' : `${minutesText(m)} before the test starts`);

/** Frame, rules, header, labels, instructions, declaration, signature boxes and the fixed footer lines. Returns where the footer starts. */
function drawStatic(d: Doc, c: StaticCtx): number {
  d.rect(X0, ROWS.title.y, W, ROWS.title.h).fill(BAND);
  d.rect(X0, ROWS.band.y, W, ROWS.band.h).fill(BAND);

  d.lineWidth(0.5);
  for (const y of [ROWS.title.y, ROWS.identity.y, ROWS.band.y, ROWS.when.y, ROWS.times.y, ROWS.centre.y, ROWS.verify.y]) d.moveTo(X0, y).lineTo(X1, y);
  const idY = ROWS.identity.y;
  d.moveTo(X1 - PHOTO_CELL, idY).lineTo(X1 - PHOTO_CELL, idY + ROWS.identity.h);
  for (const k of [1, 2, 3]) d.moveTo(X0, idY + k * ID_ROW).lineTo(X1 - PHOTO_CELL, idY + k * ID_ROW);
  if (c.hasCategory) d.moveTo(X0 + LEFT_W / 2, idY + 2 * ID_ROW).lineTo(X0 + LEFT_W / 2, idY + 3 * ID_ROW);
  d.moveTo(C1, ROWS.when.y).lineTo(C1, ROWS.when.y + ROWS.when.h).moveTo(C2, ROWS.when.y).lineTo(C2, ROWS.when.y + ROWS.when.h);
  d.moveTo(X0 + TH, ROWS.times.y).lineTo(X0 + TH, ROWS.times.y + ROWS.times.h).moveTo(X0 + 2 * TH, ROWS.times.y).lineTo(X0 + 2 * TH, ROWS.times.y + ROWS.times.h);
  d.moveTo(X0 + QR_BOX.cell, ROWS.verify.y).lineTo(X0 + QR_BOX.cell, ROWS.bottom);
  d.stroke(INK);
  d.lineWidth(0.9).rect(X0, ROWS.header.y, W, ROWS.bottom - ROWS.header.y).stroke(INK);

  // header: the platform's answer-sheet roundel (a ring, a 3 x 3 grid of answer bubbles with three marked, and a tick), board, exam
  const cx = X0 + 34;
  const cy = ROWS.header.y + ROWS.header.h / 2;
  d.circle(cx, cy, 22).lineWidth(1.4).stroke(INK);
  d.circle(cx, cy, 19).lineWidth(0.5).stroke(INK);
  const marked = new Set(['1,0', '2,1', '0,2']);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const b = d.circle(cx + (col - 1) * 8, cy - 12 + row * 7.5, 2.8).lineWidth(0.7);
      if (marked.has(`${col},${row}`)) b.fillAndStroke(INK, INK);
      else b.stroke(INK);
    }
  }
  d.lineWidth(1.5).lineCap('round').lineJoin('round').moveTo(cx - 6.5, cy + 11.5).lineTo(cx - 2.5, cy + 15).lineTo(cx + 6, cy + 8).stroke(INK);
  d.lineCap('butt').lineJoin('miter');
  d.font(BOLD).fontSize(15).fillColor(INK);
  text(d, BOARD_NAME, X0 + 70, ROWS.header.y + 13);
  d.font(REG).fontSize(10.5).fillColor(INK);
  text(d, c.examLine, X0 + 70, ROWS.header.y + 35, oneLine(c.examLine, 10.5, W - 78));
  d.font(BOLD).fontSize(13).fillColor(INK);
  text(d, 'ADMIT CARD', X0, ROWS.title.y + 5.5, { width: W, align: 'center', characterSpacing: 3 });

  // labels
  label(d, 'Roll number', X0 + PAD, idY + 6);
  label(d, "Candidate's name", X0 + PAD, idY + ID_ROW + 6);
  label(d, 'Date of birth', X0 + PAD, idY + 2 * ID_ROW + 6);
  if (c.hasCategory) label(d, 'Category', X0 + LEFT_W / 2 + PAD, idY + 2 * ID_ROW + 6);
  label(d, 'Arrangements', X0 + PAD, idY + 3 * ID_ROW + 6);
  d.font(BOLD).fontSize(7.4).fillColor(INK);
  text(d, 'EXAMINATION DETAILS', X0 + PAD, ROWS.band.y + 4.2, { characterSpacing: 0.8 });
  label(d, 'Date of examination', X0 + PAD, ROWS.when.y + 6);
  label(d, 'Shift', C1 + PAD, ROWS.when.y + 6);
  label(d, 'Seat number', C2 + PAD, ROWS.when.y + 6);
  const tY = ROWS.times.y;
  label(d, 'Reporting time at centre', X0 + PAD, tY + 6);
  small(d, leadText(c.reportLead), X0 + PAD, tY + 30);
  label(d, 'Entry gate closing time', X0 + TH + PAD, tY + 6);
  small(d, leadText(c.gateLead), X0 + TH + PAD, tY + 30);
  label(d, 'Timing of test', X0 + 2 * TH + PAD, tY + 6);
  label(d, 'Examination centre', X0 + PAD, ROWS.centre.y + 6);

  // verification
  const vx = X0 + QR_BOX.cell + 12;
  const vw = W - QR_BOX.cell - 24;
  const vY = ROWS.verify.y;
  label(d, 'Verification', vx, vY + 6);
  d.font(REG).fontSize(9).fillColor(INK);
  const how = c.verifyBase ? `Scan the QR code with any phone camera, or open ${c.verifyBase}/verify and type the code below. The page says whether this card is genuine and still current.` : 'Scan the QR code with any phone camera. The page it opens says whether this card is genuine and still current.';
  text(d, how, vx, vY + 17, { width: vw, height: 34, lineBreak: true, ellipsis: true });
  if (c.verifyBase) label(d, 'Verification code', vx, vY + 52);
  small(d, 'A replaced card stops verifying at once. Only the latest version is valid.', vx, vY + 78, 7.4);

  // instructions
  const iw = W - 22;
  let y = ROWS.bottom + 12;
  const heading = (s: string) => {
    d.font(BOLD).fontSize(8).fillColor(INK);
    text(d, s.toUpperCase(), X0, y, { characterSpacing: 0.6 });
    d.lineWidth(0.5).moveTo(X0, y + 11).lineTo(X1, y + 11).stroke(INK);
    y += 16;
  };
  heading('Instructions to the candidate');
  d.font(BOLD).fontSize(8.2).fillColor(INK);
  text(d, ADMISSION_NOTICE, X0, y - 1);
  y += 12;
  const fill = (s: string) =>
    s
      .replace('{gateLead}', c.gateLead === null ? '15 minutes' : minutesText(c.gateLead))
      .replace('{phone}', c.help.phone)
      .replace('{hours}', c.help.hours);
  INSTRUCTIONS.forEach((s, k) => {
    d.font(REG).fontSize(7.9).fillColor(INK);
    text(d, `${k + 1}.`, X0 + 2, y);
    d.text(printable(fill(s)), X0 + 18, y, { width: iw, lineGap: 0.8 });
    y = d.y + 2.4;
  });

  // declaration and the two signature boxes
  y += 4;
  heading('Declaration by the candidate');
  d.font(REG).fontSize(7.9).fillColor(INK);
  d.text(printable(DECLARATION), X0, y, { width: W, lineGap: 0.8 });
  y = d.y + 8;
  const bw = (W - 14) / 2;
  const bh = 40;
  d.lineWidth(0.7).rect(X0, y, bw, bh).rect(X0 + bw + 14, y, bw, bh).stroke(INK);
  small(d, "Candidate's signature (sign here in the presence of the invigilator only)", X0 + 6, y + bh - 11, 6.8);
  small(d, "Invigilator's signature (after checking this card and the identity proof)", X0 + bw + 20, y + bh - 11, 6.8);
  y += bh;

  // footer: the rule and the lines that are the same on every card
  const fy = Math.max(y + 10, PAGE.h - 54);
  d.lineWidth(0.5).moveTo(X0, fy).lineTo(X1, fy).stroke(INK);
  d.font(REG).fontSize(7.6).fillColor(INK);
  text(d, 'Page 1 of 1', X0, fy + 5, { width: W, align: 'right' });
  small(d, `Issued electronically by the ${BOARD_NAME}. The QR code and the verification code are the proof of issue: no signature or seal is needed.`, X0, fy + 16, 7.2);
  small(d, `Helpline ${c.help.phone}  \u00b7  ${c.help.hours}`, X0, fy + 26, 7.2);
  return fy;
}

/** What differs from card to card: the candidate, the seat, the times, the centre, the QR code and the version line. */
function drawDynamic(d: Doc, i: CardPdfInput, t: CardTimes, qr: boolean[][], token: string, footerY: number, hasCategory: boolean): void {
  const idY = ROWS.identity.y;
  value(d, i.candidate.rollNo, X0 + PAD, idY + 14, 16);
  const name = printable(i.candidate.name.toUpperCase());
  value(d, name, X0 + PAD, idY + ID_ROW + 15, 11.5, oneLine(name, 11.5, LEFT_W - 2 * PAD));
  value(d, fmtDate(i.candidate.dob), X0 + PAD, idY + 2 * ID_ROW + 15, 11.5);
  if (hasCategory) {
    const cat = printable(categoryText(i.candidate.category!));
    value(d, cat, X0 + LEFT_W / 2 + PAD, idY + 2 * ID_ROW + 15, 11.5, oneLine(cat, 11.5, LEFT_W / 2 - 2 * PAD));
  }
  const acc = [i.accommodations.groundFloor ? 'Ground-floor seating' : null, i.accommodations.scribe ? 'Scribe provided' : null].filter(Boolean).join(', ') || 'None';
  value(d, acc, X0 + PAD, idY + 3 * ID_ROW + 15, 11.5, oneLine(acc, 11.5, LEFT_W - 2 * PAD));

  const photoX = X1 - PHOTO_CELL + (PHOTO_CELL - PHOTO.w) / 2;
  const photoY = idY + (ROWS.identity.h - PHOTO.h) / 2;
  try {
    d.image(i.photo, photoX, photoY, { fit: [PHOTO.w, PHOTO.h], align: 'center', valign: 'center' });
  } catch (e) {
    // applications only checks the file signature, so a PNG/JPEG with a broken body gets here: retrying cannot help
    throw new CardRenderError(`candidate photo could not be decoded: ${e instanceof Error ? e.message : String(e)}`, 'PHOTO_UNREADABLE', true);
  }
  d.rect(photoX, photoY, PHOTO.w, PHOTO.h).lineWidth(0.8).stroke(INK);

  const wY = ROWS.when.y;
  value(d, fmtDay(i.shift.date), X0 + PAD, wY + 16, 11.5);
  const shift = printable(i.shift.label);
  value(d, shift, C1 + PAD, wY + 16, 11.5, oneLine(shift, 11.5, C2 - C1 - 2 * PAD));
  value(d, String(i.seatNo), C2 + PAD, wY + 13, 16);

  const tY = ROWS.times.y;
  value(d, t.report ? `${t.report} IST` : '-', X0 + PAD, tY + 15, 12.5);
  value(d, t.gate ? `${t.gate} IST` : '-', X0 + TH + PAD, tY + 15, 12.5);
  value(d, `${t.start} to ${t.end} IST`, X0 + 2 * TH + PAD, tY + 15, 12.5);
  if (t.duration) small(d, `Duration ${t.duration}`, X0 + 2 * TH + PAD, tY + 30);

  const cY = ROWS.centre.y;
  const centre = printable(i.centre.name);
  value(d, centre, X0 + PAD, cY + 15, 11, oneLine(centre, 11, W - 2 * PAD));
  d.font(REG).fontSize(9).fillColor(INK);
  text(d, i.centre.address, X0 + PAD, cY + 29, { width: W - 2 * PAD, height: 22, ellipsis: true, lineBreak: true });
  d.font(REG).fontSize(9).fillColor(INK);
  text(d, `District: ${districtName(i.centre.district)}   \u00b7   Centre code: ${i.centre.id}`, X0 + PAD, Math.min(d.y + 2, cY + 51));

  // QR: vector modules (horizontal runs merged, written as one block), so it stays crisp at any zoom and costs no image encoding.
  // The quiet zone is the white cell around it: nothing else is drawn within 4 modules of it.
  const n = qr.length;
  const { module: m, x: qrX, y: qrY } = qrLayout(n);
  const runs: string[] = [];
  for (let r = 0; r < n; r++) {
    const row = qr[r]!;
    for (let c = 0; c < n; ) {
      if (!row[c]) {
        c++;
        continue;
      }
      let end = c;
      while (end < n && row[end]) end++;
      runs.push(`${num(qrX + c * m)} ${num(qrY + r * m)} ${num((end - c) * m)} ${num(m)} re`);
      c = end;
    }
  }
  d.addContent(runs.join('\n'));
  d.fill(INK);
  if (token) {
    d.font(MONO).fontSize(10.5).fillColor(INK);
    text(d, token, X0 + QR_BOX.cell + 12, ROWS.verify.y + 62);
  }

  d.font(REG).fontSize(7.6).fillColor(INK);
  text(d, `Version ${i.version}  \u00b7  Issued ${fmtIssued(i.issuedAt)}`, X0, footerY + 5);
}

/* ------------------------------------------------------------------ the static layer, drawn once and copied into every card */
interface Layer {
  ops: Buffer;
  footerY: number;
}
const LAYERS = new Map<string, Layer>();

function newDoc(PDFDocument: Pdfkit, info?: PDFKit.DocumentInfo): Doc {
  return new PDFDocument({ size: 'A4', margin: 0, compress: true, ...(info ? { info } : {}) });
}

/**
 * The static part of a card costs about two thirds of the drawing time (every label and instruction line goes through
 * pdfkit's text layout), and it is the same for every candidate of an exam. So it is drawn once, on a scratch document, the
 * page-content operators are kept, and each card gets them copied in before its own values are drawn.
 * Same fonts in the same order give the same resource names (F1..F3) in the scratch and in every card.
 */
function layerFor(PDFDocument: Pdfkit, c: StaticCtx): Layer {
  const key = JSON.stringify(c);
  let layer = LAYERS.get(key);
  if (!layer) {
    const scratch = newDoc(PDFDocument);
    useFonts(scratch);
    const content = (scratch.page as any).content as { buffer: Uint8Array[] };
    const skip = content.buffer.length; // the page's own set-up operators (the coordinate flip) are not part of the layer
    const footerY = drawStatic(scratch, c);
    layer = { ops: Buffer.concat(content.buffer.slice(skip)), footerY };
    if (LAYERS.size >= 16) LAYERS.clear();
    LAYERS.set(key, layer);
  }
  return layer;
}

export interface RenderOptions {
  /** false draws the static part on the card itself (slower; the bytes are identical): used by the tests to prove that */
  layerCache?: boolean;
}

/**
 * One A4 admit card. The layout is absolute (no automatic page breaks) so a long address can never push the
 * QR code onto a second page; everything is clipped to its box instead.
 */
export async function renderCardPdf(i: CardPdfInput, opts: RenderOptions = {}): Promise<Buffer> {
  if (!imageKind(i.photo)) throw new CardRenderError('candidate photo is not a PNG or JPEG image', 'PHOTO_UNREADABLE', true);
  const qr = qrMatrix(i.qrUrl);
  const PDFDocument = await loadPdfkit();
  const when = new Date(i.issuedAt);
  const stamp = Number.isNaN(when.getTime()) ? new Date(0) : when;

  const doc = newDoc(PDFDocument, {
    Title: printable(`Admit Card ${i.candidate.rollNo}`),
    Author: BOARD_NAME,
    Subject: printable(`${examTitle(i.examName, i.year)} - admit card v${i.version}`),
    Keywords: 'admit card, ParikshaHub',
    Creator: 'ParikshaHub admit cards',
    Producer: 'ParikshaHub',
    CreationDate: stamp,
    ModDate: stamp,
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const t = timesOf(i.shift);
  const token = /\/v\/([^/?#]+)$/.exec(i.qrUrl)?.[1] ?? '';
  const hasCategory = !!i.candidate.category?.trim();
  const ctx: StaticCtx = {
    examLine: printable(examTitle(i.examName, i.year)),
    hasCategory,
    reportLead: t.reportLead,
    gateLead: t.gateLead,
    help: i.helpline ?? HELPLINE,
    verifyBase: token ? i.qrUrl.replace(/\/v\/[^/?#]+$/, '') : null,
  };

  useFonts(doc);
  let footerY: number;
  if (opts.layerCache === false) {
    footerY = drawStatic(doc, ctx);
  } else {
    const layer = layerFor(PDFDocument, ctx);
    doc.addContent(layer.ops);
    footerY = layer.footerY;
  }
  drawDynamic(doc, i, t, qr, token, footerY, hasCategory);

  doc.end();
  return done;
}
