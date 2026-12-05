/* A stand-in for the tablet camera at the check-in desk.
   It takes the REAL admit card of the demo candidate (the page he prints from), frames the QR code the way a phone or tablet camera sees a sheet
   held up to it, and writes a short MJPEG clip: an empty desk, then the sheet slides into view and stays.
   Chromium plays that clip as its fake camera (--use-file-for-fake-video-capture), so the desk page runs its real camera + QR reader path.

     node camera.mjs [role=candidate]  ->  work/camera/feed.mjpeg                                                                              */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, tokenFor } from './lib.mjs';
import { headlessShell, loadPlaywright } from './pw.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '..', 'work', 'camera');
mkdirSync(out, { recursive: true });

const W = 960;
const H = 720;
const QR_PX = 330; // the QR code spans this many pixels of the camera frame once the sheet has settled
const PAPER = { w: 820, h: 640 };

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: headlessShell() });
try {
  const token = await tokenFor('candidate');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 3 });
  await ctx.addInitScript((t) => localStorage.setItem('ph.token', t), token);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/portal/admit-card`, { waitUntil: 'networkidle' });
  const sheet = page.locator('article.ac-sheet').first();
  await sheet.scrollIntoViewIfNeeded();
  const qr = await sheet.evaluate((el) => {
    const q = el.querySelector('svg.ac-qrsvg').getBoundingClientRect();
    const s = el.getBoundingClientRect();
    return { cx: q.x - s.x + q.width / 2, cy: q.y - s.y + q.height / 2, size: q.width, sheetW: s.width };
  });
  const cardPng = path.join(out, 'card.png');
  await sheet.screenshot({ path: cardPng });
  await ctx.close();

  // the sheet, enlarged so that the QR code is QR_PX wide, laid on a paper-sized slab, tilted a little
  const k = QR_PX / qr.size; // output pixels per CSS pixel of the card
  const layerHtml = `<!doctype html><meta charset="utf-8"><style>
    html,body{margin:0;background:transparent}
    #stage{width:${PAPER.w + 160}px;height:${PAPER.h + 160}px;position:relative}
    #paper{position:absolute;left:50%;top:50%;width:${PAPER.w}px;height:${PAPER.h}px;margin:-${PAPER.h / 2}px 0 0 -${PAPER.w / 2}px;transform:rotate(-2.1deg);background:#fff;overflow:hidden;box-shadow:0 26px 46px rgba(10,14,20,.38),0 4px 10px rgba(10,14,20,.25)}
    #paper img{position:absolute;width:${(qr.sheetW * k).toFixed(1)}px;left:${(PAPER.w / 2 - qr.cx * k).toFixed(1)}px;top:${(PAPER.h / 2 - qr.cy * k).toFixed(1)}px}
  </style><div id="stage"><div id="paper"><img src="file://${cardPng}"></div></div>`;
  const layerPage = await (await browser.newContext({ viewport: { width: PAPER.w + 160, height: PAPER.h + 160 }, deviceScaleFactor: 1 })).newPage();
  writeFileSync(path.join(out, 'layer.html'), layerHtml);
  await layerPage.goto(`file://${path.join(out, 'layer.html')}`);
  await layerPage.waitForFunction(() => document.querySelector('img').complete);
  await layerPage.screenshot({ path: path.join(out, 'layer.png'), omitBackground: true });
} finally {
  await browser.close();
}

// the clip: 1.1 s of an empty desk, then the sheet glides in for 0.9 s (ease out) and rests with a faint sway of the hand; 18 s, then it repeats
const P = 'min(1,max(0,(t-1.1)/0.9))';
const E = `(1-pow(1-${P},3))`;
const filter = [
  `color=c=0xa9b1b9:s=${W}x${H}:r=15:d=18,format=rgb24,noise=alls=6:allf=t[desk]`,
  `[0:v]format=rgba[layer]`,
  `[desk][layer]overlay=x='(W-w)/2+(1-${E})*620+2.2*sin(t*2.3)*${E}':y='(H-h)/2+(1-${E})*330+1.6*sin(t*1.7+1)*${E}':format=auto,format=yuvj420p`,
].join(';');
const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-framerate', '15', '-i', path.join(out, 'layer.png'), '-filter_complex', filter, '-t', '18', '-r', '15', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'mjpeg', path.join(out, 'feed.mjpeg')], { stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`${path.join(out, 'feed.mjpeg')}  (QR ${QR_PX}px)`);
