#!/usr/bin/env node
/* Stills of a chapter (or of one page) of the tour, at evenly spaced moments, tiled into one contact sheet:

     node demo/tools/tour-stills.mjs controller                  every page of the chapter, 6 stills each
     node demo/tools/tour-stills.mjs controller-alloc --n 9      one page, nine stills
     node demo/tools/tour-stills.mjs keys --n 4 --scale 0.35     smaller and fewer

   Writes demo/work/stills/tour/<name>/ (the stills and sheet.png) and prints the path. The times come from render/tour/cues.js, so they stay right while the other chapters grow.
   It takes the render lock (demo/work/.render-lock) so that only one browser renders at a time on this machine; a lock older than 10 minutes is stale. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEGMENTS } from '../render/tour/cues.js';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const name = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i < 0 ? d : argv[i + 1];
};
if (!name) {
  console.error('usage: node demo/tools/tour-stills.mjs <chapter | chapter-page> [--n 6] [--scale 0.5] [--cols 3]');
  process.exit(2);
}
const segs = SEGMENTS.filter((s) => s.chapter === name || s.sceneId === name);
if (!segs.length) {
  console.error(`no chapter or page "${name}" in the tour (pages: ${SEGMENTS.map((s) => s.sceneId).join(', ')})`);
  process.exit(2);
}
const n = Number(opt('n', 6));
const scale = opt('scale', '0.5');
const cols = opt('cols', String(Math.min(3, n)));
const times = segs.flatMap((s) => Array.from({ length: n }, (_, i) => +(s.start + 0.15 + ((s.end - s.start - 0.3) * i) / Math.max(1, n - 1)).toFixed(2)));
const dir = path.join(demo, 'work', 'stills', 'tour', name);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const lock = path.join(demo, 'work', '.render-lock');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 10 * 60 * 1000) rmSync(lock, { recursive: true, force: true });
for (;;) {
  try {
    mkdirSync(lock);
    break;
  } catch {
    sleep(5000);
  }
}
try {
  const only = [...new Set(segs.map((s) => s.chapter))].join(',');
  const r = spawnSync(
    process.execPath,
    [path.join(demo, 'render', 'render.mjs'), '--film', 'tour', '--only', only, '--stills', times.join(','), '--scale', scale, '--dir', dir, '--sheet', path.join(dir, 'sheet.png'), '--cols', cols, '--tile', '640', '--jobs', '1'],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  if (r.status !== 0) process.exitCode = r.status ?? 1;
} finally {
  rmSync(lock, { recursive: true, force: true });
}
console.log(`\n${segs.map((s) => `${s.sceneId} ${s.start}-${s.end} s`).join('\n')}\nsheet: ${path.join(dir, 'sheet.png')}`);
