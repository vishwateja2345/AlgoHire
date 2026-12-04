import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';

/**
 * OMR sheet codec: a pure, deterministic raster format shared by the scan-hub simulator (renders
 * sheets), the scanning worker (reads them), tests and scenario oracles.
 *
 * A sheet is an 8-bit greyscale PNG of fixed size (600 x 1100):
 *   - four solid fiducial squares in the corners (the decoder verifies they are solid and crisp,
 *     which is how blur / noise / faint ink / skew are detected regardless of the answers),
 *   - a header band: a block code of 1-bit cells carrying the roll number, shift and question count
 *     protected by a CRC-16,
 *   - 5 columns x 30 rows of questions; each row has four bubbles (A-D). An empty bubble is an outlined
 *     ring, a marked one is a filled disc. Two filled discs in one row = multi-marked ('*').
 *
 * The decoder is deliberately conservative: anything it cannot read with certainty is UNREADABLE (a
 * human looks at it), anything that is not a structurally valid PNG of the right size is CORRUPT
 * (rescan). It never guesses: a wrong confident answer is the worst failure of an OMR pipeline.
 */

export const SHEET_WIDTH = 600;
export const SHEET_HEIGHT = 1100;
export const MAX_QUESTIONS = 150;
export const OPTIONS = ['A', 'B', 'C', 'D'] as const;
/** characters of a response string: option letter, '-' blank, '*' multi-marked */
export const RESPONSE_RE = /^[A-D*-]+$/;
export const ROLL_RE = /^[0-9A-Z-]{1,16}$/;
/** a few KB for real sheets; the cap protects the worker from absurd uploads */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export type Degrade = 'none' | 'blur' | 'noise' | 'skew' | 'faint';
export const DEGRADES: Degrade[] = ['none', 'blur', 'noise', 'skew', 'faint'];

export interface EncodeSheetInput {
  rollNo: string;
  shift: number;
  /** one char per question: A..D, '-' blank, '*' multi-marked */
  responses: string;
  degrade?: Degrade;
}

export type DecodeResult =
  | { ok: true; rollNo: string; shift: number; responses: string; confidence: number }
  | { ok: false; kind: 'UNREADABLE' | 'CORRUPT'; reason: string };

/* ------------------------------------------------------------------ geometry */
const FID = 24;
const FID_X = [12, SHEET_WIDTH - 12 - FID];
const FID_Y = [12, SHEET_HEIGHT - 12 - FID];
const FIDUCIALS = [
  { x: FID_X[0]!, y: FID_Y[0]! },
  { x: FID_X[1]!, y: FID_Y[0]! },
  { x: FID_X[0]!, y: FID_Y[1]! },
  { x: FID_X[1]!, y: FID_Y[1]! },
];

const HDR_X = 50;
const HDR_Y = 52;
const HDR_CELL = 10;
const HDR_PITCH_X = 10;
const HDR_PITCH_Y = 14;
const HDR_COLS = 50;
const HDR_ROWS = 3;
const HDR_BITS = HDR_COLS * HDR_ROWS;

const GRID_TOP = 150;
const ROW_H = 30;
const ROWS_PER_COL = 30;
const COL_X0 = 40;
const COL_W = 104;
const BUBBLE_DX = [34, 53, 72, 91];
const BUBBLE_R = 7;
const SAMPLE_R = 4;

const DARK_ON = 0.75;
const DARK_OFF = 0.25;
const FID_SOLID_MIN = 0.9;
const FID_HALO_MAX = 0.03;

const MAGIC = 0xb7;
const FORMAT_VERSION = 1;
const ROLL_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-';

const bubbleCenter = (q: number, opt: number): { x: number; y: number } => {
  const col = Math.floor(q / ROWS_PER_COL);
  const row = q % ROWS_PER_COL;
  return { x: COL_X0 + col * COL_W + BUBBLE_DX[opt]!, y: GRID_TOP + row * ROW_H + ROW_H / 2 };
};

/* ------------------------------------------------------------------ small utilities */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** The two bubbles drawn for a multi-marked row (deterministic so encoding is reproducible). */
function multiMarkPair(rollNo: string, q: number): [number, number] {
  const h = fnv(`${rollNo}:${q}`);
  const a = h % 4;
  return [a, (a + 1 + ((h >>> 2) % 3)) % 4];
}

