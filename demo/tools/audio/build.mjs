#!/usr/bin/env node
/* Builds the music bed and the sound effects of a film: deterministic, seeded, synthesised in pure JS (ffmpeg only measures and draws the report).

     node demo/tools/audio/build.mjs --film short|tour [--out dir] [--cues file] [--sfx dir] [--seed 7] [--lenient] [--no-verify] [--quiet]

   Reads the timing from render/cues.js (short) or render/tour/cues.js (tour): DURATION, MUSIC_PLAN, and TRANSITIONS when they are exported. Reads every
   render/sfx/*.js (tour: render/tour/sfx/*.js; --sfx dir overrides) which exports  sfx = [{ t, kind, gain?, pan?, dir?, dur? }]  (t in absolute video seconds).
   Writes to demo/work/audio/<film>/ (git-ignored): music.wav, sfx.wav, bed.wav (48 kHz, 24 bit, stereo), audition.html, REPORT.md, report.json, cues.json,
   sfx-alignment.csv and three spectrograms. A bad cue (unknown kind, t outside 0..DURATION, gain outside 0..1, pan outside -1..1, bad dir or dur) is reported with
   its file and position, skipped, and the exit code is 1 at the end unless --lenient. See demo/SOUND.md. */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyzeStem, beatGrid, maxJumps, verifyAlignment } from './lib/analyze.mjs';
import { writeAudition } from './lib/audition.mjs';
import { SR, linToDb } from './lib/dsp.mjs';
import { build, TARGET_LUFS } from './lib/pipeline.mjs';
import { ebur, ffmpegOk, kindStats, spectrogram, writeReport } from './lib/report.mjs';
import { validateCue } from './lib/sfx.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const demo = path.resolve(here, '..', '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']] : acc), []));
const quiet = args.quiet === 'true';
const say = (...m) => !quiet && console.log(...m);
const die = (msg, code = 2) => {
  console.error(msg);
  process.exit(code);
};

const film = args.film;
if (film !== 'short' && film !== 'tour') die('usage: node demo/tools/audio/build.mjs --film short|tour [--out dir] [--cues file] [--sfx dir] [--seed N] [--lenient] [--no-verify] [--quiet]');
const cuesFile = args.cues ? path.resolve(args.cues) : path.join(demo, 'render', film === 'tour' ? 'tour/cues.js' : 'cues.js');
if (!existsSync(cuesFile)) {
  die(
    film === 'tour' && !args.cues
      ? `the tour has no ${path.relative(process.cwd(), cuesFile)} yet, so there is nothing to build the tour's sound from.\nWrite it (it exports DURATION and MUSIC_PLAN, and CUES and CHAPTERS for the mux), or pass --cues <file> to build against another plan.`
      : `cues file not found: ${cuesFile}`,
  );
}
const outDir = path.resolve(args.out ?? path.join(demo, 'work', 'audio', film));
const seed = Number(args.seed ?? 7);
const lenient = args.lenient === 'true';
const verify = args['no-verify'] !== 'true';
if (!ffmpegOk()) die('ffmpeg is needed for the measurements and spectrograms (not for the synthesis): install it and try again');

/* ---- the plan */
const cuesMod = await import(pathToFileURL(cuesFile).href);
const DURATION = cuesMod.DURATION;
const PLAN = cuesMod.MUSIC_PLAN;
if (!(typeof DURATION === 'number' && DURATION > 0 && Number.isFinite(DURATION))) die(`${cuesFile} must export DURATION (seconds, a positive number)`);
if (!Array.isArray(PLAN) || !PLAN.length) die(`${cuesFile} must export MUSIC_PLAN: [{ id, start, end, mood }]`);
const plan = PLAN.map((s, i) => ({ ...s, id: String(s.id ?? `section${i + 1}`) })).sort((a, b) => a.start - b.start);
for (const s of plan) if (!(Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && s.start >= 0 && s.end <= DURATION + 1e-6)) die(`MUSIC_PLAN section "${s.id}" has a bad range ${s.start}..${s.end} (the film is ${DURATION} s)`);
const planNotes = [];
plan.forEach((s, i) => {
  for (const [k, v] of [['start', s.start], ['end', s.end]]) if (Math.abs(v * 2 - Math.round(v * 2)) > 1e-6) planNotes.push(`section "${s.id}" ${k} ${v} s is not on a beat (a multiple of 0.5 s)`);
  const prev = plan[i - 1];
  if (prev && Math.abs(prev.end - s.start) > 1e-6) planNotes.push(prev.end < s.start ? `gap ${prev.end}..${s.start} s between "${prev.id}" and "${s.id}": the music is silent there` : `"${prev.id}" and "${s.id}" overlap`);
});
if (plan[0].start > 1e-6) planNotes.push(`the music begins at ${plan[0].start} s, not 0`);
if (plan[plan.length - 1].end < DURATION - 1e-6) planNotes.push(`the music ends at ${plan[plan.length - 1].end} s, before the film (${DURATION} s)`);
for (const n of planNotes) console.warn(`plan: ${n}`);
const transitions = Array.isArray(cuesMod.TRANSITIONS) ? cuesMod.TRANSITIONS : null;

