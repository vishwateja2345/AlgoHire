/* The build pipeline: compose, render the music (pass 1, measured), level and normalise it (pass 2), mix the sound effects and write the stems.
   Everything is streamed in blocks; the only large thing on disk is the un-normalised music between the two passes. */
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { composeMusic } from './arrange.mjs';
import { BLOCK, renderMusic } from './music.mjs';
import { SR, clamp, cosFade, dbToLin, softClip } from './dsp.mjs';
import { KMeter, integrated } from './loudness.mjs';
import { renderCue, startFrame } from './sfx.mjs';
import { RawReader, RawWriter, WavWriter } from './wav.mjs';

export const TARGET_LUFS = -23;

/* ------------------------------------------------------------ section leveller: a gentle per-section trim so the bed holds one level under a voice */
export function levelCurve(plan, sub, { target = TARGET_LUFS, strength = 0.85, limit = 4, ramp = 0.5 } = {}) {
  const secs = plan.map((s) => {
    const a = Math.round(s.start * 10);
    const b = Math.round(s.end * 10);
    const L = b - a >= 8 ? integrated(sub, a, b) : -Infinity;
    return { id: s.id, start: s.start, end: s.end, measured: L, db: Number.isFinite(L) ? clamp((target - L) * strength, -limit, limit) : 0 };
  });
  const bounds = secs.map((s) => Math.round(s.start * SR));
  const endFrames = secs.map((s) => Math.round(s.end * SR));
  const rampN = Math.round(ramp * SR);
  const lin = secs.map((s) => dbToLin(s.db));
  let k = 0;
  /** linear gain for absolute frame f (call with non-decreasing f) */
  const at = (f) => {
    while (k + 1 < secs.length && f >= bounds[k + 1]) k++;
    if (f < bounds[0] || f >= endFrames[secs.length - 1]) return 1;
    // the new section's gain arrives over the last half second before its first beat
    const next = k + 1 < secs.length ? bounds[k + 1] : -1;
    if (next >= 0 && f >= next - rampN) return lin[k] + (lin[k + 1] - lin[k]) * cosFade((f - (next - rampN)) / rampN);
    return lin[k];
  };
  return { secs, at, reset: () => (k = 0) };
}

/** the overall gain that makes the leveled stem exactly the target loudness (estimated on 100 ms blocks) */
export function globalGain(sub, curve, target = TARGET_LUFS) {
  curve.reset();
  const adj = sub.map((e, i) => {
    const g = curve.at(Math.round((i + 0.5) * (SR / 10)));
    return e * g * g;
  });
  curve.reset();
  const L = integrated(adj);
  return Number.isFinite(L) ? dbToLin(target - L) : 1;
}

/* ------------------------------------------------------------ the sound-effect mixer (streaming) */
export class SfxMixer {
  constructor(cues, seed) {
    this.items = cues
      .map((c, i) => ({ cue: c, i, start: startFrame(c), buf: null }))
      .sort((a, b) => a.start - b.start || a.i - b.i);
    this.seed = seed;
    this.next = 0;
    this.active = [];
    this.placed = [];
  }
  /** adds the cues that sound within frames [b0, b0 + n) into L and R (Float32Array of length >= n, already zeroed) */
  block(b0, n, L, R) {
    const { items } = this;
    while (this.next < items.length && items[this.next].start < b0 + n) {
      const it = items[this.next++];
      it.buf = renderCue(it.cue, this.seed);
      it.end = it.start + it.buf.len;
      this.active.push(it);
    }
    for (let j = 0; j < this.active.length; j++) {
      const it = this.active[j];
      const from = Math.max(b0, it.start);
      const to = Math.min(b0 + n, it.end);
      const { L: bl, R: br } = it.buf;
      for (let f = from; f < to; f++) {
        L[f - b0] += bl[f - it.start];
        R[f - b0] += br[f - it.start];
      }
      if (it.end <= b0 + n) {
        this.placed.push({ i: it.i, start: it.start, len: it.buf.len, peak: it.buf.peak });
        it.buf = null;
        this.active.splice(j--, 1);
      }
    }
  }
}

/** the music steps down a little under each effect (at most 3 dB, by how loud the effect is), fast in, slower out */
export class Ducker {
  constructor() {
    this.env = 0;
    this.g = 1;
    this.atk = Math.exp(-1 / (0.004 * SR));
    this.rel = Math.exp(-1 / (0.12 * SR));
    this.gAtk = Math.exp(-1 / (0.008 * SR));
    this.gRel = Math.exp(-1 / (0.25 * SR));
  }
  run(L, R, n, out) {
    let { env, g } = this;
    for (let i = 0; i < n; i++) {
      const p = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      env = p > env ? p + (env - p) * this.atk : p + (env - p) * this.rel;
      const db = 20 * Math.log10(env + 1e-9);
      const depth = 3 * clamp((db + 34) / 20, 0, 1);
      const target = Math.pow(10, -depth / 20);
      g = target < g ? target + (g - target) * this.gAtk : target + (g - target) * this.gRel;
      out[i] = g;
    }
    this.env = env;
    this.g = g;
  }
}

