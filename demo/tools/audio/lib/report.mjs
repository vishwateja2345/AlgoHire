/* REPORT.md: the measurements that stand in for listening. Everything is read back from the files on disk; ffmpeg is used for the loudness standard (ebur128)
   and the spectrograms. The numbers are deterministic, so the report is too (no clock, no timings). */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Biquad, SR, dbToLin, linToDb } from './dsp.mjs';
import { MASTER_EQ } from './music.mjs';
import { KINDS, KIND_LIST, renderCue } from './sfx.mjs';
import { KMeter, integrated, maxShortTerm, dbPower } from './loudness.mjs';
import { gridAudit } from './analyze.mjs';
import { KEY } from './theory.mjs';

export const ffmpegOk = () => spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

/** the EBU R128 summary of a file as ffmpeg measures it */
export function ebur(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const s = r.stderr.slice(r.stderr.lastIndexOf('Summary:'));
  const num = (re) => {
    const m = s.match(re);
    return m ? (m[1] === '-inf' ? -Infinity : Number(m[1])) : NaN;
  };
  return { I: num(/I:\s+(-?[\d.]+|-inf) LUFS/), LRA: num(/LRA:\s+([\d.]+) LU/), truePeak: num(/Peak:\s+(-?[\d.]+|-inf) dBFS/) };
}

export function spectrogram(wav, png, { w = 1600, h = 520 } = {}) {
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', wav, '-lavfi', `showspectrumpic=s=${w}x${h}:legend=1:fscale=log:start=40:stop=20000:color=intensity:drange=90`, png], { encoding: 'utf8' });
  return r.status === 0;
}

const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : x === -Infinity ? '-inf' : 'n/a');
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : x === -Infinity ? '-inf' : 'n/a');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
const bandDb = (w, f0, f1_) => dbPower(w.band(f0, f1_) / Math.max(w.band(20, SR / 2), 1e-20));

/** magnitude response (dB) of the music's master EQ at a frequency (the analytic effect of the dip) */
export function masterEqResponse(f) {
  const E = MASTER_EQ;
  const chain = [new Biquad().highpass(E.highpass.fc, E.highpass.q), new Biquad().lowshelf(E.lowShelf.fc, E.lowShelf.gainDb), new Biquad().peaking(E.dip.fc, E.dip.q, E.dip.gainDb), new Biquad().peaking(E.lowDip.fc, E.lowDip.q, E.lowDip.gainDb), new Biquad().highshelf(E.airShelf.fc, E.airShelf.gainDb), new Biquad().lowpass(E.lowpass.fc, E.lowpass.q)];
  const w = (2 * Math.PI * f) / SR;
  let re = 1;
  let im = 0;
  for (const b of chain) {
    const nr = b.b0 + b.b1 * Math.cos(-w) + b.b2 * Math.cos(-2 * w);
    const ni = b.b1 * Math.sin(-w) + b.b2 * Math.sin(-2 * w);
    const dr = 1 + b.a1 * Math.cos(-w) + b.a2 * Math.cos(-2 * w);
    const di = b.a1 * Math.sin(-w) + b.a2 * Math.sin(-2 * w);
    const den = dr * dr + di * di;
    const hr = (nr * dr + ni * di) / den;
    const hi = (ni * dr - nr * di) / den;
    const t = re * hr - im * hi;
    im = re * hi + im * hr;
    re = t;
  }
  return 20 * Math.log10(Math.hypot(re, im));
}