/* ---- the sound-effect files */
const sfxDir = args.sfx ? path.resolve(args.sfx) : path.join(path.dirname(cuesFile), 'sfx');
const sfxFiles = existsSync(sfxDir) ? readdirSync(sfxDir).filter((f) => /\.m?js$/.test(f)).sort() : [];
const sfxDirNote = existsSync(sfxDir) ? path.relative(demo, sfxDir) || '.' : `no ${path.relative(demo, sfxDir)} folder`;
const cues = [];
const rejected = [];
const warnings = [];
for (const file of sfxFiles) {
  let mod;
  try {
    mod = await import(pathToFileURL(path.join(sfxDir, file)).href);
  } catch (e) {
    rejected.push({ file, entry: 'whole file', problems: [`could not be loaded: ${String(e.message).split('\n')[0]}`] });
    continue;
  }
  if (!Array.isArray(mod.sfx)) {
    rejected.push({ file, entry: 'whole file', problems: ['does not export `sfx` as an array'] });
    continue;
  }
  mod.sfx.forEach((c, i) => {
    const v = validateCue(c, DURATION);
    const label = `#${i + 1} ${c?.kind ?? '?'} @ ${c?.t ?? '?'}`;
    if (v.errors.length) rejected.push({ file, entry: label, problems: v.errors });
    else {
      if (v.warnings.length) warnings.push({ file, entry: label, problems: v.warnings });
      cues.push({ t: c.t, kind: c.kind, ...(c.gain !== undefined ? { gain: c.gain } : {}), ...(c.pan !== undefined ? { pan: c.pan } : {}), ...(c.dir !== undefined ? { dir: c.dir } : {}), ...(c.dur !== undefined ? { dur: c.dur } : {}), source: file });
    }
  });
}
for (const r of rejected) console.error(`rejected  ${r.file}  ${r.entry}: ${r.problems.join('; ')}`);
for (const w of warnings) console.warn(`warning   ${w.file}  ${w.entry}: ${w.problems.join('; ')}`);
const hits = cues.filter((c) => c.kind === 'hit').map((c) => c.t);

