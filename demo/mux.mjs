#!/usr/bin/env node
/* Lays the sound under the finished picture: the recorded voice-over, the music bed and the sound effects, with chapters and subtitles. The picture is not re-encoded.

     node mux.mjs                                  short film: the clips in ./audio, the picture out/ParikshaHub-demo-3min.mp4
     node mux.mjs --film tour                      the tour: CUES, DURATION and CHAPTERS from render/tour/cues.js, the clips in the same ./audio folder
     node mux.mjs --film all                       THE film: both, one after the other (render/all-cues.js): picture work/parts/film.mp4, stems work/audio/all, out/ParikshaHub.mp4
                                                   (tools/make-film.mjs prepares the picture and the stems and runs this)
     node mux.mjs --audio some-folder              another folder of clips
     node mux.mjs --single voiceover.mp3 --at 0.8  one long recording instead of clips, placed at 0.8 s
     node mux.mjs --max-speedup 1.1                a clip longer than its slot is sped up by at most this much (default 1.08)
     node mux.mjs --srt some/file.srt              where the subtitles are written (default: beside the output; they are also carried inside the mp4)
     node mux.mjs --bed-only                       no voice: the picture with the music and effects (work/audio/<film>/bed.wav), -18 LUFS

   Clips are found by cue id (S01.wav, S02.1.wav, S03.04.mp3 ...; one folder holds the lines of both films). A clip starts exactly at its cue's `at`: its own
   pre-roll is already in the file. render/voice-data.js (measured from the recording) says where the first and last word of each line are.

   Sound. If work/audio/<film>/ holds the stems built by  node tools/audio/build.mjs --film short|tour  they are used automatically: music.wav is ducked by the
   voice and sfx.wav is not.
     --no-bed          voice only (no music, no effects)         --no-music   effects only          --no-sfx   music only
     --bed file        a music bed of your own instead of music.wav (looped, faded in and out; also --music file)
     --stems dir       look for music.wav, sfx.wav and bed.wav in another folder

   The bed breathes (tools/audio/lib/duck.mjs): the music's gain is computed from the real clip windows. It steps down about 7 dB 0.3 s before a line's first
   word and returns 0.6 s after its last; in a real gap between lines it lifts a little; around each chapter edge a small lift lets the music's own riser and hit be
   heard; under the title and the end card it swells gently. A floor sits under all of it: in every line's window the voice stays at least 14 dB louder than the
   music (K-weighted and plain RMS; the promise is 12), so the duck is deeper where the music is loud. MUX.md (in the stems folder) lists every line.

   The picture comes first: the cut is the film's DURATION (render/cues.js), or the picture's own length if that is shorter; the sound is made to fit it exactly.
   Loudness is set in passes: the voice is brought to -17 LUFS, the mix is measured, one linear gain lands it on -16 LUFS (-18 LUFS for the bed alone), true peak at
   most -1.5 dBTP (checked on the finished file; the encode is repeated with a lower limit if it is not).
   Chapters come from CHAPTERS (the last one ends at the end of the cut). The subtitles are rebuilt from the real length of each clip: the .srt is overwritten beside
   the video. For tests: --duration seconds (cut earlier), --cues file (another cues module), --no-captions, --no-chapters, --keep (keep the intermediate wav files
   .mux-voice.wav, .mux-ducked.wav and .mux-premix.wav in the stems folder). */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyCurve, buildCurve, db, energies, measureLines, planWindows } from './tools/audio/lib/duck.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []),
);
const die = (msg) => {
  console.error(msg);
  process.exit(1);
};
const flag = (k) => args[k] === 'true';