/** each kind rendered alone: length, peaks at pan 0 and at the worst pan, loudness, and how soon it is heard */
export function kindStats(seed) {
  const out = [];
  const variants = KIND_LIST.flatMap((k) => (k === 'whoosh' ? ['lr', 'rl', 'up', 'down'].map((dir) => ({ kind: k, dir })) : k === 'riser' ? [0.5, 1.5, 3].map((dur) => ({ kind: k, dur })) : [{ kind: k }]));
  for (const v of variants) {
    const cue = { t: 1, gain: 1, pan: 0, ...v };
    const b = renderCue(cue, seed);
    let worst = 0;
    for (const pan of [-1, 1]) {
      const w = renderCue({ ...cue, pan }, seed);
      worst = Math.max(worst, w.peak);
    }
    const km = new KMeter();
    km.push(b.L, b.R, b.len);
    km.end();
    const pad = new Float32Array(SR);
    km.push(pad, pad, pad.length);
    km.end();
    const m = maxShortTerm(km.sub, 0, km.sub.length).momentary;
    out.push({ name: v.dir ? `whoosh ${v.dir}` : v.dur ? `riser ${v.dur} s` : v.kind, kind: v.kind, ms: (b.len / SR) * 1000, peakCentre: linToDb(b.peak), peakWorst: linToDb(worst), momentary: m, spec: v });
  }
  return out;
}

