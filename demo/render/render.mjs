/* Renders the video: frames of the HTML timeline captured by headless Chromium, in parallel, piped to ffmpeg.
 *
 *   node render.mjs --out ../out/demo.mp4                 full render
 *   node render.mjs --stills 12,40.5,90 --dir ../work/stills   PNG stills of single moments (design review)
 *   node render.mjs --from 30 --to 60 --out ../out/part.mp4    a part
 *   node render.mjs --scale 0.5 ...                       half-size preview (4x faster)
 * Options: --jobs 4  --fps 30  --crf 15  --only s01,s02 (build only these scenes)  --shot png|jpeg
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessShell, loadPlaywright } from '../tools/pw.mjs';
import { serve } from './serve.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []),
);
const FPS = Number(args.fps ?? 30);
const JOBS = Number(args.jobs ?? 4);
const SCALE = Number(args.scale ?? 1);
const CRF = String(args.crf ?? 15);
const SHOT = args.shot ?? 'png';
const footage = path.resolve(here, '..', 'work', 'footage');

/* the one typeface of the film comes from the web app's own dependency; it is copied here rather than committed */
const font = path.join(here, 'fonts', 'NotoSans-var.woff2');
if (!existsSync(font)) {
  const source = ['node_modules', path.join('web', 'node_modules')].map((d) => path.resolve(here, '..', '..', d, '@fontsource-variable', 'noto-sans', 'files', 'noto-sans-latin-wght-normal.woff2')).find(existsSync);
  if (!source) throw new Error('Noto Sans is missing: run npm ci in the repository root');
  mkdirSync(path.dirname(font), { recursive: true });
  copyFileSync(source, font);
}
const { server, port, close } = await serve({ root: here, mounts: { '/footage': footage } });
const base = `http://127.0.0.1:${port}/`;
const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: headlessShell(), args: ['--force-color-profile=srgb', '--disable-lcd-text', '--font-render-hinting=none'] });

async function openPage() {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: SCALE });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('page error:', e.message));
  page.on('console', (m) => m.type() === 'error' && console.error('console:', m.text()));
  const q = args.only ? `?only=${encodeURIComponent(args.only)}` : '';
  await page.goto(base + q);
  const duration = await page.evaluate(() => window.__ready);
  return { page, duration };
}

try {
  if (args.stills) {
    const dir = path.resolve(args.dir ?? path.join(here, '..', 'work', 'stills'));
    mkdirSync(dir, { recursive: true });
    const { page } = await openPage();
    for (const t of String(args.stills).split(',').map(Number)) {
      await page.evaluate((x) => window.__seek(x), t);
      const file = path.join(dir, `t${t.toFixed(2).padStart(7, '0')}.png`);
      await page.screenshot({ path: file, type: 'png' });
      console.log(file);
    }
  } else {
    const first = await openPage();
    const total = Number(args.to ?? first.duration);
    const from = Number(args.from ?? 0);
    const out = path.resolve(args.out ?? path.join(here, '..', 'out', 'demo.mp4'));
    mkdirSync(path.dirname(out), { recursive: true });
    const f0 = Math.round(from * FPS);
    const f1 = Math.round(total * FPS);
    const count = f1 - f0;
    const jobs = Math.max(1, Math.min(JOBS, Math.ceil(count / 60)));
    const per = Math.ceil(count / jobs);
    const work = path.resolve(here, '..', 'work', 'segments');
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    console.log(`rendering ${count} frames (${from}s to ${total}s) with ${jobs} workers, scale ${SCALE}`);
    const started = Date.now();
    let done = 0;
    const segs = [];
    await Promise.all(
      Array.from({ length: jobs }, async (_, k) => {
        const a = f0 + k * per;
        const b = Math.min(f1, a + per);
        if (a >= b) return;
        const seg = path.join(work, `seg${String(k).padStart(2, '0')}.mp4`);
        segs[k] = seg;
        const { page } = k === 0 ? first : await openPage();
        const ff = spawn(
          'ffmpeg',
          [
            '-y', '-loglevel', 'error',
            '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', SHOT === 'png' ? 'png' : 'mjpeg', '-i', '-',
            '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p',
            '-c:v', 'libx264', '-preset', 'slow', '-crf', CRF, '-profile:v', 'high', '-pix_fmt', 'yuv420p',
            '-x264-params', 'keyint=60:min-keyint=60:scenecut=0',
            '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
            seg,
          ],
          { stdio: ['pipe', 'inherit', 'inherit'] },
        );
        const finished = new Promise((resolve, reject) => {
          ff.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg exited ${c}`))));
          ff.stdin.on('error', reject);
        });
        for (let f = a; f < b; f++) {
          await page.evaluate((t) => window.__seek(t), f / FPS);
          const buf = await page.screenshot({ type: SHOT, ...(SHOT === 'jpeg' ? { quality: 97 } : {}) });
          if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
          done++;
          if (done % 150 === 0) {
            const el = (Date.now() - started) / 1000;
            console.log(`  ${((done / count) * 100).toFixed(0)}%  ${done}/${count}  ${el.toFixed(0)}s elapsed, about ${(((count - done) * el) / done).toFixed(0)}s left`);
          }
        }
        ff.stdin.end();
        await finished;
      }),
    );
    const list = path.join(work, 'list.txt');
    writeFileSync(list, segs.filter(Boolean).map((f) => `file '${f}'`).join('\n'));
    await new Promise((resolve, reject) => {
      const c = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out], { stdio: 'inherit' });
      c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`concat exited ${code}`))));
    });
    console.log(`wrote ${out} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
  }
} finally {
  await browser.close();
  await close();
}
