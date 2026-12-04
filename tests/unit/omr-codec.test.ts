import { describe, expect, it } from 'vitest';
import { deflateSync, crc32 } from 'node:zlib';
import { PNG } from 'pngjs';
import { CORRUPT_KINDS, DEGRADES, SHEET_HEIGHT, SHEET_WIDTH, corruptPng, decodeSheet, encodeSheet } from '@ph/domain';

/** deterministic pseudo-random answer string with blanks and multi-marks */
function answers(seed: number, n = 150): string {
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  return Array.from({ length: n }, () => {
    const x = rnd();
    return x < 0.1 ? '-' : x < 0.16 ? '*' : 'ABCD'[Math.floor(rnd() * 4)];
  }).join('');
}

const ROLL = 'SG26000123';

describe('omr codec: clean sheets', () => {
  it('round-trips roll number, shift, blanks, multi-marks and every option exactly', () => {
    const responses = answers(7);
    expect(responses).toMatch(/-/);
    expect(responses).toMatch(/\*/);
    const png = encodeSheet({ rollNo: ROLL, shift: 2, responses });
    const out = decodeSheet(png);
    expect(out).toMatchObject({ ok: true, rollNo: ROLL, shift: 2, responses });
    expect(out.ok && out.confidence).toBe(1);
  });

  it('is deterministic: the same input always produces the same bytes (so hashes identify a scan)', () => {
    const a = encodeSheet({ rollNo: ROLL, shift: 1, responses: answers(3) });
    const b = encodeSheet({ rollNo: ROLL, shift: 1, responses: answers(3) });
    expect(a.equals(b)).toBe(true);
    expect(encodeSheet({ rollNo: ROLL, shift: 1, responses: answers(4) }).equals(a)).toBe(false);
  });

  it('is a small real raster (a few KB, 600x1100)', () => {
    const png = encodeSheet({ rollNo: ROLL, shift: 3, responses: answers(11) });
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(SHEET_WIDTH);
    expect(png.readUInt32BE(20)).toBe(SHEET_HEIGHT);
    expect(png.length).toBeLessThan(12_000);
  });

  it('supports sheets with fewer questions than the maximum', () => {
    const png = encodeSheet({ rollNo: 'SG26000001', shift: 9, responses: 'A-*DCB' });
    expect(decodeSheet(png)).toMatchObject({ ok: true, shift: 9, responses: 'A-*DCB' });
  });

  it('rejects input it cannot draw instead of drawing something wrong', () => {
    expect(() => encodeSheet({ rollNo: 'sg26', shift: 1, responses: 'A' })).toThrow();
    expect(() => encodeSheet({ rollNo: ROLL, shift: 0, responses: 'A' })).toThrow();
    expect(() => encodeSheet({ rollNo: ROLL, shift: 1, responses: 'AXB' })).toThrow();
    expect(() => encodeSheet({ rollNo: ROLL, shift: 1, responses: '' })).toThrow();
    expect(() => encodeSheet({ rollNo: ROLL, shift: 1, responses: 'A'.repeat(151) })).toThrow();
  });

  it('decodes the same sheet re-encoded by other tools (8-bit grey with every PNG filter, RGB, grey+alpha, RGBA)', () => {
    const responses = answers(21);
    const original = encodeSheet({ rollNo: ROLL, shift: 2, responses });
    const rgba = PNG.sync.read(original).data;
    const grey = Buffer.alloc(SHEET_WIDTH * SHEET_HEIGHT);
    for (let i = 0; i < grey.length; i++) grey[i] = rgba[i * 4]!;
    for (const filterType of [0, 1, 2, 3, 4]) {
      const p = new PNG({ width: SHEET_WIDTH, height: SHEET_HEIGHT, colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8 });
      p.data = Buffer.from(grey);
      const bytes = PNG.sync.write(p, { colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8, filterType });
      expect(decodeSheet(bytes), `filter ${filterType}`).toMatchObject({ ok: true, rollNo: ROLL, responses });
    }
    for (const colorType of [2, 4, 6] as const) {
      const p = new PNG({ width: SHEET_WIDTH, height: SHEET_HEIGHT });
      p.data = Buffer.from(rgba);
      const bytes = PNG.sync.write(p, { colorType, inputColorType: 6, inputHasAlpha: true });
      expect(decodeSheet(bytes), `colour type ${colorType}`).toMatchObject({ ok: true, rollNo: ROLL, responses });
    }
  });
});

