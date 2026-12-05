#!/usr/bin/env node
/* Lays a recorded voice-over (and, if you like, music) under the finished picture.

     node mux.mjs                                  voice clips from ./audio, picture from ./out/ParikshaHub-demo-3min.mp4
     node mux.mjs --audio audio-scratch            use another folder (the scratch voice from tools/scratch-vo.mjs, for a pacing check)
     node mux.mjs --music bed.mp3                  a music bed, ducked under the voice (-18 dB, fades in and out)
     node mux.mjs --max-speedup 1.1                a clip longer than its slot is sped up by at most this much (default 1.08)
     node mux.mjs --single voiceover.mp3 --at 0.8  one long recording instead of clips, placed at 0.8 s

   Clips are found by cue id (S01.mp3, S02.1.wav, S03.04.m4a ...): the ids are in voiceover/cue-sheet.md. Every clip starts where its picture starts.
   The result is loudness-normalised (-16 LUFS, the level of online video), carries the subtitles as a soft track, and the picture is not re-encoded.
   The subtitles are rebuilt from the real length of each clip: voiceover/ParikshaHub-demo.srt is overwritten beside the video. */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CUES, DURATION, spoken } from './render/cues.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []),
);
const video = path.resolve(here, args.video ?? 'out/ParikshaHub-demo-3min.mp4');
const audioDir = path.resolve(here, args.audio ?? 'audio');
const out = path.resolve(here, args.out ?? 'out/ParikshaHub-demo-3min-voiced.mp4');
const maxUp = Number(args['max-speedup'] ?? 1.08);
const EXT = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'aif', 'aiff'];

const run = (cmd, a) => spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 1 << 26 });
const probe = (file) => {
  const r = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return Number(r.stdout.trim());
};
if (!existsSync(video)) {
  console.error(`no picture at ${video}: render it first (node render/render.mjs)`);
  process.exit(1);
}

/* ---- which clips we have */
const clips = [];
if (args.single) {
  const file = path.resolve(here, args.single);
  clips.push({ id: 'voiceover', file, at: Number(args.at ?? 0.8), slot: Infinity, dur: probe(file), text: CUES.map(spoken).join(' ') });
} else {
  const files = existsSync(audioDir) ? readdirSync(audioDir) : [];
  for (const c of CUES) {
    const name = EXT.map((e) => `${c.id}.${e}`).find((f) => files.includes(f));
    if (name) clips.push({ id: c.id, file: path.join(audioDir, name), at: c.at, slot: c.slot, dur: probe(path.join(audioDir, name)), text: spoken(c).replace('Pareeksha Hub', 'ParikshaHub') });
  }
  const missing = CUES.filter((c) => !clips.some((k) => k.id === c.id)).map((c) => c.id);
  if (!clips.length) {
    console.error(`no clips in ${audioDir}. Generate them from voiceover/clips/*.txt and name them by id, e.g. S01.mp3`);
    process.exit(1);
  }
  if (missing.length) console.warn(`missing clips (silence there): ${missing.join(', ')}`);
}

/* ---- fit, report */
console.log('clip       starts   length   slot   note');
for (const k of clips) {
  k.tempo = k.dur > k.slot ? Math.min(maxUp, k.dur / k.slot) : 1;
  k.len = k.dur / k.tempo;
  const over = k.len - k.slot;
  const note = k.tempo > 1 ? `sped up ${k.tempo.toFixed(2)}x` : '';
  const warn = over > 0.05 ? `  !! runs ${over.toFixed(1)} s into the next picture: regenerate it a little faster` : k.at + k.len > DURATION ? '  !! runs past the end' : '';
  console.log(`${k.id.padEnd(9)} ${k.at.toFixed(1).padStart(6)}s ${k.len.toFixed(1).padStart(6)}s ${Number.isFinite(k.slot) ? k.slot.toFixed(1).padStart(5) : '    -'}   ${note}${warn}`);
}

/* ---- subtitles from the real lengths */
const stamp = (sec) => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const srtFile = path.join(path.dirname(out), 'ParikshaHub-demo.srt');
if (!args.single) {
  writeFileSync(srtFile, clips.map((k, i) => `${i + 1}\n${stamp(k.at)} --> ${stamp(k.at + k.len + 0.15)}\n${k.text}\n`).join('\n'));
}

/* ---- the filter graph */
const inputs = ['-i', video];
const filters = [];
clips.forEach((k, i) => {
  inputs.push('-i', k.file);
  const ms = Math.round(k.at * 1000);
  filters.push(`[${i + 1}:a]aresample=48000,aformat=channel_layouts=stereo,${k.tempo > 1 ? `atempo=${k.tempo.toFixed(4)},` : ''}adelay=${ms}|${ms}[c${i}]`);
});
const voiceIn = clips.map((_, i) => `[c${i}]`).join('');
filters.push(`${voiceIn}amix=inputs=${clips.length}:normalize=0:dropout_transition=0,apad=whole_dur=${DURATION},atrim=0:${DURATION},loudnorm=I=-16:TP=-1.5:LRA=11[vo]`);
let mapAudio = '[vo]';
let idx = clips.length + 1;
if (args.music) {
  inputs.push('-stream_loop', '-1', '-i', path.resolve(here, args.music));
  filters.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${DURATION},volume=0.2,afade=t=in:st=0:d=2.5,afade=t=out:st=${DURATION - 3.5}:d=3.5[mus]`);
  filters.push(`[vo]asplit=2[vo1][vo2]`);
  filters.push(`[mus][vo2]sidechaincompress=threshold=0.02:ratio=9:attack=25:release=500:makeup=1[duck]`);
  filters.push(`[vo1][duck]amix=inputs=2:normalize=0,alimiter=limit=0.89,loudnorm=I=-16:TP=-1.5:LRA=11[mix]`);
  mapAudio = '[mix]';
  idx += 1;
}
const subIn = !args.single && !args['no-captions'];
if (subIn) inputs.push('-i', srtFile);

const cmd = [
  '-y', '-loglevel', 'error', '-stats',
  ...inputs,
  '-filter_complex', filters.join(';'),
  '-map', '0:v', '-map', mapAudio,
  ...(subIn ? ['-map', `${idx}:0`, '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng'] : []),
  '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
  '-t', String(DURATION), '-movflags', '+faststart',
  out,
];
const r = spawnSync('ffmpeg', cmd, { stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`\nwrote ${out}${subIn ? `\nsubtitles ${srtFile}` : ''}`);