/* ---- which film */
const film = args.film ?? 'short';
if (film !== 'short' && film !== 'tour' && film !== 'all') die('--film is short, tour or all (all: the walkthrough and the tour joined, render/all-cues.js; see tools/make-film.mjs)');
const cuesFile = args.cues ? path.resolve(args.cues) : path.join(here, 'render', film === 'tour' ? 'tour/cues.js' : film === 'all' ? 'all-cues.js' : 'cues.js');
if (!existsSync(cuesFile)) die(`no cues file at ${cuesFile}${film === 'tour' ? ': the tour is not planned yet (render/tour/cues.js)' : ''}`);
const cuesMod = await import(pathToFileURL(cuesFile).href);
const CUES = cuesMod.CUES ?? [];
const CHAPTERS = cuesMod.CHAPTERS ?? [];
const FILM = args.duration ? Number(args.duration) : cuesMod.DURATION;
if (!(FILM > 0)) die(`${cuesFile} has no DURATION`);
const spoken = cuesMod.spoken ?? ((c) => c.say ?? c.text);
const VOICE = await import(pathToFileURL(path.join(here, 'render', 'voice-data.js')).href).then((m) => m.VOICE).catch(() => null);

const NAMES = {
  short: { video: 'out/ParikshaHub-demo-3min.mp4', voiced: 'out/ParikshaHub-demo-3min-voiced.mp4', bed: 'out/ParikshaHub-demo-3min-bed.mp4', srt: 'ParikshaHub-demo.srt', audio: 'audio' },
  tour: { video: 'out/ParikshaHub-tour.mp4', voiced: 'out/ParikshaHub-tour-voiced.mp4', bed: 'out/ParikshaHub-tour-bed.mp4', srt: 'ParikshaHub-tour.srt', audio: 'audio' }, // one folder holds the lines of both films
  all: { video: 'work/parts/film.mp4', voiced: 'out/ParikshaHub.mp4', bed: 'work/parts/film-bed.mp4', srt: 'work/parts/film.srt', audio: 'audio' }, // the one film (tools/make-film.mjs)
}[film];
const bedOnly = flag('bed-only');
const video = path.resolve(here, args.video ?? NAMES.video);
const audioDir = path.resolve(here, args.audio ?? NAMES.audio);
const out = path.resolve(here, args.out ?? (bedOnly ? NAMES.bed : NAMES.voiced));
const stemsDir = path.resolve(here, args.stems ?? path.join('work', 'audio', film));
const maxUp = Number(args['max-speedup'] ?? 1.08);
const EXT = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'aif', 'aiff'];

/* ---- ffmpeg helpers */
const run = (cmd, a) => spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 1 << 26 });
const probe = (file) => Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).stdout.trim());
const jsonBlock = (text) => {
  const s = text.lastIndexOf('{');
  const e = text.lastIndexOf('}');
  return s >= 0 && e > s ? JSON.parse(text.slice(s, e + 1)) : null;
};
if (!existsSync(video)) die(`no picture at ${video}: render it first (node render/render.mjs${film === 'tour' ? ' --film tour' : ''})`);

/* ---- the picture comes first: the cut is the film, or the picture if it is shorter */
const pic = probe(video);
const FINAL = Math.floor(Math.min(FILM, pic) * 1000) / 1000;
if (pic < FILM - 0.25) console.warn(`the picture is ${pic.toFixed(2)} s, shorter than the film (${FILM} s): the cut is ${FINAL} s`);
else if (pic > FILM + 0.25) console.log(`the picture is ${pic.toFixed(2)} s, longer than the film (${FILM} s): the cut is ${FINAL} s`);

/* ---- which sound we have */
const stem = (n) => path.join(stemsDir, `${n}.wav`);
const customBed = args.bed ?? args.music;
if (bedOnly && flag('no-bed')) die('--bed-only and --no-bed cannot go together');
const src = { music: null, sfx: null, bed: null, customMusic: false };
if (bedOnly) {
  src.bed = customBed ? path.resolve(here, customBed) : stem('bed');
  if (!existsSync(src.bed)) die(`no bed at ${src.bed}: build it first (node tools/audio/build.mjs --film ${film})`);
} else if (!flag('no-bed')) {
  if (customBed) {
    src.music = path.resolve(here, customBed);
    src.customMusic = true;
    if (!existsSync(src.music)) die(`no music at ${src.music}`);
  } else if (!flag('no-music') && existsSync(stem('music'))) src.music = stem('music');
  if (!flag('no-sfx') && existsSync(stem('sfx'))) src.sfx = stem('sfx');
  if (!src.music && !src.sfx && !customBed && !flag('no-music') && !flag('no-sfx') && existsSync(stem('bed'))) {
    src.music = stem('bed');
    console.warn('only bed.wav was found (no music.wav and sfx.wav): the whole bed, effects included, is ducked under the voice. Rebuild the stems for a better mix.');
  }
  if (!src.music && !src.sfx && !flag('no-music') && !flag('no-sfx')) console.warn(`no music or effects in ${path.relative(here, stemsDir)}: build them with  node tools/audio/build.mjs --film ${film}  (voice only for now)`);
}