/* ---- build */
mkdirSync(outDir, { recursive: true });
const files = { music: path.join(outDir, 'music.wav'), sfx: path.join(outDir, 'sfx.wav'), bed: path.join(outDir, 'bed.wav') };
say(`${film}: ${DURATION} s, ${plan.length} sections (${plan.map((s) => `${s.id}:${s.mood}`).join(', ')}), ${cues.length} effect cues from ${sfxFiles.length} file(s) in ${sfxDirNote}`);
const t0 = Date.now();
const main = build({ plan, duration: DURATION, cues, hits, transitions, seed, files, workDir: outDir, log: (m) => say(`  ${m}`) });
say(`built in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
let verifyResult = null;
if (verify) {
  const t1 = Date.now();
  const again = build({ plan, duration: DURATION, cues, hits, transitions, seed, files: null, workDir: outDir });
  const same = ['music', 'sfx', 'bed'].every((k) => again.hashes[k].sha256 === main.hashes[k].sha256);
  verifyResult = { same, hashes: again.hashes };
  say(`second build for the determinism check: ${same ? 'identical' : 'DIFFERENT'} (${((Date.now() - t1) / 1000).toFixed(1)} s)`);
}

/* ---- measure */
say('measuring...');
const sections = plan.map((s) => ({ id: s.id, start: s.start, end: s.end }));
const stems = { music: analyzeStem(files.music, sections), sfx: analyzeStem(files.sfx, sections), bed: analyzeStem(files.bed, sections) };
const ff = { music: ebur(files.music), sfx: ebur(files.sfx), bed: ebur(files.bed) };
const spectros = { music: path.join(outDir, 'spec-music.png'), sfx: path.join(outDir, 'spec-sfx.png'), bed: path.join(outDir, 'spec-bed.png') };
for (const k of ['music', 'sfx', 'bed']) spectrogram(files[k], spectros[k]);
const bounds = [...new Set(plan.map((s) => Math.round(s.start * SR)).filter((f) => f > 0))];
const jumps = { music: maxJumps(files.music, bounds), bed: maxJumps(files.bed, bounds) };
const kinds = kindStats(seed);
const grid = beatGrid(files.music);
const align = verifyAlignment(files.sfx, cues, seed);

const report = writeReport({
  film,
  outDir,
  cuesFile: path.relative(path.resolve(demo, '..'), cuesFile),
  duration: DURATION,
  plan,
  comp: main.comp,
  stems,
  ff,
  kinds,
  grid,
  align,
  jumps,
  hashes: main.hashes,
  verify: verifyResult,
  cues,
  rejected,
  warnings: [...warnings, ...planNotes.map((n) => ({ file: path.basename(cuesFile), entry: 'MUSIC_PLAN', problems: [n] }))],
  sfxFiles,
  sfxDirNote,
  gain: main.gain,
  curve: main.curve,
  rawLufs: (() => {
    // the music as composed, before levelling (from the 100 ms energies of pass 1)
    const e = main.rawSub;
    return -0.691 + 10 * Math.log10(Math.max(1e-12, e.reduce((s, x) => s + x, 0) / e.length));
  })(),
  powerShare: main.powerShare,
  seed,
  spectros,
  files,
  placed: main.placed,
});
writeFileSync(path.join(outDir, 'REPORT.md'), report);
writeFileSync(path.join(outDir, 'cues.json'), JSON.stringify(cues, null, 1) + '\n');
writeFileSync(
  path.join(outDir, 'sfx-alignment.csv'),
  ['t,kind,file,status,method,expected_ms,found_ms,placement_error_ms,heard_after_t_ms', ...align.map((r) => [r.c.t, r.c.kind, r.c.source ?? '', r.status, r.method ?? '', r.expectedMs?.toFixed(3) ?? '', r.foundMs?.toFixed(3) ?? '', r.deltaMs?.toFixed(3) ?? '', r.latencyMs?.toFixed(3) ?? ''].join(','))].join('\n') + '\n',
);
writeFileSync(
  path.join(outDir, 'report.json'),
  JSON.stringify(
    {
      film,
      duration: DURATION,
      seed,
      targetLufs: TARGET_LUFS,
      stems: Object.fromEntries(['music', 'sfx', 'bed'].map((k) => [k, { lufs: ff[k].I, truePeak: ff[k].truePeak, lra: ff[k].LRA, samplePeakDb: linToDb(stems[k].peak), sha256: main.hashes[k].sha256 }])),
      sections: stems.music.sections.map((s) => ({ id: s.id, start: s.start, end: s.end, lufs: s.lufs })),
      cues: cues.length,
      rejected: rejected.length,
      deterministic: verifyResult ? verifyResult.same : null,
    },
    null,
    1,
  ) + '\n',
);
writeAudition({ outDir, film, duration: DURATION, sections: main.comp.sections.map((s) => ({ id: s.id, mood: s.mood, start: s.start, end: s.end })), kinds, byKind: cues.reduce((m, c) => m.set(c.kind, (m.get(c.kind) ?? 0) + 1), new Map()), seed });

const failed = report.split('\n').filter((l) => l.includes('**FAIL**'));
say(`\nmusic ${ff.music.I.toFixed(2)} LUFS, true peak ${ff.music.truePeak.toFixed(1)} dBTP | sfx ${ff.sfx.I.toFixed(1)} LUFS, peak ${ff.sfx.truePeak.toFixed(1)} | bed ${ff.bed.I.toFixed(2)} LUFS, peak ${ff.bed.truePeak.toFixed(1)}`);
say(`${cues.length} cues, ${align.filter((r) => r.status === 'ok').length} found at their time, worst ${Math.max(0, ...align.filter((r) => r.status === 'ok').map((r) => Math.abs(r.deltaMs))).toFixed(3)} ms`);
say(`wrote ${outDir}\n  music.wav sfx.wav bed.wav audition.html REPORT.md (${failed.length ? `${failed.length} check(s) FAILED: see REPORT.md` : 'all checks pass'})`);
if (rejected.length) {
  console.error(`${rejected.length} cue(s) rejected${lenient ? ' (--lenient: exit code 0)' : ''}`);
  if (!lenient) process.exit(1);
}
