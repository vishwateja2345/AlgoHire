/* Generated stand-ins for the binary things the API serves: candidate photo, answer-sheet image, admit-card PDF. */

const INK = '#17203a';

export function photoSvg(seed: string): string {
  let h = 7;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const skin = ['#c68e68', '#a86f4c', '#d9a780', '#8f5a3b'][h % 4]!;
  const shirt = ['#2b4c9b', '#0e6b5c', '#b7791f', '#4a5270'][(h >> 3) % 4]!;
  const hair = ['#1b1410', '#2a1c14', '#120e0c'][(h >> 5) % 3]!;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 150" width="120" height="150"><rect width="120" height="150" fill="#e9e2d0"/><path d="M8 150c4-34 24-46 52-46s48 12 52 46z" fill="${shirt}"/><rect x="50" y="86" width="20" height="22" rx="8" fill="${skin}"/><ellipse cx="60" cy="62" rx="26" ry="31" fill="${skin}"/><path d="M33 58c0-24 16-34 28-34s27 10 26 34c-6-12-14-17-27-17s-21 5-27 17z" fill="${hair}"/></svg>`;
}

/** An OMR answer sheet: fiducials, timing track, roll-number columns and 150 questions as 15 × 10 groups of A–D bubbles. */
export function sheetSvg(o: { rollNo: string; shift: number; answers: string; faint?: boolean; skew?: number }): string {
  const W = 880;
  const H = 720;
  const cols = 15;
  const rows = 10;
  const gx = 56;
  const gy = 56;
  const x0 = 38;
  const y0 = 150;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="IBM Plex Mono, ui-monospace, monospace">`);
  parts.push(`<rect width="${W}" height="${H}" fill="#fbf8f1"/>`);
  const g = o.skew ? ` transform="rotate(${o.skew} ${W / 2} ${H / 2})"` : '';
  parts.push(`<g${g} opacity="${o.faint ? 0.55 : 1}">`);
  for (const [x, y] of [[14, 14], [W - 26, 14], [14, H - 26], [W - 26, H - 26]] as const) parts.push(`<rect x="${x}" y="${y}" width="12" height="12" fill="${INK}"/>`);
  for (let i = 0; i < 28; i++) parts.push(`<rect x="2" y="${40 + i * 24}" width="7" height="4" fill="${INK}"/>`);
  parts.push(`<text x="40" y="52" font-size="15" font-weight="700" fill="${INK}" letter-spacing="2">SAPTAGIRI STATE RECRUITMENT BOARD</text>`);
  parts.push(`<text x="40" y="74" font-size="11" fill="#4a5270" letter-spacing="3">OMR ANSWER SHEET · SHIFT ${o.shift} · 150 QUESTIONS</text>`);
  // roll number block
  parts.push(`<text x="40" y="104" font-size="9" fill="#7c8296" letter-spacing="2">ROLL NUMBER</text>`);
  [...o.rollNo].forEach((ch, i) => {
    const x = 44 + i * 26;
    parts.push(`<rect x="${x - 9}" y="108" width="20" height="18" fill="#e9e2d0" stroke="#d2c9b3"/><text x="${x + 1}" y="122" font-size="12" text-anchor="middle" fill="${INK}">${ch}</text>`);
  });
  parts.push(`<text x="420" y="104" font-size="9" fill="#7c8296" letter-spacing="2">MARK ONE BUBBLE PER QUESTION. DARKEN FULLY.</text>`);
  const opts = ['A', 'B', 'C', 'D'];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const q = r * cols + c;
      const ans = o.answers[q] ?? '-';
      const cx = x0 + c * gx;
      const cy = y0 + r * gy;
      parts.push(`<text x="${cx}" y="${cy + 3}" font-size="9" fill="#4a5270">${q + 1}</text>`);
      opts.forEach((ch, k) => {
        const filled = ans === ch || ans === '*';
        parts.push(`<circle cx="${cx + 22}" cy="${cy - 4 + k * 12.5}" r="4.6" fill="${filled ? INK : 'none'}" stroke="${INK}" stroke-width="0.9"/>`);
      });
    }
  }
  parts.push(`</g></svg>`);
  return parts.join('');
}

/** A one-page PDF with a few lines of text: enough for the Download button to produce a real, openable file. */
export function pdfBlob(title: string, lines: string[]): Blob {
  const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1');
  let y = 770;
  let content = `BT /F2 20 Tf 56 ${y} Td (${esc(title)}) Tj ET\n`;
  y -= 34;
  for (const l of lines) {
    content += `BT /F1 12 Tf 56 ${y} Td (${esc(l)}) Tj ET\n`;
    y -= 20;
  }
  content += `0.09 0.125 0.227 RG 2 w 56 ${y + 8} 480 0 re S\n`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 6 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ];
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([out], { type: 'application/pdf' });
}

export const svgBlob = (svg: string): Blob => new Blob([svg], { type: 'image/svg+xml' });
