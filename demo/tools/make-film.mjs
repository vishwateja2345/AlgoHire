#!/usr/bin/env node
/* Makes THE film, out/ParikshaHub.mp4: the walkthrough and then the tour, one picture, one soundtrack, chapters and subtitles inside the file.

     node demo/tools/make-film.mjs

   Needs the two parts first (each is made on its own, then joined here without re-encoding the picture):
     node demo/render/render.mjs --out demo/work/parts/walkthrough.mp4
     node demo/render/render.mjs --film tour --out demo/work/parts/tour.mp4
     node demo/tools/audio/build.mjs --film short && node demo/tools/audio/build.mjs --film tour
   It joins the two pictures and the two music and effects stems, then mixes the recorded voice over the whole (mux.mjs --film all). */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(demo, ...p);
const die = (msg) => {
  console.error(msg);
  process.exit(1);
};
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) die(`${cmd} failed (exit ${r.status})`);
};

const pictures = [at('work', 'parts', 'walkthrough.mp4'), at('work', 'parts', 'tour.mp4')];
const stems = { music: [at('work', 'audio', 'short', 'music.wav'), at('work', 'audio', 'tour', 'music.wav')], sfx: [at('work', 'audio', 'short', 'sfx.wav'), at('work', 'audio', 'tour', 'sfx.wav')] };
for (const f of [...pictures, ...stems.music, ...stems.sfx]) if (!existsSync(f)) die(`missing ${path.relative(demo, f)}: see the commands at the top of tools/make-film.mjs`);

const join = (files, out) => {
  const list = `${out}.txt`;
  writeFileSync(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
  run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out]);
  rmSync(list);
};

mkdirSync(at('work', 'audio', 'all'), { recursive: true });
console.log('joining the pictures and the stems');
join(pictures, at('work', 'parts', 'film.mp4'));
join(stems.music, at('work', 'audio', 'all', 'music.wav'));
join(stems.sfx, at('work', 'audio', 'all', 'sfx.wav'));

console.log('mixing the voice over the whole film');
run(process.execPath, [at('mux.mjs'), '--film', 'all']);
