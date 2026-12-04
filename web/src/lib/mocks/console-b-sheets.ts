/* Generated stand-ins for scanned answer sheets, used by the mock review queue. The geometry follows the real OMR codec
   (libs/domain/src/omr.ts): a 600 x 1100 portrait raster, fiducial squares in the corners, a header block code, and five
   columns of 30 rows of four bubbles (A-D), question q at column floor(q/30), row q%30. */
import { rng } from './core';

export const SHEET_W = 600;
export const SHEET_H = 1100;
const FID = 24;
const GRID_TOP = 150;
const ROW_H = 30;
const ROWS_PER_COL = 30;
const COL_X0 = 40;
const COL_W = 104;
const BUBBLE_DX = [34, 53, 72, 91];
const R = 7;
const INK = '#1d1d22';

export type Degrade = 'none' | 'faint' | 'blur' | 'skew' | 'noise' | 'stain';

export interface SheetSpec {
  rollNo: string;
  shift: number;
  /** one char per question: A..D, '-' blank, '*' multi-marked */
  answers: string;
  degrade?: Degrade;
  /** what the sheet header block code shows, when it should disagree with the roll number */
  seed?: string;
}

const cache = new Map<string, Blob>();

export function sheetBlob(spec: SheetSpec): Blob {
  const key = `${spec.rollNo}|${spec.shift}|${spec.answers}|${spec.degrade ?? 'none'}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const b = new Blob([sheetSvg(spec)], { type: 'image/svg+xml' });
  if (cache.size > 40) cache.delete(cache.keys().next().value as string);
  cache.set(key, b);
  return b;
}

/** Bytes that are not an image at all: what a quarantined (corrupt) upload looks like to the browser. */
export function garbageBlob(seed: string, n = 2048): Blob {
  const r = rng(`garbage:${seed}`);
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = Math.floor(r() * 256);
  // a PNG signature cut short: it starts like a file and stops being one
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a], 0);
  return new Blob([bytes], { type: 'application/octet-stream' });
}

function sheetSvg(s: SheetSpec): string {
  const r = rng(`sheet:${s.rollNo}:${s.seed ?? ''}:${s.degrade ?? ''}`);
  const deg = s.degrade ?? 'none';
  const ink = deg === 'faint' ? '#8e8e96' : INK;
  const ring = deg === 'faint' ? '#b9b9c0' : '#4b4b55';
  const o: string[] = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SHEET_W} ${SHEET_H}" width="${SHEET_W}" height="${SHEET_H}" font-family="Menlo, Consolas, monospace">`);
  if (deg === 'blur') o.push(`<defs><filter id="b" x="-2%" y="-2%" width="104%" height="104%"><feGaussianBlur stdDeviation="1.25"/></filter></defs>`);
  o.push(`<rect width="${SHEET_W}" height="${SHEET_H}" fill="#fbfaf5"/>`);
  const tilt = deg === 'skew' ? ` transform="rotate(1.7 ${SHEET_W / 2} ${SHEET_H / 2})"` : '';
  o.push(`<g${tilt}${deg === 'blur' ? ' filter="url(#b)"' : ''}>`);

  for (const [x, y] of [[12, 12], [SHEET_W - 12 - FID, 12], [12, SHEET_H - 12 - FID], [SHEET_W - 12 - FID, SHEET_H - 12 - FID]] as const) o.push(`<rect x="${x}" y="${y}" width="${FID}" height="${FID}" fill="${INK}"/>`);

  // header block code: 50 x 3 one-bit cells
  for (let row = 0; row < 3; row++) for (let col = 0; col < 50; col++) if (r() < 0.5) o.push(`<rect x="${50 + col * 10}" y="${52 + row * 14}" width="8" height="10" fill="${INK}"/>`);
  o.push(`<text x="50" y="112" font-size="11" fill="#55555f" letter-spacing="1.5">SAPTAGIRI STATE RECRUITMENT BOARD</text>`);
  o.push(`<text x="50" y="126" font-size="10" fill="#55555f" letter-spacing="1">ROLL ${s.rollNo}   SHIFT ${s.shift}   150 QUESTIONS</text>`);

  for (let col = 0; col < 5; col++) {
    ['A', 'B', 'C', 'D'].forEach((ch, k) => o.push(`<text x="${COL_X0 + col * COL_W + BUBBLE_DX[k]! - 3}" y="${GRID_TOP - 6}" font-size="10" fill="#55555f">${ch}</text>`));
  }
  // row guides every five rows, as printed sheets have
  for (let col = 0; col < 5; col++) for (let row = 0; row < ROWS_PER_COL; row += 5) o.push(`<rect x="${COL_X0 + col * COL_W - 8}" y="${GRID_TOP + row * ROW_H}" width="${COL_W - 6}" height="${ROW_H}" fill="#f1efe6"/>`);

  for (let q = 0; q < 150; q++) {
    const col = Math.floor(q / ROWS_PER_COL);
    const row = q % ROWS_PER_COL;
    const y = GRID_TOP + row * ROW_H + ROW_H / 2;
    o.push(`<text x="${COL_X0 + col * COL_W + 22}" y="${y + 3.5}" font-size="10" text-anchor="end" fill="#55555f">${q + 1}</text>`);
    const a = s.answers[q] ?? '-';
    const multi = a === '*' ? multiPair(s.rollNo, q) : null;
    for (let k = 0; k < 4; k++) {
      const filled = multi ? multi.includes(k) : a === 'ABCD'[k];
      const cx = COL_X0 + col * COL_W + BUBBLE_DX[k]!;
      // a mark is never a perfect disc: slight wobble and a little darker/lighter ink
      const rr = filled ? R - 0.2 + r() * 0.7 : R;
      o.push(filled ? `<circle cx="${cx + (r() - 0.5) * 0.8}" cy="${y + (r() - 0.5) * 0.8}" r="${rr.toFixed(2)}" fill="${ink}"/>` : `<circle cx="${cx}" cy="${y}" r="${R}" fill="none" stroke="${ring}" stroke-width="1.15"/>`);
    }
  }

  if (deg === 'noise') for (let i = 0; i < 150; i++) o.push(`<circle cx="${(20 + r() * 560).toFixed(1)}" cy="${(160 + r() * 920).toFixed(1)}" r="${(0.7 + r() * 1.6).toFixed(1)}" fill="#2a2a30" opacity="${(0.35 + r() * 0.45).toFixed(2)}"/>`);
  if (deg === 'stain') {
    o.push(`<ellipse cx="${300 + r() * 100}" cy="${520 + r() * 120}" rx="${90 + r() * 30}" ry="${60 + r() * 30}" fill="#8a5a2b" opacity="0.18"/>`);
    o.push(`<ellipse cx="${300 + r() * 100}" cy="${520 + r() * 120}" rx="${70 + r() * 20}" ry="${44 + r() * 20}" fill="none" stroke="#6b4420" stroke-width="2" opacity="0.28"/>`);
  }
  o.push('</g></svg>');
  return o.join('');
}

/** Deterministic pair of bubbles for a multi-marked row. */
function multiPair(roll: string, q: number): number[] {
  let h = 2166136261;
  for (const ch of `${roll}:${q}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const a = h % 4;
  return [a, (a + 1 + ((h >>> 2) % 3)) % 4];
}
