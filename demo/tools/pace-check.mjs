#!/usr/bin/env node
/* Finds dead time in a film. The user's brief is "fast, point to point, no time wasted": this renders small stills of the film at a few frames a second, measures how much
   the picture changes from one still to the next, and reports every stretch where almost nothing changes (a still frame, or only the cursor moving) for longer than a limit.

     node tools/pace-check.mjs                          the short film
     node tools/pace-check.mjs --film tour --only controller
     node tools/pace-check.mjs --from 34 --to 95 --fps 6 --limit 1.0 --still 0.5

   Change is the average difference in brightness between neighbouring stills (0 to 255). A moving cursor on its own is about 0.1 to 0.3; text appearing, a number
   counting, a camera move or a window sliding is above 1. `--still` is the level under which nothing is happening (default 0.5).
   Exits 1 if a stretch is longer than `--fail` seconds (default: never fails; it reports).                                                                           */
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
const film = args.film ?? 'short';
const mod = await import(film === 'tour' ? '../render/tour/cues.js' : '../render/cues.js');
const scenes = film === 'tour' ? mod.SEGMENTS.map((s) => ({ id: s.sceneId, start: s.start, end: s.end })) : Object.entries(mod.SCENES).flatMap(([id, s]) => (id === 's03' ? mod.BEAT_IDS.map((b, i) => ({ id: b, start: mod.BEAT_START[i], end: mod.BEAT_START[i] + mod.BEAT_DUR[i] })) : [{ id, start: s.start, end: s.end }]));
const fps = Number(args.fps ?? 5);
const from = Number(args.from ?? 0);
const to = Number(args.to ?? mod.DURATION);
const LIMIT = Number(args.limit ?? 1.0);
const STILL = Number(args.still ?? 0.5);
const dir = path.resolve(here, '..', 'work', 'pace', `${film}-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const times = [];
for (let t = from; t < to - 1e-9; t += 1 / fps) times.push(+t.toFixed(2));
const r = spawnSync('node', [path.resolve(here, '..', 'render', 'render.mjs'), '--film', film, ...(args.only ? ['--only', args.only] : []), '--stills', times.join(','), '--scale', '0.25', '--dir', dir], { stdio: ['ignore', 'ignore', 'inherit'] });
if (r.status !== 0) process.exit(r.status ?? 1);

// the average brightness of |still - previous still|, per still
const f = spawnSync('ffmpeg', ['-v', 'error', '-framerate', String(fps), '-pattern_type', 'glob', '-i', path.join(dir, 't*.png'), '-vf', 'format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 26 });
const change = [...f.stdout.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
change[0] = 99; // the first still has nothing before it

const sceneAt = (t) => scenes.find((s) => t >= s.start - 1e-6 && t < s.end - 1e-6)?.id ?? '-';
const stretches = [];
let run = null;
change.forEach((c, i) => {
  const t = times[i];
  if (c < STILL) run = run ? { ...run, end: t + 1 / fps } : { start: t - 1 / fps, end: t + 1 / fps, min: c };
  else if (run) {
    stretches.push(run);
    run = null;
  }
});
if (run) stretches.push(run);
const dead = stretches.map((s) => ({ ...s, len: s.end - Math.max(s.start, from) })).filter((s) => s.len >= LIMIT - 1e-6);

const span = to - from;
const stillTime = stretches.reduce((n, s) => n + s.len ?? 0, 0);
const deadTime = dead.reduce((n, s) => n + s.len, 0);
console.log(`${film}: ${from}-${to} s at ${fps} stills a second; "nothing changes" = under ${STILL}`);
const avg = change.slice(1).reduce((a, b) => a + b, 0) / Math.max(1, change.length - 1);
console.log(`average change ${avg.toFixed(2)}; ${dead.length} stretch(es) of ${LIMIT} s or more with nothing happening, ${deadTime.toFixed(1)} s of ${span.toFixed(1)} s (${((100 * deadTime) / span).toFixed(1)} %)`);
for (const s of dead) console.log(`  ${s.start.toFixed(1)} s to ${s.end.toFixed(1)} s (${s.len.toFixed(1)} s)  in ${sceneAt((s.start + s.end) / 2)}`);
// busiest and quietest scenes
const per = scenes
  .filter((s) => s.end > from && s.start < to)
  .map((s) => {
    const xs = change.filter((_, i) => times[i] >= s.start && times[i] < s.end && i > 0);
    return { id: s.id, mean: xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length), quiet: xs.filter((x) => x < STILL).length / fps };
  });
console.log('scene       change   seconds with nothing happening');
for (const p of per) console.log(`${p.id.padEnd(12)}${p.mean.toFixed(2).padStart(6)}   ${p.quiet.toFixed(1)}`);
if (args.fail && dead.some((s) => s.len > Number(args.fail))) process.exit(1);
rmSync(dir, { recursive: true, force: true });
