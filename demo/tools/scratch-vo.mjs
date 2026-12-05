/* A scratch voice, so the picture can be watched with sound before the real narration exists, and so the pacing is checked on real audio.
   It speaks every cue with the macOS voice and writes audio-scratch/<id>.wav, then reports each clip's length against its slot.
   The scratch voice is a stand-in and is faster than a good narration voice: a clip that fits here fits there. It is not the deliverable.

     node tools/scratch-vo.mjs [voice=Samantha] [wordsPerMinute=165]
     node mux.mjs --audio audio-scratch --out out/ParikshaHub-demo-3min-scratch.mp4                                                         */
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CUES, spoken } from '../render/cues.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '..', 'audio-scratch');
const voice = process.argv[2] ?? 'Samantha';
const rate = process.argv[3] ?? '165';
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

let bad = 0;
for (const c of CUES) {
  const aiff = path.join(dir, `${c.id}.aiff`);
  const wav = path.join(dir, `${c.id}.wav`);
  const said = spawnSync('say', ['-v', voice, '-r', rate, '-o', aiff, '--', spoken(c).replace('Pareeksha Hub', 'Pa-reek-sha Hub')], { encoding: 'utf8' });
  if (said.status !== 0) throw new Error(`say failed: ${said.stderr}`);
  const conv = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', aiff, '-ar', '44100', '-ac', '1', wav]);
  if (conv.status !== 0) throw new Error('ffmpeg could not convert the clip');
  rmSync(aiff);
  const dur = Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', wav], { encoding: 'utf8' }).stdout.trim());
  const flag = dur > c.slot ? '  <- longer than its slot' : '';
  if (flag) bad++;
  console.log(`${c.id.padEnd(9)} ${dur.toFixed(1).padStart(5)} s of ${c.slot.toFixed(1)} s${flag}`);
}
console.log(bad ? `${bad} clip(s) do not fit at ${rate} wpm` : `every clip fits its slot at ${rate} words a minute`);