/* ------------------------------------------------------------ the build */
const edgeIn = Math.round(0.003 * SR);
const edgeOut = Math.round(0.005 * SR);

/**
 * Renders everything. `files` = { music, sfx, bed } paths, or null for a hash-only run (used to prove determinism).
 * Returns hashes, the section levels and the K-weighted energies of the music before levelling.
 */
export function build({ plan, duration, cues, hits, transitions, seed, files, workDir, log = () => {} }) {
  const total = Math.round(duration * SR);
  const comp = composeMusic(plan, { seed, hits, transitions, duration });
  const rawFile = path.join(workDir, `.music-${files ? 'main' : 'verify'}.raw`);

  // pass 1: the music as composed, measured
  const t1 = Date.now();
  const rw = new RawWriter(rawFile);
  const km = new KMeter();
  const info = renderMusic(comp, {
    duration,
    onBlock: (L, R, n) => {
      rw.write(L, R, n);
      km.push(L, R, n);
    },
  });
  rw.close();
  km.end();
  log(`music rendered in ${((Date.now() - t1) / 1000).toFixed(1)} s (${comp.events.length} notes, up to ${info.voicesMax} voices at once)`);

  const curve = levelCurve(plan, km.sub);
  let G = globalGain(km.sub, curve);

  // pass 2: level, normalise, mix the effects, write (twice at most, to land on the target loudness)
  let result = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t2 = Date.now();
    result = writeStems({ rawFile, total, curve, G, cues, seed, files, comp });
    const m = integrated(result.musicMeter.sub);
    log(`stems written in ${((Date.now() - t2) / 1000).toFixed(1)} s: music ${m.toFixed(2)} LUFS`);
    if (!Number.isFinite(m) || Math.abs(m - TARGET_LUFS) <= 0.05) break;
    G *= dbToLin(TARGET_LUFS - m);
  }
  if (existsSync(rawFile)) rmSync(rawFile);
  return { ...result, comp, curve, gain: G, rawSub: km.sub, powerShare: info.power, voicesMax: info.voicesMax };
}

function writeStems({ rawFile, total, curve, G, cues, seed, files, comp }) {
  const raw = new RawReader(rawFile);
  const mw = new WavWriter(files?.music ?? null, { bits: 24, seed: 11 });
  const sw = new WavWriter(files?.sfx ?? null, { bits: 24, seed: 12 });
  const bw = new WavWriter(files?.bed ?? null, { bits: 24, seed: 13 });
  const mix = new SfxMixer(cues, seed);
  const duck = new Ducker();
  const mL = new Float32Array(BLOCK);
  const mR = new Float32Array(BLOCK);
  const sL = new Float32Array(BLOCK);
  const sR = new Float32Array(BLOCK);
  const bL = new Float32Array(BLOCK);
  const bR = new Float32Array(BLOCK);
  const dg = new Float32Array(BLOCK);
  const musicMeter = new KMeter();
  curve.reset();
  for (let b0 = 0; b0 < total; b0 += BLOCK) {
    const n = Math.min(BLOCK, total - b0);
    raw.read(b0, n, mL, mR);
    for (let i = 0; i < n; i++) {
      const g = G * curve.at(b0 + i);
      mL[i] *= g;
      mR[i] *= g;
    }
    sL.fill(0, 0, n);
    sR.fill(0, 0, n);
    mix.block(b0, n, sL, sR);
    for (let i = 0; i < n; i++) {
      const f = b0 + i;
      const e = f < edgeIn ? f / edgeIn : total - 1 - f < edgeOut ? (total - 1 - f) / edgeOut : 1;
      sL[i] *= e;
      sR[i] *= e;
    }
    duck.run(sL, sR, n, dg);
    for (let i = 0; i < n; i++) {
      bL[i] = softClip(mL[i] * dg[i] + sL[i]);
      bR[i] = softClip(mR[i] * dg[i] + sR[i]);
    }
    musicMeter.push(mL, mR, n);
    mw.write(mL, mR, n);
    sw.write(sL, sR, n);
    bw.write(bL, bR, n);
  }
  raw.close();
  musicMeter.end();
  void comp;
  return { hashes: { music: mw.close(), sfx: sw.close(), bed: bw.close() }, musicMeter, placed: mix.placed };
}
