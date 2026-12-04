import type PDFDocumentType from 'pdfkit';
import QRCode from 'qrcode';
import { DISTRICTS } from '@ph/contracts';

export const BOARD_NAME = 'Saptagiri State Recruitment Board';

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
  examShortName: string;
  year: number;
  candidate: { rollNo: string; name: string; dob: string };
  photo: Buffer;
  centre: { id: string; name: string; district: string; address: string };
  shift: { id: number; label: string; date: string; startTime: string; endTime: string };
  seatNo: number;
  accommodations: { groundFloor: boolean; scribe: boolean };
  version: number;
  /** ISO timestamp printed on the card; fixed per card so every render of a version is byte-identical */
  issuedAt: string;
  /** what the QR encodes: `${publicBaseUrl}/v/${token}` */
  qrUrl: string;
}

const NAVY = '#12355b';
const GREY = '#5b6770';
const LIGHT = '#eef2f6';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Standard PDF fonts only cover Latin-1; anything else would print as garbage, so show '?' instead. */
export const printable = (s: string): string => String(s ?? '').normalize('NFC').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');

/** 2026-12-12 -> 12 Dec 2026 (string work only: no Date, no time zones). */
export function fmtDate(d: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (!m) return printable(d);
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/** 2026-12-05T04:30:00.000Z -> 2026-12-05 04:30:00 UTC */
export function fmtStamp(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]} ${m[2]} UTC` : printable(iso);
}

const districtName = (d: string): string => DISTRICTS.find((x) => x.code === d)?.name ?? d;

function imageKind(b: Buffer): 'png' | 'jpeg' | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}

export const INSTRUCTIONS = [
  'Bring this admit card (printed) and an original photo identity proof to the examination hall.',
  'Reach the centre at least 60 minutes before your shift starts. Entry closes 15 minutes before the start time.',
  'Mobile phones, smart watches, calculators and any electronic devices are not allowed inside the hall.',
  'Mark the OMR answer sheet with a black or blue ball-point pen only. Do not fold, tear or stain the sheet.',
  'This card is valid only for the seat and shift printed on it. If the QR code does not verify, contact the helpdesk.',
];

/** Where (and how big) the QR is drawn: shared with the tests, which rebuild the module matrix from the PDF to prove what it encodes. */
export const QR_BOX = { maxSize: 112, top: 436, right: 559.28, maxModule: 3 };
export function qrLayout(modules: number): { module: number; x: number; y: number } {
  const module = Math.min(QR_BOX.maxModule, QR_BOX.maxSize / modules);
  return { module, x: QR_BOX.right - modules * module, y: QR_BOX.top };
}

/** The QR code as a module matrix (true = dark), error-correction level M. */
export function qrMatrix(url: string): boolean[][] {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const n = modules.size;
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => modules.get(r, c) === 1));
}

/**
 * One A4 admit card. The layout is absolute (no automatic page breaks) so a long address can never push the
 * QR code onto a second page; everything is clipped to its box instead.
 */
export async function renderCardPdf(i: CardPdfInput): Promise<Buffer> {
  if (!imageKind(i.photo)) throw new CardRenderError('candidate photo is not a PNG or JPEG image', 'PHOTO_UNREADABLE', true);
  const qr = qrMatrix(i.qrUrl);
  const PDFDocument = await loadPdfkit();

  const doc = new PDFDocument({
    size: 'A4',
    margin: 0,
    compress: true,
    info: {
      Title: printable(`Admit Card ${i.candidate.rollNo}`),
      Author: BOARD_NAME,
      Subject: printable(`${i.examName} ${i.year} - admit card v${i.version}`),
      Keywords: 'admit card, ParikshaHub',
      Creator: 'ParikshaHub admit cards',
      Producer: 'ParikshaHub',
      CreationDate: new Date(i.issuedAt),
      ModDate: new Date(i.issuedAt),
    },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const W = doc.page.width;
  const L = 36;
  const R = W - 36;
  const text = (s: string, x: number, y: number, o: PDFKit.Mixins.TextOptions = {}) => doc.text(printable(s), x, y, { lineBreak: false, ...o });
  const label = (s: string, x: number, y: number) => doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text(s.toUpperCase(), x, y, { lineBreak: false, characterSpacing: 0.6 });
  const section = (title: string, y: number) => {
    doc.rect(L, y, R - L, 20).fill(LIGHT);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY);
    text(title.toUpperCase(), L + 8, y + 6, { characterSpacing: 0.8 });
  };

  // header band
  doc.rect(0, 0, W, 92).fill(NAVY);
  doc.font('Helvetica-Bold').fontSize(19).fillColor('#ffffff');
  text(BOARD_NAME, 0, 24, { width: W, align: 'center' });
  doc.font('Helvetica').fontSize(11).fillColor('#dbe6f2');
  text(`${i.examName} (${i.examShortName}) ${i.year}`, 0, 54, { width: W, align: 'center' });

  doc.font('Helvetica-Bold').fontSize(27).fillColor(NAVY);
  text('ADMIT CARD', 0, 108, { width: W, align: 'center', characterSpacing: 2 });

  // candidate block (left) + photo (right)
  const photoW = 108;
  const photoH = 138;
  const photoX = R - photoW;
  const photoY = 150;
  label('Roll number', L, 152);
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#000000');
  text(i.candidate.rollNo, L, 165);
  label("Candidate's name", L, 202);
  doc.font('Helvetica-Bold').fontSize(14).fillColor('#000000');
  text(i.candidate.name, L, 215, { width: photoX - L - 16, ellipsis: true, height: 18 });
  label('Date of birth', L, 246);
  doc.font('Helvetica-Bold').fontSize(14).fillColor('#000000');
  text(fmtDate(i.candidate.dob), L, 259);
  try {
    doc.image(i.photo, photoX, photoY, { fit: [photoW, photoH], align: 'center', valign: 'center' });
  } catch (e) {
    // applications only checks the file signature, so a PNG/JPEG with a broken body gets here: retrying cannot help
    throw new CardRenderError(`candidate photo could not be decoded: ${e instanceof Error ? e.message : String(e)}`, 'PHOTO_UNREADABLE', true);
  }
  doc.rect(photoX, photoY, photoW, photoH).lineWidth(1).stroke(NAVY);

  // centre
  section('Examination centre', 306);
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000');
  text(i.centre.name, L + 8, 334, { width: R - L - 16, ellipsis: true, height: 16 });
  doc.font('Helvetica').fontSize(10.5).fillColor('#222222');
  text(i.centre.address, L + 8, 353, { width: R - L - 16, height: 28, ellipsis: true, lineBreak: true });
  text(`District: ${districtName(i.centre.district)}`, L + 8, 384);

  // schedule + seat
  section('Schedule and seat', 412);
  label('Shift', L + 8, 440);
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000');
  text(i.shift.label, L + 8, 453);
  label('Exam date', L + 150, 440);
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000');
  text(fmtDate(i.shift.date), L + 150, 453);
  label('Exam time', L + 290, 440);
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000');
  text(`${i.shift.startTime} - ${i.shift.endTime}`, L + 290, 453);
  label('Seat number', L + 8, 486);
  doc.font('Helvetica-Bold').fontSize(26).fillColor(NAVY);
  text(String(i.seatNo), L + 8, 500);
  label('Accommodations', L + 150, 486);
  const acc = [i.accommodations.groundFloor ? 'Ground-floor seating' : null, i.accommodations.scribe ? 'Scribe provided' : null].filter(Boolean);
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#000000');
  text(acc.length ? acc.join(' + ') : 'None', L + 150, 502);

  // QR (right): vector modules (horizontal runs merged), so it stays crisp at any zoom and costs no image encoding.
  // The quiet zone is the white page around it: nothing else is drawn within 4 modules of it.
  const n = qr.length;
  const { module: m, x: qrX, y: qrY } = qrLayout(n);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; ) {
      if (!qr[r]![c]) {
        c++;
        continue;
      }
      let end = c;
      while (end < n && qr[r]![end]) end++;
      doc.rect(qrX + c * m, qrY + r * m, (end - c) * m, m);
      c = end;
    }
  }
  doc.fill('#000000');
  doc.font('Helvetica').fontSize(7.5).fillColor(GREY);
  text('Scan to verify this admit card', QR_BOX.right - 150, qrY + n * m + 8, { width: 150, align: 'right' });

  // instructions
  section('Instructions', 575);
  doc.font('Helvetica').fontSize(9.5).fillColor('#222222');
  let y = 603;
  INSTRUCTIONS.forEach((t, n) => {
    doc.text(printable(`${n + 1}.  ${t}`), L + 8, y, { width: R - L - 16, lineBreak: true, height: 26 });
    y += 27;
  });

  // footer
  doc.moveTo(L, 790).lineTo(R, 790).lineWidth(0.5).stroke('#b8c2cc');
  doc.font('Helvetica').fontSize(8.5).fillColor(GREY);
  text(`Version ${i.version} \u00b7 issued ${fmtStamp(i.issuedAt)}`, L, 799);
  doc.fontSize(7.5);
  text(i.qrUrl, L, 813, { width: R - L });

  doc.end();
  return done;
}