describe('omr codec: degraded sheets are UNREADABLE, never a wrong answer', () => {
  it.each(DEGRADES.filter((d) => d !== 'none'))('degrade %s is refused for busy and for blank sheets alike', (degrade) => {
    for (const responses of [answers(5), '-'.repeat(150), 'A'.repeat(150), '*'.repeat(150)]) {
      const out = decodeSheet(encodeSheet({ rollNo: ROLL, shift: 1, responses, degrade }));
      expect(out.ok).toBe(false);
      expect(out.ok === false && out.kind).toBe('UNREADABLE');
    }
  });

  it('a single smudged bubble row makes the whole sheet UNREADABLE (no guessing)', () => {
    const png = encodeSheet({ rollNo: ROLL, shift: 1, responses: answers(9) });
    const img = PNG.sync.read(png);
    // grey blob over the centre of question 1, option B
    const cx = 40 + 53;
    const cy = 150 + 15;
    for (let y = cy - 4; y <= cy + 4; y++) for (let x = cx - 4; x <= cx + 4; x++) for (let c = 0; c < 3; c++) img.data[(y * SHEET_WIDTH + x) * 4 + c] = 128;
    const out = decodeSheet(PNG.sync.write(img));
    expect(out).toMatchObject({ ok: false, kind: 'UNREADABLE' });
    expect(out.ok === false && out.reason).toContain('AMBIGUOUS_ROW 1');
  });

  it('a damaged header block fails its checksum instead of yielding another candidate\'s roll number', () => {
    const png = encodeSheet({ rollNo: ROLL, shift: 1, responses: answers(9) });
    const img = PNG.sync.read(png);
    // toggle the last bit of the 2nd roll-number character (bit 40: 'G' -> 'H'): crisp black/white and a valid
    // alphabet index, so only the checksum can catch it
    const x0 = 50 + (40 % 50) * 10;
    const y0 = 52 + Math.floor(40 / 50) * 14;
    const was = img.data[(y0 * SHEET_WIDTH + x0) * 4]!;
    for (let y = y0; y < y0 + 10; y++) for (let x = x0; x < x0 + 10; x++) for (let c = 0; c < 3; c++) img.data[(y * SHEET_WIDTH + x) * 4 + c] = was === 0 ? 255 : 0;
    expect(decodeSheet(PNG.sync.write(img))).toMatchObject({ ok: false, kind: 'UNREADABLE', reason: 'HEADER_CHECKSUM' });
  });
});

describe('omr codec: corrupt files are CORRUPT (and never throw)', () => {
  const png = encodeSheet({ rollNo: ROLL, shift: 1, responses: answers(13) });

  it.each(CORRUPT_KINDS)('variant %s', (kind) => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const out = decodeSheet(corruptPng(png, kind, seed));
      expect(out).toMatchObject({ ok: false, kind: 'CORRUPT' });
    }
  });

  it('a file cut at ANY byte is CORRUPT (even one that only lost its IEND chunk)', () => {
    for (let cut = 0; cut < png.length; cut++) expect(decodeSheet(png.subarray(0, cut))).toMatchObject({ ok: false, kind: 'CORRUPT' });
  });

  it('trailing bytes after IEND are CORRUPT', () => {
    expect(decodeSheet(Buffer.concat([png, Buffer.from('x')]))).toMatchObject({ ok: false, kind: 'CORRUPT', reason: 'TRAILING_BYTES' });
  });

  it('a decompression bomb (tiny file claiming a normal size, inflating to tens of MB) is rejected cheaply', () => {
    const chunk = (type: string, data: Buffer) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write(type, 4, 'latin1');
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
      return Buffer.concat([head, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(SHEET_WIDTH, 0);
    ihdr.writeUInt32BE(SHEET_HEIGHT, 4);
    ihdr[8] = 8;
    const bomb = Buffer.concat([
      png.subarray(0, 8),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.alloc(40 * 1024 * 1024), { level: 9 })),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(bomb.length).toBeLessThan(200_000);
    const t0 = Date.now();
    expect(decodeSheet(bomb)).toMatchObject({ ok: false, kind: 'CORRUPT' });
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('random bytes and random bit flips never throw and never produce a different confident answer', () => {
    let s = 99;
    const rnd = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const original = decodeSheet(png);
    for (let i = 0; i < 300; i++) {
      const b = Buffer.from(png);
      const flips = 1 + Math.floor(rnd() * 3);
      for (let f = 0; f < flips; f++) b[Math.floor(rnd() * b.length)]! ^= 1 << Math.floor(rnd() * 8);
      const out = decodeSheet(b);
      if (out.ok) expect(out).toEqual(original);
      else expect(out.kind).toBe('CORRUPT');
    }
    for (let i = 0; i < 50; i++) expect(decodeSheet(Buffer.from(Array.from({ length: 200 }, () => Math.floor(rnd() * 256))))).toMatchObject({ ok: false, kind: 'CORRUPT' });
  });
});

describe('omr codec: throughput', () => {
  it('decodes at least 150 sheets per second of CPU time', () => {
    const sheets = Array.from({ length: 20 }, (_, i) => encodeSheet({ rollNo: `SG26${String(i).padStart(6, '0')}`, shift: 1 + (i % 3), responses: answers(i + 1) }));
    decodeSheet(sheets[0]!); // warm up
    const n = 400;
    // CPU time of this process, not wall-clock, so other work on a busy machine cannot fail the check
    const c0 = process.cpuUsage();
    for (let i = 0; i < n; i++) expect(decodeSheet(sheets[i % sheets.length]!).ok).toBe(true);
    const cpu = process.cpuUsage(c0);
    const perSec = n / ((cpu.user + cpu.system) / 1e6);
    console.log(`omr decode throughput: ${Math.round(perSec)} sheets/s (single process, clean 1-bit sheets)`);
    expect(perSec).toBeGreaterThan(150);
  });
});