/* ---- which clips we have */
const clips = [];
if (!bedOnly) {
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
    if (!clips.length) die(`no clips in ${audioDir}. Name each clip by its cue id, e.g. ${CUES[0]?.id ?? 'S01'}.wav (or use --bed-only for a cut with music and effects alone)`);
    if (missing.length) console.warn(`missing clips (silence there): ${missing.join(', ')}`);
  }
}

/* ---- fit, report */
if (clips.length) console.log('clip       starts   length   slot   note');
for (const k of clips) {
  k.tempo = k.dur > k.slot ? Math.min(maxUp, k.dur / k.slot) : 1;
  k.len = k.dur / k.tempo;
  k.over = k.len - k.slot;
  const note = k.tempo > 1 ? `sped up ${k.tempo.toFixed(2)}x` : '';
  const warn = k.over > 0.05 ? `  !! runs ${k.over.toFixed(2)} s into the next picture` : k.at + k.len > FINAL + 0.05 ? '  !! runs past the end' : '';
  console.log(`${k.id.padEnd(9)} ${k.at.toFixed(1).padStart(6)}s ${k.len.toFixed(1).padStart(6)}s ${Number.isFinite(k.slot) ? k.slot.toFixed(1).padStart(5) : '    -'}   ${note}${warn}`);
}
if (VOICE) for (const k of clips) if (VOICE[k.id] && Math.abs(VOICE[k.id].len - k.dur) > 0.05) console.warn(`${k.id}: the file is ${k.dur.toFixed(2)} s but render/voice-data.js says ${VOICE[k.id].len} s (re-run tools/voice-fit.mjs?)`);

/* ---- subtitles from the real lengths */
const stamp = (sec) => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const srtFile = args.srt ? path.resolve(here, args.srt) : film === 'all' ? path.join(here, NAMES.srt) : path.join(path.dirname(out), NAMES.srt);
const captions = !bedOnly && !args.single && !flag('no-captions');
mkdirSync(path.dirname(out), { recursive: true });
mkdirSync(stemsDir, { recursive: true });
if (captions) {
  const shown = clips.filter((k) => k.at < FINAL);
  writeFileSync(srtFile, shown.map((k, i) => `${i + 1}\n${stamp(k.at)} --> ${stamp(Math.min(FINAL, k.at + k.len + 0.15))}\n${k.text}\n`).join('\n'));
}

/* ---- chapters: an ffmetadata file, the last chapter ends with the cut */
const chapterFile = path.join(stemsDir, '.mux-chapters.ffmeta');
const chapters = flag('no-chapters')
  ? []
  : CHAPTERS.filter((c) => c.t < FINAL - 0.05)
      .sort((a, b) => a.t - b.t)
      .map((c, i, all) => ({ start: Math.round(c.t * 1000), end: Math.round((all[i + 1]?.t ?? FINAL) * 1000), title: c.title }));
