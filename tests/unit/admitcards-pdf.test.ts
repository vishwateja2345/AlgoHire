import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { CardRenderError, fmtDate, fmtStamp, printable, qrLayout, qrMatrix, renderCardPdf } from '../../services/admitcards/pdf';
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
const input = (o: Partial<CardPdfInput> = {}): CardPdfInput => ({
  examName: 'Combined Recruitment Examination',
  examShortName: 'CRE',
  year: 2026,
  candidate: { rollNo: 'SG26000123', name: 'Venkata Satya Reddy', dob: '1999-07-21' },
  photo: photo(),
  centre: { id: 'C-007', name: 'Government Degree College', district: 'D03', address: 'College Road, Rajampet' },
  shift: { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
  seatNo: 118,
  accommodations: { groundFloor: true, scribe: false },
  version: 3,
  issuedAt: '2026-12-05T04:30:00.000Z',
  qrUrl: cardUrl('http://localhost:8080', signCardToken('dev-only-qr-secret', CAND, 3)),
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

  it('prints everything a candidate and an invigilator need', async () => {
    const text = pageText(await renderCardPdf(input()));
    for (const must of [
      'Saptagiri State Recruitment Board',
      'Combined Recruitment Examination (CRE) 2026',
      'ADMIT CARD',
      'SG26000123',
      'Venkata Satya Reddy',
      '21 Jul 1999',
      'Government Degree College',
      'College Road, Rajampet',
      'Annamayya', // district code D03 resolved to its name
      'Shift 2',
      '12 Dec 2026',
      '14:30 - 17:30',
      '118',
      'Ground-floor seating',
      'Version 3',
      'issued 2026-12-05 04:30:00 UTC',
      'http://localhost:8080/v/',
    ]) {
      expect(text, must).toContain(must);
    }
  });

  it('shows accommodations: none / scribe / both', async () => {
    expect(pageText(await renderCardPdf(input({ accommodations: { groundFloor: false, scribe: false } })))).toContain('None');
    expect(pageText(await renderCardPdf(input({ accommodations: { groundFloor: false, scribe: true } })))).toContain('Scribe provided');
    const both = pageText(await renderCardPdf(input({ accommodations: { groundFloor: true, scribe: true } })));
    expect(both).toContain('Ground-floor seating');
    expect(both).toContain('Scribe provided');
  });

  it('draws a QR code that encodes exactly the verification URL (module matrix rebuilt from the PDF)', async () => {
    const url = input().qrUrl;
    const expected = qrMatrix(url);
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
    expect(qrMatrix(`${url}x`)).not.toEqual(expected);
    // fits in the box with room for a quiet zone
    expect(n * m).toBeLessThanOrEqual(112.0001);
  });

  it('is deterministic: same card => same bytes, so a retry overwrites the object with identical content', async () => {
    const a = await renderCardPdf(input());
    const b = await renderCardPdf(input());
    expect(b.equals(a)).toBe(true);
    expect((await renderCardPdf(input({ version: 4 }))).equals(a)).toBe(false);
    expect((await renderCardPdf(input({ seatNo: 119 }))).equals(a)).toBe(false);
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

  it('survives long names/addresses and scripts the standard fonts cannot draw, without spilling onto a second page', async () => {
    const pdf = await renderCardPdf(
      input({
        candidate: { rollNo: 'SG26000999', name: 'శ్రీనివాస రెడ్డి ' + 'Gopalakrishnan '.repeat(8), dob: '2000-01-01' },
        centre: { id: 'C-9', name: 'A very long centre name '.repeat(6), district: 'Somewhere', address: 'An extremely long address line, '.repeat(20) },
      }),
    );
    expect((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length).toBe(1);
    expect(pdf.length).toBeGreaterThan(5 * 1024);
  });

  it('formats dates and timestamps without touching time zones', () => {
    expect(fmtDate('2026-12-05')).toBe('5 Dec 2026');
    expect(fmtDate('garbage')).toBe('garbage');
    expect(fmtStamp('2026-12-05T04:30:00.123Z')).toBe('2026-12-05 04:30:00 UTC');
    expect(printable('Reddy \u0c36\u0c4d\u0c30\u0c40 \u00e9')).toBe('Reddy ???? \u00e9');
  });
});
