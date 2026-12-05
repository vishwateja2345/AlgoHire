/* Renders the video: frames of the HTML timeline captured by headless Chromium, in parallel, piped to ffmpeg.
 *
 *   node render.mjs --out ../out/demo.mp4                 full render
 *   node render.mjs --stills 12,40.5,90 --dir ../work/stills   PNG stills of single moments (design review)
 *   node render.mjs --range 10,12,9 --sheet ../work/stills/s.png --only s02   nine stills from 10 s to 12 s, tiled into one picture (--cols 3 --tile 640)
 *   node render.mjs --film tour ...                        the long tour instead of the 3-minute film
 *   node render.mjs --from 30 --to 60 --out ../out/part.mp4    a part
 *   node render.mjs --scale 0.5 ...                       half-size preview (4x faster)
 * Options: --jobs 4  --fps 30  --crf 15  --only s01,s02 (build only these scenes)  --shot png|jpeg
 */
import { spawn, spawnSync } from 'node:child_process';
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

/* the film uses the portal's own typefaces (Noto Sans, Noto Serif for documents, Noto Sans Mono for consoles); they come from the web app's dependencies
   and are copied next to the renderer rather than committed */
for (const [file, scope, pkg, src] of [
  ['NotoSans-var.woff2', '@fontsource-variable', 'noto-sans', 'noto-sans-latin-wght-normal.woff2'],
  ['NotoSerif-var.woff2', '@fontsource-variable', 'noto-serif', 'noto-serif-latin-wght-normal.woff2'],
  ['NotoSansMono-400.woff2', '@fontsource', 'noto-sans-mono', 'noto-sans-mono-latin-400-normal.woff2'],
  ['NotoSansMono-500.woff2', '@fontsource', 'noto-sans-mono', 'noto-sans-mono-latin-500-normal.woff2'],
  ['NotoSansMono-600.woff2', '@fontsource', 'noto-sans-mono', 'noto-sans-mono-latin-600-normal.woff2'],
]) {
  const dest = path.join(here, 'fonts', file);
  if (existsSync(dest)) continue;
  const source = ['node_modules', path.join('web', 'node_modules')].map((d) => path.resolve(here, '..', '..', d, scope, pkg, 'files', src)).find(existsSync);
  if (!source) throw new Error(`${pkg} is missing: run npm ci in the repository root`);
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(source, dest);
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
  const q = `?film=${encodeURIComponent(args.film ?? 'short')}${args.only ? `&only=${encodeURIComponent(args.only)}` : ''}`;
  await page.goto(base + q);
  const duration = await page.evaluate(() => window.__ready);
  return { page, duration };
}

try {
  if (args.stills || args.range) {
    const dir = path.resolve(args.dir ?? path.join(here, '..', 'work', 'stills'));
    mkdirSync(dir, { recursive: true });
    const { page, duration } = await openPage();
    const times = args.range
      ? (([a, b, n]) => Array.from({ length: n }, (_, i) => +(a + ((b - a) * i) / Math.max(1, n - 1)).toFixed(3)))(String(args.range).split(',').map(Number))
      : String(args.stills).split(',').map(Number);
    const files = [];
    for (const t of times) {
      await page.evaluate((x) => window.__seek(x), Math.min(t, duration - 1 / FPS));
      const file = path.join(dir, `t${t.toFixed(2).padStart(7, '0')}.png`);
      await page.screenshot({ path: file, type: 'png' });
      files.push(file);
      console.log(file);
    }
    if (args.sheet) {
      // all the stills as one picture, in time order: `--sheet ../work/stills/sheet.png --cols 3 --tile 640`
      const cols = Number(args.cols ?? 3);
      const tile = Number(args.tile ?? 640);
      const list = path.join(dir, '_sheet.txt');
      writeFileSync(list, files.map((f) => `file '${f}'\nduration 1`).join('\n') + `\nfile '${files.at(-1)}'\n`);
      const out = path.resolve(args.sheet);
      mkdirSync(path.dirname(out), { recursive: true });
      const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', `fps=1,scale=${tile}:-1,tile=${cols}x${Math.ceil(files.length / cols)}`, '-frames:v', '1', out], { stdio: 'inherit' });
      rmSync(list, { force: true });
      if (r.status === 0) console.log(`sheet ${out}`);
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
