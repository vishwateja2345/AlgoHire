/* audition.html: plain <audio> controls for the bed, the stems, the music section by section and every sound effect kind alone. No scripts, no external files. */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { SR } from './dsp.mjs';
import { KINDS } from './sfx.mjs';
import { renderCue } from './sfx.mjs';
import { WavReader, WavWriter } from './wav.mjs';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** a 16-bit copy of [start, end) seconds of a wav, with 15 ms fades */
function slice(src, dst, start, end) {
  const rd = new WavReader(src);
  const wr = new WavWriter(dst, { bits: 16, seed: 21 });
  const a = Math.max(0, Math.round(start * SR));
  const b = Math.min(rd.frames, Math.round(end * SR));
  const B = 24000;
  const L = new Float32Array(B);
  const R = new Float32Array(B);
  const fade = Math.round(0.015 * SR);
  for (let f = a; f < b; f += B) {
    const n = Math.min(B, b - f);
    rd.read(f, n, L, R);
    for (let i = 0; i < n; i++) {
      const k = f + i - a;
      const e = Math.min(1, k / fade, (b - 1 - (f + i)) / fade);
      L[i] *= e;
      R[i] *= e;
    }
    wr.write(L, R, n);
  }
  wr.close();
  rd.close();
}

export function writeAudition({ outDir, film, duration, sections, kinds, byKind, seed }) {
  const dir = path.join(outDir, 'audition');
  mkdirSync(path.join(dir, 'sfx'), { recursive: true });
  for (const s of sections) slice(path.join(outDir, 'music.wav'), path.join(dir, `music-${s.id}.wav`), s.start, s.end);
  const pad = new Float32Array(Math.round(0.15 * SR));
  const tail = new Float32Array(Math.round(0.25 * SR));
  for (const k of kinds) {
    const b = renderCue({ ...k.spec, t: 1, gain: 1, pan: 0 }, seed);
    const wr = new WavWriter(path.join(dir, 'sfx', `${k.name.replace(/[^a-z0-9.]+/gi, '-')}.wav`), { bits: 16, seed: 22 });
    wr.write(pad, pad, pad.length);
    wr.write(b.L, b.R, b.len);
    wr.write(tail, tail, tail.length);
    wr.close();
  }
  const player = (src, label) => `<figure><figcaption>${esc(label)}</figcaption><audio controls preload="none" src="${esc(src)}"></audio></figure>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ParikshaHub ${esc(film)} film: audition</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#16203a}h1{font-size:1.5rem}h2{margin-top:2.2rem;border-bottom:3px solid #f2a21a;padding-bottom:.2rem}figure{margin:.4rem 0}figcaption{font-weight:600}audio{width:100%}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d3dae7;padding:.35rem .5rem;text-align:left;vertical-align:middle}th{background:#13306a;color:#fff}td audio{height:2rem}small{color:#5e6b85}</style></head><body>
<h1>ParikshaHub ${esc(film)} film: the sound, to listen to</h1>
<p>Music and effects are synthesised, original and deterministic. The author could not listen to them: <a href="REPORT.md">REPORT.md</a> has the measurements. Judge by ear here, then change a mood, a section or a cue (see SOUND.md) and build again.</p>
<h2>The whole film (${esc(duration)} s)</h2>
${player('bed.wav', 'bed.wav: music + effects (the music steps down a little under each effect)')}
${player('music.wav', 'music.wav: the music stem alone (-23 LUFS)')}
${player('sfx.wav', 'sfx.wav: the effects stem alone')}
<h2>The music, section by section</h2>
<table><tr><th>section</th><th>mood</th><th>from</th><th>to</th><th>listen</th></tr>
${sections.map((s) => `<tr><td>${esc(s.id)}</td><td>${esc(s.mood)}</td><td>${s.start} s</td><td>${s.end} s</td><td><audio controls preload="none" src="audition/music-${esc(s.id)}.wav"></audio></td></tr>`).join('\n')}
</table>
<h2>Every sound effect, alone</h2>
<table><tr><th>kind</th><th>what it is</th><th>use it for</th><th>length</th><th>used here</th><th>listen</th></tr>
${kinds.map((k) => `<tr><td><b>${esc(k.name)}</b></td><td>${esc(KINDS[k.kind].what)}</td><td><small>${esc(KINDS[k.kind].use)}</small></td><td>${Math.round(k.ms)} ms</td><td>${byKind.get(k.kind) ?? 0}</td><td><audio controls preload="none" src="audition/sfx/${esc(k.name.replace(/[^a-z0-9.]+/gi, '-'))}.wav"></audio></td></tr>`).join('\n')}
</table>
</body></html>
`;
  writeFileSync(path.join(outDir, 'audition.html'), html);
}