/* ------------------------------------------------------------------ drawing */
const GLYPHS: Record<string, number[]> = {
  '0': [7, 5, 5, 5, 7],
  '1': [2, 6, 2, 2, 7],
  '2': [7, 1, 7, 4, 7],
  '3': [7, 1, 7, 1, 7],
  '4': [5, 5, 7, 1, 1],
  '5': [7, 4, 7, 1, 7],
  '6': [7, 4, 7, 5, 7],
  '7': [7, 1, 1, 2, 2],
  '8': [7, 5, 7, 5, 7],
  '9': [7, 5, 7, 1, 7],
  A: [2, 5, 7, 5, 5],
  B: [6, 5, 6, 5, 6],
  C: [3, 4, 4, 4, 3],
  D: [6, 5, 5, 5, 6],
};

class Canvas {
  readonly data: Uint8Array;
  constructor(
    readonly w: number,
    readonly h: number,
  ) {
    this.data = new Uint8Array(w * h).fill(255);
  }
  rect(x: number, y: number, w: number, h: number, v: number): void {
    for (let yy = Math.max(0, y); yy < Math.min(this.h, y + h); yy++) this.data.fill(v, yy * this.w + Math.max(0, x), yy * this.w + Math.min(this.w, x + w));
  }
  /** Filled disc of radius r; with rInner it is a ring (pixels strictly inside rInner stay untouched). */
  disc(cx: number, cy: number, r: number, v: number, rInner?: number): void {
    const r2 = r * r;
    const ri2 = rInner === undefined ? -1 : rInner * rInner;
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 <= r2 && d2 > ri2 && x >= 0 && y >= 0 && x < this.w && y < this.h) this.data[y * this.w + x] = v;
      }
    }
  }
  text(s: string, x: number, y: number, scale: number, v: number): void {
    let cx = x;
    for (const ch of s) {
      const g = GLYPHS[ch];
      if (g) for (let r = 0; r < 5; r++) for (let c = 0; c < 3; c++) if (g[r]! & (4 >> c)) this.rect(cx + c * scale, y + r * scale, scale, scale, v);
      cx += 4 * scale;
    }
  }
}

/* ------------------------------------------------------------------ header block code */
/** Header payload bits followed by their CRC-16 (computed over the payload zero-padded to whole bytes). */
function headerBits(rollNo: string, shift: number, nq: number): number[] {
  const bits: number[] = [];
  const put = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  put(MAGIC, 8);
  put(FORMAT_VERSION, 4);
  put(shift, 4);
  put(nq, 8);
  put(rollNo.length, 5);
  for (const ch of rollNo) put(ROLL_ALPHABET.indexOf(ch), 6);
  put(crc16(packBits(bits)), 16);
  return bits;
}

function packBits(bits: number[]): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((b, i) => (bytes[i >> 3]! |= b << (7 - (i & 7))));
  return bytes;
}

/* ------------------------------------------------------------------ encode */
export function isValidResponses(responses: string, questions?: number): boolean {
  return RESPONSE_RE.test(responses) && responses.length >= 1 && responses.length <= MAX_QUESTIONS && (questions === undefined || responses.length === questions);
}

