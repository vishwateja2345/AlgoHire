import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { CardRenderError, QR_BOX, examTitle, fmtDate, fmtDay, fmtIssued, fmtStamp, minutesText, printable, qrLayout, qrMatrix, renderCardPdf, timesOf } from '../../services/admitcards/pdf';
import type { CardPdfInput } from '../../services/admitcards/pdf';
import { cardUrl, signCardToken } from '../../services/admitcards/token';

/** a deterministic noisy RGB "photo" (noise keeps the PNG realistically big) */
export function photo(w = 240, h = 300, seed = 1): Buffer {
  const png = new PNG({ width: w, height: h, colorType: 2 });
  let s = seed;
  for (let i = 0; i < w * h; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    png.data[i * 4] = 120 + (s >>> 24) % 80;
    png.data[i * 4 + 1] = 90 + ((s >>> 16) & 0x3f);
    png.data[i * 4 + 2] = 100 + ((s >>> 8) & 0x7f);
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png, { colorType: 2 });
}

const CAND = '5b2f6a10-aaaa-4bbb-8ccc-1234567890ab';
const URL = cardUrl('http://localhost:8080', signCardToken('dev-only-qr-secret', CAND, 3));
const TOKEN = URL.split('/v/')[1]!;
const input = (o: Partial<CardPdfInput> = {}): CardPdfInput => ({
  examName: 'Combined Recruitment Examination',
  examShortName: 'CRE',
  year: 2026,
  candidate: { rollNo: 'SG26000123', name: 'Asha Rao', dob: '2000-03-14', category: 'OBC' },
  photo: photo(),
  centre: { id: 'C-007', name: 'Government Degree College', district: 'D03', address: 'College Road, Rajampet' },
  shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
  seatNo: 118,
  accommodations: { groundFloor: true, scribe: false },
  version: 3,
  issuedAt: '2026-12-05T04:30:00.000Z',
  qrUrl: URL,
  ...o,
});

/** the page content stream (pdfkit deflates it) */
function content(pdf: Buffer): string {
  const s = pdf.toString('latin1');
  const parts: string[] = [];
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const start = m.index! + m[0].length;
    const end = s.indexOf('endstream', start);
    try {
      const t = inflateSync(pdf.subarray(start, end)).toString('latin1');
      if (t.includes('BT') && t.includes(' re')) parts.push(t);
    } catch {
      /* not a flate stream */
    }
  }
  return parts.join('\n');
}

/** every text run on the page, decoded */
function pageText(pdf: Buffer): string {
  const out: string[] = [];
  for (const m of content(pdf).matchAll(/\[([^\]]*)\]\s*TJ/g)) {
    out.push([...m[1]!.matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1]!, 'hex').toString('latin1')).join(''));
  }
  return out.join('\n');
}