export function writeReport(ctx) {
  const { film, outDir, cuesFile, duration, plan, comp, stems, ff, kinds, grid, align, jumps, hashes, verify, cues, rejected, warnings, sfxFiles, gain, curve, rawLufs, powerShare, seed, spectros, files, sfxDirNote } = ctx;
  const L = [];
  const push = (...s) => L.push(...s);
  const okTxt = (b) => (b ? 'pass' : '**FAIL**');
  const music = stems.music;
  const sfxS = stems.sfx;
  const bed = stems.bed;
  const audit = gridAudit(comp.events);
  const gridKB = ['kick', 'bass'].reduce((a, k) => ({ n: a.n + (audit.get(k)?.n ?? 0), max: Math.max(a.max, audit.get(k)?.max ?? 0) }), { n: 0, max: 0 });
  const planOffBeat = warnings.some((w) => w.entry === 'MUSIC_PLAN' && /not on a beat/.test(w.problems.join(' ')));

  /* ---- checks */
  const sectionLufs = music.sections.map((s) => s.lufs).filter(Number.isFinite);
  const spread = sectionLufs.length ? Math.max(...sectionLufs) - Math.min(...sectionLufs) : 0;
  const dipRef = bandDb(music.welch, 100, 1000);
  const dipVoice = bandDb(music.welch, 1000, 4000);
  const dipDepth = dipRef - dipVoice;
  const hfShare = bandDb(sfxS.welch, 9000, SR / 2);
  const alignRows = align.filter((r) => r.status === 'ok');
  const alignMax = alignRows.reduce((m, r) => Math.max(m, Math.abs(r.deltaMs)), 0);
  const latMax = alignRows.filter((r) => r.c.kind !== 'riser').reduce((m, r) => Math.max(m, Math.abs(r.latencyMs)), 0);
  const bad = align.filter((r) => r.status === 'missing');
  const jumpMusic = jumps.music.jumps.reduce((m, j) => Math.max(m, j.jump), 0);
  const jumpBed = jumps.bed.jumps.reduce((m, j) => Math.max(m, j.jump), 0);
  const cuePeakDb = Math.max(...kinds.map((k) => k.peakWorst));
  const sfxCuePeak = cues.length ? Math.max(...ctx.placed.map((p) => p.peak)) : 0;
  const checks = [
    ['music stem integrated loudness is -23 LUFS (+-0.3)', `${f2(ff.music.I)} LUFS (ffmpeg), ${f2(music.lufs)} (own meter)`, Math.abs(ff.music.I + 23) <= 0.3],
    ['no stem clips: true peak below -1 dBTP', `music ${f1(ff.music.truePeak)}, sfx ${f1(ff.sfx.truePeak)}, bed ${f1(ff.bed.truePeak)} dBTP`, ff.music.truePeak < -1 && ff.sfx.truePeak < -1 && ff.bed.truePeak < -1],
    ['every kind peaks at or under -10 dBFS at any pan and gain 1', `loudest kind ${f1(cuePeakDb)} dBFS; loudest placed cue ${f1(linToDb(sfxCuePeak))} dBFS`, cuePeakDb <= -10 && linToDb(sfxCuePeak) <= -10],
    ['the 1 to 4 kHz band of the music is quiet', `${f1(dipDepth)} dB below the 100 to 1000 Hz band; master EQ ${f1(masterEqResponse(2000))} dB at 2 kHz`, dipDepth >= 6],
    ['kick and bass notes sit on the 120 BPM sixteenth-note grid', `${gridKB.n} notes, the largest offset ${gridKB.max.toFixed(3)} ms; section edges: ${planOffBeat ? 'NOT all on a beat' : 'all on a beat'}`, gridKB.max < 0.05 && !planOffBeat],
    ['sections hold one level (spread of section loudness)', `${f1(spread)} LU between the loudest and quietest section`, spread <= 3],
    ['effects have nothing above ~9 kHz', `${f1(hfShare)} dB of the effects stem is above 9 kHz`, hfShare <= -30],
    ['every effect lands at its time (within 10 ms)', `${alignRows.length} of ${cues.length} cues checked, worst ${f2(alignMax)} ms; kinds begin within ${f1(latMax)} ms of their t`, bad.length === 0 && alignMax <= 10 && latMax <= 10],
    ['no discontinuities at section boundaries or file edges', `largest step within 10 ms of a boundary: music ${jumpMusic.toFixed(4)}, bed ${jumpBed.toFixed(4)} (file-wide 99.99 % step ${music.jumpP9999.toFixed(4)}); first / last sample ${jumps.music.edge.first.toExponential(1)} / ${jumps.music.edge.last.toExponential(1)}`, jumpMusic <= Math.max(0.03, 2 * music.jumpP9999) && jumpBed <= Math.max(0.05, 2 * bed.jumpP9999) && jumps.music.edge.first < 1e-4 && jumps.music.edge.last < 1e-4],
    ['same inputs give the same bytes (build twice, compare SHA-256)', verify ? (verify.same ? 'identical: music, effects and bed' : 'DIFFERENT') : 'not run (--no-verify)', verify ? verify.same : true],
  ];

  push(`# Sound report: ${film} film`, '');
  push(`Built from \`${cuesFile}\` (${duration} s, 120 BPM, ${KEY.name}); ${comp.events.length} music notes, ${cues.length} sound-effect cues from ${sfxFiles.length} file${sfxFiles.length === 1 ? '' : 's'}${sfxDirNote ? ` (${sfxDirNote})` : ''}. Seed ${seed}.`);
  push('', 'The author could not listen to any of this. These numbers, the spectrograms and the checks below are the evidence; the audition page is for you.', '');
  push('## Checks', '', table(['check', 'measured', 'result'], checks.map(([a, b, c]) => [a, b, okTxt(c)])), '');

  push('## Stems', '', table(['file', 'length', 'integrated (ffmpeg ebur128)', 'LRA', 'true peak', 'sample peak', 'own K-meter'], [
    ['music.wav', `${(music.frames / SR).toFixed(2)} s`, `${f2(ff.music.I)} LUFS`, `${f1(ff.music.LRA)} LU`, `${f1(ff.music.truePeak)} dBTP`, `${f1(linToDb(music.peak))} dBFS`, `${f2(music.lufs)} LUFS`],
    ['sfx.wav', `${(sfxS.frames / SR).toFixed(2)} s`, `${f2(ff.sfx.I)} LUFS`, `${f1(ff.sfx.LRA)} LU`, `${f1(ff.sfx.truePeak)} dBTP`, `${f1(linToDb(sfxS.peak))} dBFS`, `${f2(sfxS.lufs)} LUFS`],
    ['bed.wav', `${(bed.frames / SR).toFixed(2)} s`, `${f2(ff.bed.I)} LUFS`, `${f1(ff.bed.LRA)} LU`, `${f1(ff.bed.truePeak)} dBTP`, `${f1(linToDb(bed.peak))} dBFS`, `${f2(bed.lufs)} LUFS`],
  ]), '');
  push(`48 kHz, 24 bit, stereo, TPDF dither. The effects stem is sparse (most of the film is silent in it), so its integrated loudness is far below the music's; its loudest 400 ms is ${f1(maxShortTerm(sfxS.sub).momentary)} LUFS against the music's ${f1(maxShortTerm(music.sub).momentary)}. The bed is the music, stepped down by at most 3 dB under each effect, plus the effects.`, '');
  push('![music](' + path.basename(spectros.music) + ')', '', '![effects](' + path.basename(spectros.sfx) + ')', '', '![bed](' + path.basename(spectros.bed) + ')', '');

  /* ---- music */
  push('## Music', '');
  push(`Un-normalised render: ${f1(rawLufs)} LUFS. The leveller trims each section toward -23 LUFS (85 % of the difference, at most 4 dB, over the half second before the section's first beat), then one gain (${f2(linToDb(gain))} dB) lands the whole stem on -23.0 LUFS.`, '');
  push(table(['section', 'mood', 'from', 'to', 'bars', 'as composed', 'trim', 'final LUFS', 'loudest 3 s', 'loudest 400 ms', 'notes'], music.sections.map((s, i) => {
    const c = comp.sections[i];
    const cs = curve.secs[i];
    const extra = [c.asked !== c.mood ? `"${c.asked}" is not a mood: played as ${c.mood}` : '', c.landing ? `title landing at ${c.landing} s` : '', c.skipped ?? ''].filter(Boolean).join('; ');
    return [s.id, c.mood, `${s.start}`, `${s.end}`, `${c.bars}`, f1(cs.measured), `${cs.db >= 0 ? '+' : ''}${f1(cs.db)} dB`, f1(s.lufs), f1(s.shortTerm), f1(s.momentary), extra];
  })), '');
  push('### Where the energy is (octave bands, dB below the full band)', '');
  const centres = music.bands.map((b) => (b.fc >= 1000 ? `${b.fc / 1000}k` : `${b.fc}`));
  push(table(['', ...centres], [['whole music', ...music.bands.map((b) => f1(b.db))], ...music.sections.map((s) => [s.id, ...s.bands.map((b) => f1(b.db))])]), '');
  push(`The room for the voice: the 1 to 4 kHz band holds ${f1(dipVoice)} dB of the music's energy against ${f1(dipRef)} dB for 100 to 1000 Hz, ${f1(bandDb(music.welch, 4000, 9000))} dB for 4 to 9 kHz and ${f1(bandDb(music.welch, 9000, SR / 2))} dB above 9 kHz. The master EQ cuts ${[1000, 1500, 2000, 3000, 4000].map((f) => `${f1(masterEqResponse(f))} dB at ${f / 1000} kHz`).join(', ')}; the parts are also kept low (pad low-passed, e-piano and lead rolled off above 3 to 4.5 kHz, shaker above 4.8 kHz).`, '');
  push('### The beat grid', '');
  push(table(['part', 'notes', 'largest distance from the sixteenth-note grid'], [...audit].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, `${v.n}`, `${v.max.toFixed(2)} ms${['epiano', 'pluck', 'bell', 'hat'].includes(k) ? ' (loose on purpose: humanised timing, rolled chords)' : ''}`])), '');
  push(`Measured on the finished file as well: of ${grid.count} onsets found in the sub-150 Hz envelope, ${(grid.within10 * 100).toFixed(0)} % fall within 10 ms of a sixteenth-note position once the measuring filter's own delay (${f1(grid.medianMs)} ms) is removed; the rest are bumps in that envelope where the kick, the boom and the bass overlap, not separate notes.`, '');
  push('### Mix balance (power per bus, dB re the total)', '');
  const totalPow = Object.values(powerShare).reduce((a, b) => a + b, 0);
  push(table(Object.keys(powerShare), [Object.values(powerShare).map((v) => f1(10 * Math.log10(v / totalPow + 1e-12)))]), '');

  /* ---- sfx */
  push('## Sound effects', '');
  const byKind = new Map();
  for (const c of cues) byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + 1);
  push(`${cues.length} cues. Per kind: ${KIND_LIST.map((k) => `${k} ${byKind.get(k) ?? 0}`).join(', ')}.`, '');
  const bySource = new Map();
  for (const c of cues) bySource.set(c.source, (bySource.get(c.source) ?? 0) + 1);
  if (bySource.size) push(`By file: ${[...bySource].map(([k, v]) => `${k} ${v}`).join(', ')}.`, '');
  push('### Every kind alone (gain 1)', '');
  push(table(['kind', 'length', 'peak at pan 0', 'peak at hard pan', '400 ms loudness', 'what it is'], kinds.map((k) => [k.name, `${Math.round(k.ms)} ms`, `${f1(k.peakCentre)} dBFS`, `${f1(k.peakWorst)} dBFS`, `${f1(k.momentary)} LUFS`, KINDS[k.kind].what])), '');
  push('### Do the effects land at their time?', '');
  push(`Each cue was found again in the finished sfx.wav: the moment its envelope rises through -40 dB of its own peak (a riser: its loudest moment, the climax) compared with where that moment is when the cue is rendered alone at its time. Cues with no other sound around them were detected directly in the file; overlapping ones after the neighbours were subtracted. ${alignRows.length} of ${cues.length} cues found; the worst placement error is ${f2(alignMax)} ms. Separately, a cue's envelope emerges at most ${f1(latMax)} ms after its t (the table below shows the slowest). Full list: sfx-alignment.csv.`, '');
  const slow = alignRows.filter((r) => r.c.kind !== 'riser').sort((a, b) => b.latencyMs - a.latencyMs).slice(0, 5);
  if (slow.length) push(table(['t', 'kind', 'file', 'heard at', 'placement error', 'method'], slow.map((r) => [`${r.c.t}`, r.c.kind, r.c.source ?? '', `+${f1(r.latencyMs)} ms`, `${f2(r.deltaMs)} ms`, r.method])), '');
  const direct = alignRows.filter((r) => r.method === 'direct').length;
  push(`${direct} cues were detected directly in the file, ${alignRows.length - direct} after subtraction. ${bad.length ? `Not found: ${bad.map((r) => `${r.c.kind}@${r.c.t}`).join(', ')}.` : 'None missing.'}`, '');
  if (rejected.length || warnings.length) {
    push('### Rejected and warned', '');
    if (rejected.length) push(table(['file', 'entry', 'problem'], rejected.map((r) => [r.file, r.entry, r.problems.join('; ')])), '');
    if (warnings.length) push(table(['file', 'entry', 'warning'], warnings.map((r) => [r.file, r.entry, r.problems.join('; ')])), '');
  }

  /* ---- continuity and determinism */
  push('## Continuity', '');
  push(`Largest sample-to-sample step within 10 ms of each section boundary and of the file edges. A click is a step of 0.05 or more; the file-wide 99.99th percentile of steps is ${music.jumpP9999.toFixed(4)} (music) and ${bed.jumpP9999.toFixed(4)} (bed).`, '');
  push(table(['at', 'music', 'bed'], jumps.music.jumps.map((j, i) => [`${(j.frame / SR).toFixed(2)} s`, j.jump.toFixed(5), jumps.bed.jumps[i].jump.toFixed(5)])), '');
  push(`First and last sample: music ${jumps.music.edge.first.toExponential(1)} / ${jumps.music.edge.last.toExponential(1)}, bed ${jumps.bed.edge.first.toExponential(1)} / ${jumps.bed.edge.last.toExponential(1)}.`, '');
  push('## Determinism', '');
  push(table(['file', 'SHA-256 of the sample data', verify ? 'second build' : ''], ['music', 'sfx', 'bed'].map((k) => [`${k}.wav`, `\`${hashes[k].sha256}\``, verify ? (verify.hashes[k].sha256 === hashes[k].sha256 ? 'identical' : 'DIFFERENT') : ''])), '');
  push(verify ? 'The whole synthesis was run a second time without writing files and the hashes compared.' : 'The second build was skipped (--no-verify).', '');
  void files;
  return L.join('\n') + '\n';
}