export function encodeSheet(input: EncodeSheetInput): Buffer {
  const { rollNo, shift, responses } = input;
  if (!ROLL_RE.test(rollNo)) throw new Error(`encodeSheet: invalid roll number ${JSON.stringify(rollNo)}`);
  if (!Number.isInteger(shift) || shift < 1 || shift > 9) throw new Error(`encodeSheet: invalid shift ${shift}`);
  if (!isValidResponses(responses)) throw new Error('encodeSheet: responses must be 1..150 chars of A-D, - or *');
  const nq = responses.length;
  const c = new Canvas(SHEET_WIDTH, SHEET_HEIGHT);

  for (const f of FIDUCIALS) c.rect(f.x, f.y, FID, FID, 0);

  const bits = headerBits(rollNo, shift, nq);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) c.rect(HDR_X + (i % HDR_COLS) * HDR_PITCH_X, HDR_Y + Math.floor(i / HDR_COLS) * HDR_PITCH_Y, HDR_CELL, HDR_CELL, 0);
  }

  const cols = Math.ceil(nq / ROWS_PER_COL);
  for (let col = 0; col < cols; col++) {
    OPTIONS.forEach((o, k) => c.text(o, COL_X0 + col * COL_W + BUBBLE_DX[k]! - 3, GRID_TOP - 16, 2, 0));
  }
  for (let q = 0; q < nq; q++) {
    const label = String(q + 1);
    const { y } = bubbleCenter(q, 0);
    c.text(label, COL_X0 + Math.floor(q / ROWS_PER_COL) * COL_W + 22 - label.length * 8, y - 5, 2, 0);
    const ch = responses[q]!;
    const filled = ch === '*' ? multiMarkPair(rollNo, q) : ch === '-' ? [] : [OPTIONS.indexOf(ch as 'A')];
    for (let k = 0; k < 4; k++) {
      const p = bubbleCenter(q, k);
      if (filled.includes(k)) c.disc(p.x, p.y, BUBBLE_R - 0.5, 0);
      else c.disc(p.x, p.y, BUBBLE_R, 0, BUBBLE_R - 1.6);
    }
  }

  const degrade = input.degrade ?? 'none';
  if (degrade === 'none') return writeBilevelPng(c.data, SHEET_WIDTH, SHEET_HEIGHT);
  let pixels = c.data;
  if (degrade === 'faint') pixels = faint(pixels);
  else if (degrade === 'blur') pixels = blur(blur(pixels, SHEET_WIDTH, SHEET_HEIGHT, 4), SHEET_WIDTH, SHEET_HEIGHT, 4);
  else if (degrade === 'noise') pixels = noise(pixels, fnv(`${rollNo}|${shift}|${responses}`));
  else if (degrade === 'skew') pixels = skew(pixels, SHEET_WIDTH, SHEET_HEIGHT, 3.5);

  // degraded sheets carry grey tones, so they need the 8-bit encoder
  const png = new PNG({ width: SHEET_WIDTH, height: SHEET_HEIGHT, colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8 });
  png.data = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  return PNG.sync.write(png, { colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8, deflateLevel: 9 });
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** A clean sheet is pure black and white: a 1-bit PNG is ~5x smaller than 8-bit grey (pngjs cannot write 1-bit). */
function writeBilevelPng(pixels: Uint8Array, w: number, h: number): Buffer {
  const rowBytes = Math.ceil(w / 8);
  const raw = Buffer.alloc((rowBytes + 1) * h); // filter type 0 per row
  for (let y = 0; y < h; y++) {
    const o = y * (rowBytes + 1) + 1;
    for (let x = 0; x < w; x++) if (pixels[y * w + x]! >= 128) raw[o + (x >> 3)]! |= 0x80 >> (x & 7);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 1; // bit depth
  ihdr[9] = 0; // grey
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
}

function faint(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = Math.round(255 - (255 - src[i]!) * 0.45);
  return out;
}

function noise(src: Uint8Array, seed: number): Uint8Array {
  const rnd = mulberry32(seed);
  const out = Uint8Array.from(src);
  for (let i = 0; i < out.length; i++) if (rnd() < 0.4) out[i] = rnd() < 0.5 ? 0 : 255;
  return out;
}

function blur(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  const tmp = new Uint8Array(src.length);
  const out = new Uint8Array(src.length);
  const n = 2 * radius + 1;
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += src[y * w + Math.min(w - 1, Math.max(0, x))]!;
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = Math.round(sum / n);
      sum += src[y * w + Math.min(w - 1, x + radius + 1)]! - src[y * w + Math.max(0, x - radius)]!;
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = Math.round(sum / n);
      sum += tmp[Math.min(h - 1, y + radius + 1) * w + x]! - tmp[Math.max(0, y - radius) * w + x]!;
    }
  }
  return out;
}