const esc = (s) => String(s).replace(/([=;#\\])/g, '\\$1').replace(/\n/g, ' ');
if (chapters.length) writeFileSync(chapterFile, `;FFMETADATA1\n${chapters.map((c) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${c.start}\nEND=${c.end}\ntitle=${esc(c.title)}`).join('\n')}\n`);

/* ---- the sound, in stages that hand each other wav files (so the heavy filters run once) */
const VOICE_LUFS = -17;
const TARGET = bedOnly ? -18 : -16;
const tmp = (n) => path.join(stemsDir, `.mux-${n}.wav`);
const FIT = `aresample=48000,aformat=channel_layouts=stereo,apad=pad_dur=${FINAL},atrim=0:${FINAL},asetpts=PTS-STARTPTS`;
const ff = (inList, filters, outs, level = 'error') => run('ffmpeg', ['-y', '-hide_banner', '-nostats', '-loglevel', level, ...inList, '-filter_complex', filters.join(';'), ...outs]);
const wavOut = (label, file) => ['-map', label, '-c:a', 'pcm_f32le', file];

/* stage 1: the voice, every clip at its time; how loud is it as recorded? */
let voiceGain = 0;
if (!bedOnly) {
  const f = clips.map((k, i) => {
    const ms = Math.round(k.at * 1000);
    return `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,${k.tempo > 1 ? `atempo=${k.tempo.toFixed(4)},` : ''}adelay=${ms}|${ms}[c${i}]`;
  });
  // a silent input as long as the cut keeps the voice bus exactly that long, however early the last clip ends
  f.push(`anullsrc=r=48000:cl=stereo,atrim=0:${FINAL}[sil]`);
  f.push(`[sil]${clips.map((_, i) => `[c${i}]`).join('')}amix=inputs=${clips.length + 1}:normalize=0:dropout_transition=0,atrim=0:${FINAL},asetpts=PTS-STARTPTS[vraw]`);
  f.push('[vraw]asplit=2[vw][vm]', `[vm]loudnorm=I=${VOICE_LUFS}:TP=-2:LRA=11:print_format=json[m]`);
  const r = ff(clips.flatMap((k) => ['-i', k.file]), f, [...wavOut('[vw]', tmp('voice')), '-map', '[m]', '-f', 'null', '-'], 'info');
  const li = Number(jsonBlock(r.stderr)?.input_i);
  if (!Number.isFinite(li)) die(`could not measure the voice:\n${r.stderr.slice(-1500)}`);
  voiceGain = Math.max(-20, Math.min(20, VOICE_LUFS - li));
  console.log(`\nvoice: ${li.toFixed(1)} LUFS as recorded, ${voiceGain >= 0 ? '+' : ''}${voiceGain.toFixed(1)} dB to sit at ${VOICE_LUFS} LUFS before the mix`);
}

/* stage 2a: the bed's gain from the real clip windows, applied to the music (a stem, or a bed of your own brought to the same format first) */
let ducked = null;
let curve = null;
let windows = [];
let stemFile = null;
if (!bedOnly && src.music) {
  stemFile = src.music;
  if (src.customMusic) {
    stemFile = tmp('bed');
    const r = run('ffmpeg', ['-y', '-hide_banner', '-nostats', '-loglevel', 'error', '-stream_loop', '-1', '-i', src.music, '-t', String(FINAL), '-af', `aresample=48000,aformat=channel_layouts=stereo,volume=0.2,afade=t=in:st=0:d=2.5,afade=t=out:st=${Math.max(0, FINAL - 3.5)}:d=3.5`, '-c:a', 'pcm_s24le', stemFile]);
    if (r.status !== 0) die(`could not read your bed:\n${r.stderr.slice(-800)}`);
  } else if (!/\.wav$/i.test(stemFile)) die('the stems must be wav files');
  windows = planWindows(clips.filter((k) => k.at < FINAL), VOICE)
    .map((w) => ({ ...w, e: Math.min(w.e, FINAL), ce: Math.min(w.ce, FINAL) }))
    .filter((w) => w.e - w.s > 0.3);
  if (!windows.length) {
    ducked = stemFile; // no line falls inside the cut: nothing to duck for
  } else {
    const m = energies(stemFile);
    const v = energies(tmp('voice'));
    curve = buildCurve({ windows, edges: CHAPTERS.map((c) => c.t), duration: FINAL, m, v, voiceGainDb: voiceGain });
    ducked = tmp('ducked');
    applyCurve(stemFile, curve, ducked, FINAL);
    console.log(`bed: ${windows.length} line windows, ${curve.lifts.length} lift(s) between lines, ${curve.edges.length} chapter edge(s)${curve.rows.some((r) => r.capped) ? ', some lines are at the deepest duck' : ''}`);
  }
}

/* stage 2b: the mix: the voice, the bed (ducked), the effects (not ducked). Measured, and written as a wav. */
{
  const inList = [];
  let n = 0;
  const add = (...a) => {
    inList.push(...a);
    return n++;
  };
  const f = [];
  if (bedOnly) {
    f.push(`[${add('-i', src.bed)}:a]${FIT}[mix]`);
  } else {
    const parts = [];
    f.push(`[${add('-i', tmp('voice'))}:a]volume=${voiceGain.toFixed(2)}dB[vo]`);
    parts.push('[vo]');
    if (ducked) {
      f.push(`[${add('-i', ducked)}:a]${FIT}[mus]`);
      parts.push('[mus]');
    }
    if (src.sfx) {
      f.push(`[${add('-i', src.sfx)}:a]${FIT}[fx]`);
      parts.push('[fx]');
    }
    f.push(`${parts.join('')}amix=inputs=${parts.length}:normalize=0:dropout_transition=0[mix]`);
  }
  f.push('[mix]asplit=2[mw][mm]', `[mm]loudnorm=I=${TARGET}:TP=-2:LRA=11:print_format=json[m]`);
  const r = ff(inList, f, [...wavOut('[mw]', tmp('premix')), '-map', '[m]', '-f', 'null', '-'], 'info');
  var jb = jsonBlock(r.stderr);
  if (!jb) die(`could not measure the mix:\n${r.stderr.slice(-1500)}`);
}
const measuredOf = (j) => `measured_I=${j.input_i}:measured_LRA=${j.input_lra}:measured_TP=${j.input_tp}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}`;
console.log(`mix: ${Number(jb.input_i).toFixed(1)} LUFS, true peak ${Number(jb.input_tp).toFixed(1)} dBTP before the final gain`);

/* stage 2c: a recording has peaks well above its loudness (here about 17 dB), so reaching the target with the true peak under -1.5 dBTP needs the peaks held down by a
   few dB. A lookahead limiter does it, transparently (it only touches the loudest syllables), ahead of a purely linear final gain. */
let mixFile = tmp('premix');
const premixPeak = Number(jb.input_tp);
let limited = false;
{
  const gain = TARGET - Number(jb.input_i);
  const PRE_TP = -2.3; // after the final gain, so the AAC encode still stays under -1.5
  if (Number(jb.input_tp) + gain > PRE_TP) {
    const ceilDb = PRE_TP - (gain + 0.3); // the limiter itself takes a little loudness (about 0.3 LU), which the final gain then has to make up
    const limit = Math.max(0.0625, Math.min(1, Math.pow(10, ceilDb / 20)));
    const r = ff(['-i', tmp('premix')], [`[0:a]alimiter=limit=${limit.toFixed(4)}:attack=5:release=120:level=false:latency=true[l]`, '[l]asplit=2[lw][lm]', `[lm]loudnorm=I=${TARGET}:TP=-2:LRA=11:print_format=json[m]`], [...wavOut('[lw]', tmp('limited')), '-map', '[m]', '-f', 'null', '-'], 'info');
    const j2 = jsonBlock(r.stderr);
    if (!j2) die(`could not measure the limited mix:\n${r.stderr.slice(-1500)}`);
    console.log(`limiter: peaks held at ${ceilDb.toFixed(1)} dBFS (the mix then reads ${Number(j2.input_i).toFixed(1)} LUFS, true peak ${Number(j2.input_tp).toFixed(1)} dBTP)`);
    jb = j2;
    limited = true;
    mixFile = tmp('limited');
  }
}
const measured = measuredOf(jb);

/* stage 3: one linear gain to the target, the picture copied, subtitles and chapters, encoded */
const encode = (tp) => {
  const inList = ['-i', video, '-i', mixFile];
  let n = 2;
  const sub = captions ? n++ : null;
  if (captions) inList.push('-i', srtFile);
  const ch = chapters.length ? n++ : null;
  if (chapters.length) inList.push('-i', chapterFile);
  const maps = ['-map', '0:v', '-map', '[aout]', ...(sub !== null ? ['-map', `${sub}:0`, '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng'] : []), ...(ch !== null ? ['-map_chapters', String(ch)] : [])];
  const filter = `[1:a]loudnorm=I=${TARGET}:TP=${tp}:LRA=11:${measured}:linear=true:print_format=summary,aresample=48000[aout]`;
  // -movie_timescale 1000: the chapter track otherwise gets a 48 MHz timescale and a chapter longer than 44 s overflows it (the chapters come out scrambled)
  return spawnSync('ffmpeg', ['-y', '-hide_banner', '-nostats', '-loglevel', 'error', ...inList, '-filter_complex', filter, ...maps, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(FINAL), '-movie_timescale', '1000', '-movflags', '+faststart', out], { stdio: ['ignore', 'ignore', 'inherit'] });
};
const finalLoudness = () => {
  const r = run('ffmpeg', ['-hide_banner', '-nostats', '-i', out, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const s = r.stderr.slice(r.stderr.lastIndexOf('Summary:'));
  const num = (re) => Number((s.match(re) ?? [])[1]);
  return { I: num(/I:\s+(-?[\d.]+) LUFS/), tp: num(/Peak:\s+(-?[\d.]+) dBFS/) };
};
let tpTarget = -2;
let result = null;
for (let attempt = 0; attempt < 3; attempt++) {
  const r = encode(tpTarget);
  if (r.status !== 0) process.exit(r.status ?? 1);
  result = finalLoudness();
  if (!(result.tp > -1.5) || attempt === 2) break;
  tpTarget -= result.tp + 1.5 + 0.1; // the AAC encode came out hotter than the limit: aim lower and encode again
  console.log(`true peak ${result.tp.toFixed(1)} dBTP after encoding: trying again with the limit at ${tpTarget.toFixed(1)}`);
}

/* ---- measure the lines again, from the files (the ratios are the same before and after the final gain: it multiplies the whole mix) */
let lines = [];
if (ducked && curve) lines = measureLines({ voiceFile: tmp('voice'), voiceGainDb: voiceGain, stemFile, duckedFile: ducked, windows });
if (!flag('keep')) for (const f of [tmp('voice'), tmp('premix'), tmp('limited'), tmp('ducked'), tmp('bed'), chapterFile]) rmSync(f, { force: true });

/* ---- what we made */
const info = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_chapters', '-show_format', '-of', 'json', out]).stdout);
const dur = (s) => (s?.duration ? Number(s.duration).toFixed(2) : '?');
const v = info.streams.find((s) => s.codec_type === 'video');
const a = info.streams.find((s) => s.codec_type === 'audio');
console.log(`\nwrote ${out}`);
console.log(`  picture ${v?.codec_name} copied, ${dur(v)} s | sound ${a?.codec_name} ${a?.sample_rate} Hz ${a?.channels} ch, ${dur(a)} s | file ${Number(info.format.duration).toFixed(2)} s`);
console.log(`  loudness ${result.I.toFixed(1)} LUFS (aim ${TARGET}), true peak ${result.tp.toFixed(1)} dBTP (limit -1.5)${result.tp > -1.5 ? '  !! over the limit' : ''}; the float mix peaked at ${premixPeak.toFixed(1)} dBTP${limited ? `, held to ${Number(jb.input_tp).toFixed(1)} by the limiter` : ''}`);
console.log(`  ${info.chapters.length} chapters${info.streams.some((s) => s.codec_type === 'subtitle') ? ', subtitles' : ''}, sound from: ${bedOnly ? path.relative(here, src.bed) : [clips.length ? `${clips.length} voice clip(s)` : '', src.music ? (src.customMusic ? 'your bed (ducked)' : 'music (ducked)') : '', src.sfx ? 'effects' : ''].filter(Boolean).join(', ') || 'nothing'}`);
const wrongChapters = info.chapters.filter((c, i) => !chapters[i] || Math.abs(Number(c.start_time) * 1000 - chapters[i].start) > 50 || Math.abs(Number(c.end_time) * 1000 - chapters[i].end) > 50);
if (chapters.length && (info.chapters.length !== chapters.length || wrongChapters.length)) console.warn(`  !! the chapters in the file do not match the plan (${chapters.length} planned, ${info.chapters.length} written, ${wrongChapters.length} with other times)`);
if (captions) console.log(`  subtitles ${srtFile}`);

if (lines.length) {
  const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
  const minK = Math.min(...lines.map((l) => l.ratioK));
  const minU = Math.min(...lines.map((l) => l.ratioU));
  const pick = [lines[0], lines[Math.floor(lines.length / 2)], lines[lines.length - 1]];
  console.log(`  voice over music in every clip's window (cue.at to the end of the clip): at least ${f1(minK)} dB K-weighted, ${f1(minU)} dB plain RMS (the promise: 12)`);
  console.log(`  duck depth: ${pick.map((l) => `${l.id} ${f1(l.depth)} dB`).join(', ')}`);
  const over = clips.filter((k) => k.over > 0.05);
  const rows = lines.map((l, i) => {
    const k = clips.find((c) => c.id === l.id);
    const g = curve.rows[i];
    return `| ${l.id} | ${k.at.toFixed(2)} | ${l.s.toFixed(2)} to ${l.e.toFixed(2)} | ${k.tempo > 1 ? k.tempo.toFixed(3) + 'x' : '1x'} | ${Number.isFinite(k.slot) ? (k.over > 0.05 ? '+' + k.over.toFixed(2) + ' s over' : 'fits, ' + (-k.over).toFixed(2) + ' s spare') : '-'} | ${g.role} | ${f1(l.voiceLufs)} | ${f1(l.musicLufs)} | ${f1(l.ratioK)} | ${f1(l.ratioU)} | ${f1(l.ratioKSpeech)} | ${f1(l.worstSlice)} | ${f1(l.depth)} | ${g.depthSet.toFixed(1)}${g.capped ? ' (deepest)' : ''} |`;
  });
  writeFileSync(
    path.join(stemsDir, 'MUX.md'),
    [
      `# The mix of the ${film} film, line by line`,
      '',
      `Cut ${FINAL} s. Voice ${li_ok(voiceGain)} dB to ${VOICE_LUFS} LUFS before the mix; final loudness ${result.I.toFixed(1)} LUFS (aim ${TARGET}), true peak ${result.tp.toFixed(1)} dBTP (limit -1.5). Nothing clips: the float mix peaked at ${premixPeak.toFixed(1)} dBTP${limited ? ` and a lookahead limiter held it to ${Number(jb.input_tp).toFixed(1)} before the final linear gain` : ''}.`,
      '',
      `Voice over music inside every clip's window (cue.at to the end of the clip, pre-roll and tail included): at least **${f1(minK)} dB** K-weighted and **${f1(minU)} dB** plain RMS (the promise is 12; the floor the mix works to is ${curve.params.ratioK} and ${curve.params.ratioU}). Over the speech alone (first word to last) the least is ${f1(Math.min(...lines.map((l) => l.ratioKSpeech)))} dB K-weighted. Lines over their slot after the speed-up: ${over.length ? over.map((k) => `${k.id} by ${k.over.toFixed(2)} s`).join(', ') : 'none'}.`,
      '',
      '| line | starts | speech | speed | slot | role | voice LUFS | music LUFS (ducked) | voice minus music, K (clip) | plain RMS (clip) | K (speech) | worst 0.5 s of speech | duck depth (dB) | duck set (dB) |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
      ...rows,
      '',
      `Lifts between lines (seconds): ${curve.lifts.map(([a1, b1]) => `${a1.toFixed(1)} to ${b1.toFixed(1)}`).join(', ') || 'none'}. Chapter edges with a stinger: ${curve.edges.join(', ') || 'none'}.`,
      '',
    ].join('\n'),
  );
}
function li_ok(g) {
  return `${g >= 0 ? '+' : ''}${g.toFixed(1)}`;
}
