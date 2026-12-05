/* Contact sheet of a recorded shot: evenly spaced frames in one image, to review footage without playing it.
 *   node contact.mjs <shot> [count=12] [cols=4]  ->  work/contact/<shot>.png   (frame times are printed) */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [name, count = '12', cols = '4'] = process.argv.slice(2);
const dir = path.resolve(here, '..', 'work', 'footage', name);
const shot = JSON.parse(readFileSync(path.join(dir, 'shot.json'), 'utf8'));
const n = Number(count);
const picks = [];
for (let i = 0; i < n; i++) {
  const ms = (shot.durationMs * (i + 0.5)) / n;
  let idx = 0;
  for (let k = 0; k < shot.frames.length; k++) if (shot.frames[k][0] <= ms) idx = k;
  picks.push({ ms, file: shot.frames[idx][1] });
}
const rows = Math.ceil(n / Number(cols));
const out = path.resolve(here, '..', 'work', 'contact');
mkdirSync(out, { recursive: true });
const list = path.join(out, `${name}.txt`);
writeFileSync(list, picks.map((p) => `file '${path.join(dir, 'frames', p.file)}'\nduration 1`).join('\n') + `\nfile '${path.join(dir, 'frames', picks.at(-1).file)}'\n`);
const png = path.join(out, `${name}.png`);
const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', `fps=1,scale=640:-1,tile=${cols}x${rows}`, '-frames:v', '1', png], { stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`${png}\n` + picks.map((p, i) => `${i + 1}: ${(p.ms / 1000).toFixed(1)}s`).join('  '));