function skew(src: Uint8Array, w: number, h: number, degrees: number): Uint8Array {
  const out = new Uint8Array(src.length).fill(255);
  const a = (degrees * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const cx = w / 2;
  const cy = h / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = Math.round(cos * (x - cx) + sin * (y - cy) + cx);
      const sy = Math.round(-sin * (x - cx) + cos * (y - cy) + cy);
      if (sx >= 0 && sy >= 0 && sx < w && sy < h) out[y * w + x] = src[sy * w + sx]!;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ PNG structure (corruption detection) */
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface PngShape {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  idat: Buffer[];
}

/**
 * Walks every chunk and checks signature, lengths, CRCs and that the file ends exactly after IEND.
 * Returns the IHDR facts and the IDAT payloads, or the reason the bytes are corrupt. Done before the
 * (expensive and allocation-hungry) inflate so a hostile or truncated upload is rejected in microseconds.
 */
function inspectPng(buf: Buffer): ({ ok: true } & PngShape) | { ok: false; reason: string } {
  if (buf.length === 0) return { ok: false, reason: 'EMPTY' };
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return { ok: false, reason: 'BAD_SIGNATURE' };
  let pos = 8;
  let shape: PngShape | null = null;
  const idat: Buffer[] = [];
  for (;;) {
    if (pos + 12 > buf.length) return { ok: false, reason: 'TRUNCATED' };
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) return { ok: false, reason: 'TRUNCATED' };
    const expected = buf.readUInt32BE(pos + 8 + len);
    if (crc32(buf.subarray(pos + 4, pos + 8 + len)) >>> 0 !== expected) return { ok: false, reason: 'BAD_CHUNK_CRC' };
    if (!shape) {
      if (type !== 'IHDR' || len !== 13) return { ok: false, reason: 'BAD_STRUCTURE' };
      shape = {
        width: buf.readUInt32BE(pos + 8),
        height: buf.readUInt32BE(pos + 12),
        bitDepth: buf[pos + 16]!,
        colorType: buf[pos + 17]!,
        interlace: buf[pos + 20]!,
        idat,
      };
    } else if (type === 'IDAT') idat.push(buf.subarray(pos + 8, pos + 8 + len));
    pos += 12 + len;
    if (type === 'IEND') {
      if (idat.length === 0) return { ok: false, reason: 'BAD_STRUCTURE' };
      return pos === buf.length ? { ok: true, ...shape } : { ok: false, reason: 'TRAILING_BYTES' };
    }
  }
}

/**
 * Non-interlaced greyscale (1 or 8 bit) and 8-bit grey+alpha / RGB / RGBA are decoded natively; palette, 16-bit and
 * interlaced images (rare from scanners) go through the generic pngjs path.
 */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

function nativeLayout(shape: PngShape): { channels: number; bpp: number; rowBytes: number } | null {
  const channels = CHANNELS[shape.colorType];
  if (shape.interlace !== 0 || channels === undefined) return null;
  if (shape.colorType === 0 && shape.bitDepth === 1) return { channels, bpp: 1, rowBytes: Math.ceil(shape.width / 8) };
  if (shape.bitDepth === 8) return { channels, bpp: channels, rowBytes: shape.width * channels };
  return null;
}

/** Inflates the image data and undoes the per-row PNG filters; `bpp` is the filter stride (bytes per pixel, at least 1). */
function unfilter(shape: PngShape, rowBytes: number, bpp: number): Buffer {
  const expected = (rowBytes + 1) * shape.height;
  const raw = inflateSync(Buffer.concat(shape.idat), { maxOutputLength: expected + 1 }); // cap: a tiny file must not inflate to gigabytes
  if (raw.length !== expected) throw new Error('image data has the wrong length');
  const out = Buffer.alloc(rowBytes * shape.height);
  for (let y = 0; y < shape.height; y++) {
    const filter = raw[y * (rowBytes + 1)]!;
    const src = y * (rowBytes + 1) + 1;
    const dst = y * rowBytes;
    const up = dst - rowBytes; // previous row (only read when y > 0)
    // one tight loop per filter type: the choice is made once per row, not once per byte
    switch (filter) {
      case 0:
        raw.copy(out, dst, src, src + rowBytes);
        break;
      case 1:
        for (let i = 0; i < rowBytes; i++) out[dst + i] = (raw[src + i]! + (i >= bpp ? out[dst + i - bpp]! : 0)) & 0xff;
        break;
      case 2:
        if (y === 0) raw.copy(out, dst, src, src + rowBytes);
        else for (let i = 0; i < rowBytes; i++) out[dst + i] = (raw[src + i]! + out[up + i]!) & 0xff;
        break;
      case 3:
        for (let i = 0; i < rowBytes; i++) {
          const a = i >= bpp ? out[dst + i - bpp]! : 0;
          const b = y > 0 ? out[up + i]! : 0;
          out[dst + i] = (raw[src + i]! + ((a + b) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < rowBytes; i++) {
          const a = i >= bpp ? out[dst + i - bpp]! : 0;
          const b = y > 0 ? out[up + i]! : 0;
          const c = y > 0 && i >= bpp ? out[up + i - bpp]! : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          out[dst + i] = (raw[src + i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        break;
      default:
        throw new Error(`bad filter type ${filter}`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ decode */
abstract class Raster {
  /** 0 = white .. 255 = black */
  abstract ink(x: number, y: number): number;
  /** mean darkness (0..1) of a rectangle */
  rectDarkness(x: number, y: number, w: number, h: number): number {
    let sum = 0;
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) sum += this.ink(xx, yy);
    return sum / (w * h * 255);
  }
  discDarkness(cx: number, cy: number, r: number): number {
    let sum = 0;
    let n = 0;
    for (let y = cy - r; y <= cy + r; y++) {
      for (let x = cx - r; x <= cx + r; x++) {
        if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r) {
          sum += this.ink(x, y);
          n++;
        }
      }
    }
    return sum / (n * 255);
  }
}

/** Unfiltered rows of a natively decoded image (what our own encoder writes, and what most scanners produce). */
class NativeRaster extends Raster {
  constructor(
    private readonly rows: Buffer,
    private readonly rowBytes: number,
    private readonly bitDepth: number,
    private readonly channels: number,
  ) {
    super();
  }
  ink(x: number, y: number): number {
    if (this.bitDepth === 1) return (this.rows[y * this.rowBytes + (x >> 3)]! >> (7 - (x & 7))) & 1 ? 0 : 255;
    const i = y * this.rowBytes + x * this.channels;
    if (this.channels < 3) return 255 - this.rows[i]!; // grey (+ alpha: ignored)
    return 255 - (this.rows[i]! + this.rows[i + 1]! + this.rows[i + 2]!) / 3; // colour scans are averaged (alpha ignored)
  }
}

/** pngjs output (always RGBA, 8 bit) for everything else a real scanner might produce. */
class RgbaRaster extends Raster {
  constructor(
    private readonly rgba: Buffer,
    private readonly w: number,
    private readonly grey: boolean,
  ) {
    super();
  }
  ink(x: number, y: number): number {
    const i = (y * this.w + x) * 4;
    return 255 - (this.grey ? this.rgba[i]! : (this.rgba[i]! + this.rgba[i + 1]! + this.rgba[i + 2]!) / 3);
  }
}

const unreadable = (reason: string): DecodeResult => ({ ok: false, kind: 'UNREADABLE', reason });
const corrupt = (reason: string): DecodeResult => ({ ok: false, kind: 'CORRUPT', reason });
const margin = (d: number): number => Math.abs(d - 0.5) * 2;

function rasterOf(png: Buffer, shape: PngShape): Raster {
  const layout = nativeLayout(shape);
  if (layout) return new NativeRaster(unfilter(shape, layout.rowBytes, layout.bpp), layout.rowBytes, shape.bitDepth, layout.channels);
  const decoded = PNG.sync.read(png, { checkCRC: false });
  if (decoded.width !== SHEET_WIDTH || decoded.height !== SHEET_HEIGHT || decoded.data.length !== SHEET_WIDTH * SHEET_HEIGHT * 4) throw new Error('wrong dimensions after decode');
  // colour type 4 = grey + alpha: one channel is enough; colour scans are averaged
  return new RgbaRaster(decoded.data, SHEET_WIDTH, shape.colorType === 0 || shape.colorType === 4);
}

export function decodeSheet(png: Buffer): DecodeResult {
  if (png.length > MAX_IMAGE_BYTES) return corrupt('TOO_LARGE');
  const shape = inspectPng(png);
  if (!shape.ok) return corrupt(shape.reason);
  if (shape.width !== SHEET_WIDTH || shape.height !== SHEET_HEIGHT) return corrupt(`WRONG_DIMENSIONS ${shape.width}x${shape.height}`);

  let img: Raster;
  try {
    img = rasterOf(png, shape);
  } catch (e) {
    return corrupt(`DECODE_ERROR ${(e as Error).message.slice(0, 120)}`);
  }

  let minMargin = 1;

  // 1. fiducials: solid and crisp, or the geometry below cannot be trusted
  let solid = 1;
  let halo = 0;
  for (const f of FIDUCIALS) {
    solid = Math.min(solid, img.rectDarkness(f.x + 2, f.y + 2, FID - 4, FID - 4));
    const outerN = (FID + 10) * (FID + 10);
    const innerN = (FID + 2) * (FID + 2);
    const ring = img.rectDarkness(f.x - 5, f.y - 5, FID + 10, FID + 10) * outerN - img.rectDarkness(f.x - 1, f.y - 1, FID + 2, FID + 2) * innerN;
    halo = Math.max(halo, ring / (outerN - innerN));
  }
  if (solid < 0.5) return unreadable('FIDUCIAL_MISSING');
  if (solid < FID_SOLID_MIN) return unreadable('FIDUCIAL_WEAK');
  if (halo > FID_HALO_MAX) return unreadable('IMAGE_BLURRED');

  // 2. header block code
  const bits: number[] = [];
  for (let i = 0; i < HDR_BITS; i++) {
    const d = img.rectDarkness(HDR_X + (i % HDR_COLS) * HDR_PITCH_X + 3, HDR_Y + Math.floor(i / HDR_COLS) * HDR_PITCH_Y + 3, 4, 4);
    if (d >= DARK_ON) bits.push(1);
    else if (d <= DARK_OFF) bits.push(0);
    else return unreadable('HEADER_AMBIGUOUS');
    minMargin = Math.min(minMargin, margin(d));
  }
  let at = 0;
  const take = (width: number): number => {
    let v = 0;
    for (let i = 0; i < width; i++) v = (v << 1) | bits[at++]!;
    return v;
  };
  if (take(8) !== MAGIC) return unreadable('HEADER_MAGIC');
  const version = take(4);
  const shift = take(4);
  const nq = take(8);
  const rollLen = take(5);
  if (version !== FORMAT_VERSION || shift < 1 || shift > 9 || nq < 1 || nq > MAX_QUESTIONS || rollLen < 1 || rollLen > 16) return unreadable('HEADER_INVALID');
  let rollNo = '';
  for (let i = 0; i < rollLen; i++) {
    const idx = take(6);
    if (idx >= ROLL_ALPHABET.length) return unreadable('HEADER_INVALID');
    rollNo += ROLL_ALPHABET[idx];
  }
  const payloadBits = at;
  const crcRead = take(16);
  if (crc16(packBits(bits.slice(0, payloadBits))) !== crcRead) return unreadable('HEADER_CHECKSUM');
  if (bits.slice(payloadBits + 16).some((b) => b === 1)) return unreadable('HEADER_INVALID');

  // 3. bubbles. One ambiguous row is enough to refuse the sheet: a human transcribes it rather than us guessing.
  const out: string[] = [];
  for (let q = 0; q < nq; q++) {
    let marked = 0;
    let last = -1;
    for (let k = 0; k < 4; k++) {
      const p = bubbleCenter(q, k);
      const d = img.discDarkness(p.x, p.y, SAMPLE_R);
      if (d >= DARK_ON) {
        marked++;
        last = k;
      } else if (d > DARK_OFF) return unreadable(`AMBIGUOUS_ROW ${q + 1}`);
      minMargin = Math.min(minMargin, margin(d));
    }
    out.push(marked === 0 ? '-' : marked === 1 ? OPTIONS[last]! : '*');
  }
  return { ok: true, rollNo, shift, responses: out.join(''), confidence: Math.round(minMargin * 1000) / 1000 };
}

/* ------------------------------------------------------------------ corrupt variants (simulator + tests) */
export type CorruptKind = 'truncate' | 'bad-signature' | 'bad-crc' | 'wrong-dimensions' | 'garbage' | 'empty';
export const CORRUPT_KINDS: CorruptKind[] = ['truncate', 'bad-signature', 'bad-crc', 'wrong-dimensions', 'garbage', 'empty'];

/** Produces bytes a flaky scanner / network could plausibly deliver instead of `png`. Deterministic in `seed`. */
export function corruptPng(png: Buffer, kind: CorruptKind, seed = 1): Buffer {
  const rnd = mulberry32(seed);
  switch (kind) {
    case 'empty':
      return Buffer.alloc(0);
    case 'truncate':
      return png.subarray(0, Math.max(9, Math.floor(png.length * (0.3 + rnd() * 0.5))));
    case 'bad-signature': {
      const b = Buffer.from(png);
      b[1] = 0x51;
      return b;
    }
    case 'bad-crc': {
      const b = Buffer.from(png);
      const at = 41 + Math.floor(rnd() * Math.max(1, b.length - 60)); // somewhere inside the IDAT payload
      b[at] = b[at]! ^ 0xff;
      return b;
    }
    case 'wrong-dimensions': {
      const small = new PNG({ width: 300, height: 550, colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8 });
      small.data = Buffer.alloc(300 * 550, 255);
      return PNG.sync.write(small, { colorType: 0, inputColorType: 0, inputHasAlpha: false, bitDepth: 8 });
    }
    case 'garbage': {
      const b = Buffer.alloc(Math.max(64, Math.floor(png.length / 2)));
      for (let i = 0; i < b.length; i++) b[i] = Math.floor(rnd() * 256);
      return b;
    }
  }
}