describe('admit card PDF', () => {
  it('renders a real PDF of at least 5 KB with the photo embedded', async () => {
    const pdf = await renderCardPdf(input());
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(5 * 1024);
    expect(pdf.subarray(-6).toString()).toContain('%%EOF');
    const s = pdf.toString('latin1');
    expect(s).toMatch(/\/Subtype \/Image/); // the photo
    expect((s.match(/\/Type \/Page\b/g) ?? []).length).toBe(1); // one A4 page, never spills over
    expect(s).toMatch(/\/MediaBox \[0 0 595\.28 841\.89\]/);
  });

  it('prints every zone of a real admit card, in the wording candidates know from NTA, UPSC and SSC cards', async () => {
    const text = pageText(await renderCardPdf(input()));
    for (const must of [
      'Saptagiri State Recruitment Board',
      'Combined Recruitment Examination 2026',
      'ADMIT CARD',
      'ROLL NUMBER',
      'SG26000123',
      "CANDIDATE'S NAME",
      'ASHA RAO', // names are printed in capitals, as on every board's card
      'DATE OF BIRTH',
      '14 Mar 2000',
      'CATEGORY',
      'OBC',
      'EXAMINATION DETAILS',
      'Government Degree College',
      'College Road, Rajampet',
      'District: Annamayya', // district code D03 resolved to its name
      'Centre code: C-007',
      'Sat 12 Dec 2026',
      'Shift 2',
      'SEAT NUMBER',
      '118',
      'REPORTING TIME AT CENTRE',
      '13:30 IST',
      'ENTRY GATE CLOSING TIME',
      '14:15 IST',
      'TIMING OF TEST',
      '14:30 to 17:30 IST',
      'Duration 3 hours',
      'Ground-floor seating',
      'INSTRUCTIONS TO THE CANDIDATE',
      'DECLARATION BY THE CANDIDATE',
      "Candidate's signature",
      "Invigilator's signature",
      'Version 3',
      'Issued 5 Dec 2026, 10:00 IST',
      'Page 1 of 1',
      'Helpline 1800-123-4567',
    ]) {
      expect(text, must).toContain(must);
    }
  });

  it('prints the exam title once and never its short code', async () => {
    expect(examTitle('Combined Recruitment Examination', 2026)).toBe('Combined Recruitment Examination 2026');
    expect(examTitle('Combined Recruitment Examination 2026', 2026)).toBe('Combined Recruitment Examination 2026');
    const text = pageText(await renderCardPdf(input({ examName: 'Combined Recruitment Examination 2026', examShortName: 'CRE-2026' })));
    expect(text.match(/Combined Recruitment Examination 2026/g)).toHaveLength(1);
    expect(text).not.toContain('CRE');
  });

  it('prints the verification code and where to type it, next to the QR code', async () => {
    const text = pageText(await renderCardPdf(input()));
    expect(text).toContain(TOKEN);
    expect(text).toContain('http://localhost:8080/verify');
    expect(text).toContain('VERIFICATION CODE');
  });

  it('shows accommodations: none / scribe / both', async () => {
    expect(pageText(await renderCardPdf(input({ accommodations: { groundFloor: false, scribe: false } })))).toContain('None');
    expect(pageText(await renderCardPdf(input({ accommodations: { groundFloor: false, scribe: true } })))).toContain('Scribe provided');
    expect(pageText(await renderCardPdf(input({ accommodations: { groundFloor: true, scribe: true } })))).toContain('Ground-floor seating, Scribe provided');
  });

  it('prints the category when the pipeline gives one (GEN as General) and leaves the cell out otherwise', async () => {
    expect(pageText(await renderCardPdf(input({ candidate: { rollNo: 'SG26000123', name: 'Asha Rao', dob: '2000-03-14', category: 'GEN' } })))).toContain('General');
    const none = pageText(await renderCardPdf(input({ candidate: { rollNo: 'SG26000123', name: 'Asha Rao', dob: '2000-03-14' } })));
    expect(none).not.toContain('CATEGORY');
    expect(none).toContain('14 Mar 2000');
  });

  it('works out reporting and gate closing from the shift start, and takes explicit times when it is given them', async () => {
    expect(timesOf({ id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:00', endTime: '12:00' })).toMatchObject({ report: '08:00', gate: '08:45', reportLead: 60, gateLead: 15, duration: '3 hours' });
    expect(timesOf({ id: 1, label: 'x', date: '2026-12-12', startTime: '00:30', endTime: '02:00' })).toMatchObject({ report: '23:30', gate: '00:15' }); // wraps past midnight
    expect(timesOf({ id: 1, label: 'x', date: '2026-12-12', startTime: 'soon', endTime: '' })).toMatchObject({ report: null, gate: null, duration: null });
    expect(timesOf({ id: 1, label: 'x', date: '2026-12-12', startTime: '14:30', endTime: '17:00', reportingTime: '12:30', gateClosingTime: '14:00' })).toMatchObject({ report: '12:30', gate: '14:00', reportLead: 120, gateLead: 30, duration: '2 hours 30 minutes' });
    const text = pageText(await renderCardPdf(input({ shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30', reportingTime: '12:30', gateClosingTime: '14:00' } })));
    expect(text).toContain('12:30 IST');
    expect(text).toContain('14:00 IST');
    expect(text).toContain('2 hours before the test starts');
    // a start time that is not a clock time must not break the card
    const odd = pageText(await renderCardPdf(input({ shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: 'TBA', endTime: 'TBA' } })));
    expect(odd).toContain('REPORTING TIME AT CENTRE');
  });

  it('draws a QR code that encodes exactly the verification URL (module matrix rebuilt from the PDF), with a quiet zone', async () => {
    const expected = qrMatrix(URL);
    const n = expected.length;
    const { module: m, x: x0, y: y0 } = qrLayout(n);
    const got = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
    let rects = 0;
    for (const r of content(await renderCardPdf(input())).matchAll(/([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re/g)) {
      const [x, y, w, h] = [Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4])];
      if (Math.abs(h - m) > 1e-3 || x < x0 - 1e-3 || y < y0 - 1e-3 || y > y0 + n * m) continue;
      rects++;
      const row = Math.round((y - y0) / m);
      const col = Math.round((x - x0) / m);
      for (let k = 0; k < Math.round(w / m); k++) got[row]![col + k] = true;
    }
    expect(rects).toBeGreaterThan(40);
    expect(got).toEqual(expected);
    // and it is not just any QR: a different URL gives a different matrix
    expect(qrMatrix(`${URL}x`)).not.toEqual(expected);
    // big enough to scan from a laser printout (>= 25 mm) and surrounded by at least 4 modules of white inside its cell
    expect(n * m).toBeGreaterThanOrEqual((25 * 72) / 25.4);
    expect(x0 - QR_BOX.left).toBeGreaterThanOrEqual(4 * m);
    expect(QR_BOX.left + QR_BOX.cell - (x0 + n * m)).toBeGreaterThanOrEqual(4 * m);
    expect(y0 - QR_BOX.top).toBeGreaterThanOrEqual(4 * m);
    expect(QR_BOX.top + QR_BOX.height - (y0 + n * m)).toBeGreaterThanOrEqual(4 * m);
  });

  it('is deterministic: same card => same bytes, so a retry overwrites the object with identical content', async () => {
    const a = await renderCardPdf(input());
    const b = await renderCardPdf(input());
    expect(b.equals(a)).toBe(true);
    expect((await renderCardPdf(input({ version: 4 }))).equals(a)).toBe(false);
    expect((await renderCardPdf(input({ seatNo: 119 }))).equals(a)).toBe(false);
  });

  it('copying the static part into each card gives exactly the bytes of drawing everything on the card', async () => {
    const variants: CardPdfInput[] = [
      input(),
      input({ candidate: { rollNo: 'SG26000124', name: 'Asha Rao', dob: '2000-01-01' }, seatNo: 5 }), // no category: a different layer
      input({ shift: { id: 3, label: 'Shift 3', date: '2026-12-13', startTime: '09:00', endTime: '11:30', reportingTime: '07:30', gateClosingTime: '08:30' } }),
      input({ helpline: { phone: '1800-000-0000', hours: 'every day, 8:00 to 20:00 IST' }, qrUrl: 'https://example.org/not-a-card-url' }),
    ];
    for (const v of variants) {
      const cached = await renderCardPdf(v);
      expect((await renderCardPdf(v, { layerCache: false })).equals(cached)).toBe(true);
      expect((await renderCardPdf(v)).equals(cached)).toBe(true); // the second card of the same exam reuses the layer
    }
  });

  it('refuses a photo that is not a PNG/JPEG with a permanent error (retrying cannot help)', async () => {
    const err = await renderCardPdf(input({ photo: Buffer.from('definitely not an image') })).catch((e) => e);
    expect(err).toBeInstanceOf(CardRenderError);
    expect(err).toMatchObject({ code: 'PHOTO_UNREADABLE', permanent: true });
  });

  it('a photo with a valid PNG/JPEG signature but a broken body (applications only checks the signature) is just as permanent', async () => {
    const good = photo();
    const broken = [
      Buffer.concat([good.subarray(0, 8), Buffer.from('this is not a real png body, just junk bytes 1234567890')]),
      good.subarray(0, 60), // truncated
      Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('garbage garbage garbage garbage garbage')]),
      Buffer.from([0xff, 0xd8, 0xff]),
    ];
    for (const b of broken) {
      const err = await renderCardPdf(input({ photo: b })).catch((e) => e);
      expect(err).toBeInstanceOf(CardRenderError);
      expect(err).toMatchObject({ code: 'PHOTO_UNREADABLE', permanent: true });
    }
  });

  it('survives long names/addresses, unbroken strings, empty fields and scripts the standard fonts cannot draw, always on one page', async () => {
    const cases: Array<Partial<CardPdfInput>> = [
      {
        candidate: { rollNo: 'SG26000999', name: '\u0c36\u0c4d\u0c30\u0c40\u0c28\u0c3f\u0c35\u0c3e\u0c38 \u0c30\u0c46\u0c21\u0c4d\u0c21\u0c3f ' + 'Gopalakrishnan '.repeat(8), dob: '2000-01-01', category: 'EWS' },
        centre: { id: 'C-9', name: 'A very long centre name '.repeat(6), district: 'Somewhere', address: 'An extremely long address line, '.repeat(20) },
      },
      { centre: { id: 'C-10', name: 'X'.repeat(300), district: 'D03', address: 'Y'.repeat(600) }, shift: { id: 1, label: 'S'.repeat(80), date: '2026-12-12', startTime: '09:00', endTime: '12:00' } },
      { centre: { id: 'C-11', name: '', district: '', address: '' } },
    ];
    for (const c of cases) {
      const pdf = await renderCardPdf(input(c));
      expect((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length).toBe(1);
      expect(pdf.length).toBeGreaterThan(5 * 1024);
    }
    // the card's own text never goes missing because an earlier field was long
    const text = pageText(await renderCardPdf(input(cases[0])));
    expect(text).toContain('118');
    expect(text).toContain(TOKEN);
    expect(text).toContain('Page 1 of 1');
  });

  it('formats dates and timestamps without touching the host time zone', () => {
    expect(fmtDate('2026-12-05')).toBe('5 Dec 2026');
    expect(fmtDate('garbage')).toBe('garbage');
    expect(fmtDay('2026-12-12')).toBe('Sat 12 Dec 2026');
    expect(fmtDay('2024-02-29')).toBe('Thu 29 Feb 2024');
    expect(fmtDay('2000-01-01')).toBe('Sat 1 Jan 2000');
    expect(fmtDay('1999-12-31')).toBe('Fri 31 Dec 1999');
    expect(fmtStamp('2026-12-05T04:30:00.123Z')).toBe('2026-12-05 04:30:00 UTC');
    expect(fmtIssued('2026-12-05T04:30:00.123Z')).toBe('5 Dec 2026, 10:00 IST');
    expect(fmtIssued('2026-12-05T20:15:00Z')).toBe('6 Dec 2026, 01:45 IST'); // IST is past midnight
    expect(fmtIssued('2026-12-05T10:00:00+05:30')).toBe('5 Dec 2026, 10:00 IST');
    expect(fmtIssued('2026-12-05T04:30:00')).toBe('2026-12-05 04:30:00 UTC'); // no offset: not guessed
    expect(minutesText(60)).toBe('1 hour');
    expect(minutesText(15)).toBe('15 minutes');
    expect(minutesText(95)).toBe('1 hour 35 minutes');
    expect(printable('Reddy \u0c36\u0c4d\u0c30\u0c40 \u00e9')).toBe('Reddy ???? \u00e9');
  });
});
