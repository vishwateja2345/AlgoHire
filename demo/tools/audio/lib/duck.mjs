/* The bed under the voice. The recording is cut into clips whose times are known exactly (cue.at, and from voice-data.js the first and last word of each),
   so the music does not need a detector: its gain over time is computed from those windows.

     under a line     the music steps down (about 7 dB, more where the music is loud) 0.3 s before the first word and comes back 0.6 s after the last
     between lines    in a real gap (1.9 s or more) it lifts a little: the bed breathes
     chapter edges    a stinger: a small lift around each edge, so the music's own riser and hit are heard
     title, end card  a gentle swell under the line (the music rises about 3.5 dB across it) and a lift after it

   and a floor under all of it: the loudness of the voice in every line's window stays at least 14 dB above the music's (12 dB is the promise), measured both
   K-weighted (LUFS) and plain RMS. Where the music is loud the duck is deeper for that line. Everything is measured again from the files afterwards. */
import { SR, clamp, cosFade } from './dsp.mjs';
import { KMeter } from './loudness.mjs';
import { WavReader, WavWriter } from './wav.mjs';

export const DEFAULTS = {
  duckDb: 7, // under a line, at least
  maxDuckDb: 16,
  liftDb: 2.2, // in a real gap
  stingerDb: 1.8, // around a chapter edge, in a gap
  edgeReliefDb: 5, // the duck eases this much at a chapter edge inside a short gap (away from the speech)
  attack: 0.3, // seconds, finished attackLead before the first word
  attackLead: 0.05,
  release: 0.6,
  hold: 0.12, // after the last word
  gapMin: 1.9, // a gap shorter than this does not lift (the music stays down between the two lines)
  ratioK: 14, // voice over music, K-weighted, per line (the promise is 12)
  ratioU: 12.5, // and plain RMS
  swell: [1.5, -2.0], // the duck under the title and the end card goes from base+1.5 to base-2 dB
};

export const db = (x) => 10 * Math.log10(Math.max(x, 1e-20));
const smooth01 = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const BLK = SR / 10; // 100 ms

/** K-weighted and plain mean-square energy of a wav per 100 ms (left and right squared, summed) */
export function energies(file) {
  const rd = new WavReader(file);
  const km = new KMeter();
  const u = [];
  const L = new Float32Array(SR / 2);
  const R = new Float32Array(SR / 2);
  let acc = 0;
  let cnt = 0;
  for (let f = 0; f < rd.frames; f += SR / 2) {
    const n = rd.read(f, SR / 2, L, R);
    km.push(L, R, n);
    for (let i = 0; i < n; i++) {
      acc += L[i] * L[i] + R[i] * R[i];
      if (++cnt === BLK) {
        u.push(acc / BLK);
        acc = 0;
        cnt = 0;
      }
    }
  }
  if (cnt) u.push(acc / BLK);
  km.end();
  rd.close();
  return { k: km.sub, u, frames: rd.frames };
}

/** the mean of per-100 ms values over [a, b) seconds (partial blocks weighted by their overlap) */
export function windowMean(arr, a, b) {
  let s = 0;
  let w = 0;
  for (let j = Math.max(0, Math.floor(a * 10)); j < arr.length && j / 10 < b; j++) {
    const o = Math.min(b, (j + 1) / 10) - Math.max(a, j / 10);
    if (o > 0) {
      s += arr[j] * o;
      w += o;
    }
  }
  return w ? s / w : 0;
}

/** the speech window of every clip in video time: from its first word to its last (from VOICE, the measured recording), else the clip less its pre-roll and tail */
export function planWindows(clips, VOICE) {
  return clips
    .map((k) => {
      const v = VOICE?.[k.id];
      const w0 = v?.words?.[0]?.[1] ?? 0.03;
      const w1 = v?.words?.at?.(-1)?.[2] ?? Math.max(0.2, k.dur - 0.1);
      return { id: k.id, at: k.at, s: k.at + w0 / k.tempo, e: k.at + w1 / k.tempo, cs: k.at, ce: k.at + k.len, len: k.len };
    })
    .sort((a, b) => a.s - b.s);
}

/**
 * The gain curve (dB, one value every 10 ms) for the music.
 * windows: from planWindows; edges: chapter edges in seconds; m, v: energies() of the music stem and of the voice (before its gain); voiceGainDb: the voice's gain in the mix.
 */
export function buildCurve({ windows, edges = [], duration, m, v, voiceGainDb = 0, params = {} }) {
  const P = { ...DEFAULTS, ...params };
  const N = Math.ceil(duration * 100) + 2;
  const sortedEdges = edges.filter((e) => e > 0.5 && e < duration).sort((a, b) => a - b);
  const firstEdge = sortedEdges[0] ?? Infinity;
  const lastEdge = sortedEdges.length ? sortedEdges[sortedEdges.length - 1] : Infinity;
  const roles = windows.map((w) => (w.s < firstEdge - 0.5 ? 'title' : w.at >= lastEdge - 0.5 ? 'end' : 'line'));

  // activity: lines closer than gapMin are one region (the music stays down between them)
  const regions = [];
  for (const w of windows) {
    const last = regions[regions.length - 1];
    if (last && w.s - last.e < P.gapMin) last.e = Math.max(last.e, w.e);
    else regions.push({ s: w.s, e: w.e });
  }
  const act = new Float64Array(N);
  for (const r of regions) {
    const t0 = r.s - P.attackLead - P.attack;
    const t1 = r.s - P.attackLead;
    const t2 = r.e + P.hold;
    const t3 = t2 + P.release;
    for (let k = Math.max(0, Math.floor(t0 * 100)); k < Math.min(N, Math.ceil(t3 * 100) + 1); k++) {
      const t = k / 100;
      const x = t < t0 ? 0 : t < t1 ? cosFade((t - t0) / P.attack) : t <= t2 ? 1 : t < t3 ? 1 - cosFade((t - t2) / P.release) : 0;
      if (x > act[k]) act[k] = x;
    }
  }
  // stingers: a raised-cosine bump just before each chapter edge, only where nobody is speaking
  const sting = new Float64Array(N);
  for (const e of sortedEdges) {
    const c = e - 0.25;
    for (let k = Math.max(0, Math.floor((c - 0.8) * 100)); k < Math.min(N, Math.ceil((c + 0.8) * 100)); k++) {
      const x = Math.cos((Math.PI * (k / 100 - c)) / 1.6);
      sting[k] = Math.max(sting[k], P.stingerDb * x * x);
    }
  }
  // and where the music stays down across a short gap that holds a chapter edge, the duck eases there (more than 0.25 s from any speech) so the music's own riser and hit
  // are heard: a bump of edgeReliefDb that fades out toward the speech on either side
  const relief = new Float64Array(N);
  const distToSpeech = (t) => {
    let d = Infinity;
    for (const w of windows) d = Math.min(d, t < w.s ? w.s - t : t > w.e ? t - w.e : 0);
    return d;
  };
  for (const e of sortedEdges) {
    const c = e - 0.25;
    for (let k = Math.max(0, Math.floor((c - 0.8) * 100)); k < Math.min(N, Math.ceil((c + 0.8) * 100)); k++) {
      const t = k / 100;
      const x = Math.cos((Math.PI * (t - c)) / 1.6);
      const free = smooth01((distToSpeech(t) - 0.25) / 0.45);
      relief[k] = Math.max(relief[k], P.edgeReliefDb * x * x * free);
    }
  }

  const D = windows.map(() => P.duckDb);
  const vgain = Math.pow(10, voiceGainDb / 10);
  const rows = [];
  const grid = new Float64Array(N);
  let capped = new Set();

  const depthAt = (t) => {
    // linear through the windows' depths; the swell windows add their own slope
    let d;
    if (t <= windows[0].s) d = D[0];
    else if (t >= windows[windows.length - 1].e) d = D[windows.length - 1];
    else {
      let i = 0;
      while (i + 1 < windows.length && windows[i + 1].s <= t) i++;
      const a = windows[i];
      const b = windows[i + 1];
      if (t <= a.e || !b) d = D[i];
      else d = D[i] + ((D[i + 1] - D[i]) * (t - a.e)) / Math.max(1e-6, b.s - a.e);
    }
    for (let i = 0; i < windows.length; i++) {
      if (roles[i] === 'line') continue;
      const w = windows[i];
      const t0 = w.s - P.attackLead - P.attack;
      const t1 = w.s - P.attackLead;
      const t2 = w.e + P.hold;
      const t3 = t2 + P.release;
      const wt = t < t0 ? 0 : t < t1 ? cosFade((t - t0) / P.attack) : t <= t2 ? 1 : t < t3 ? 1 - cosFade((t - t2) / P.release) : 0;
      if (wt > 0) d += wt * (P.swell[0] + (P.swell[1] - P.swell[0]) * clamp((t - w.s) / Math.max(1e-6, w.e - w.s), 0, 1));
    }
    return Math.max(3, d);
  };

  const rebuild = () => {
    for (let k = 0; k < N; k++) {
      const t = k / 100;
      const a = act[k];
      grid[k] = a * (-depthAt(t) + relief[k]) + (1 - a) * (P.liftDb + sting[k] * (1 - a));
    }
  };
  const evaluate = () => {
    const pow = new Float64Array(Math.ceil(duration * 10) + 1);
    for (let j = 0; j < pow.length; j++) {
      let s = 0;
      for (let q = 0; q < 10; q++) s += Math.pow(10, grid[Math.min(N - 1, j * 10 + q)] / 10);
      pow[j] = s / 10;
    }
    const ducked = (arr) => arr.map((e, j) => e * (pow[j] ?? 1));
    const mkd = ducked(m.k);
    const mud = ducked(m.u);
    return windows.map((w, i) => {
      // the ratio is taken over the whole clip (cue.at to cue.at + its length), pre-roll and tail included: the strictest window
      const a0 = w.cs ?? w.s;
      const b0 = w.ce ?? w.e;
      const ratioK = db((windowMean(v.k, a0, b0) * vgain) / Math.max(1e-20, windowMean(mkd, a0, b0)));
      const ratioU = db((windowMean(v.u, a0, b0) * vgain) / Math.max(1e-20, windowMean(mud, a0, b0)));
      return { i, ratioK, ratioU };
    });
  };

  // the floor: raise the duck of any line whose voice-to-music ratio is short, until none is
  for (let iter = 0; iter < 10; iter++) {
    rebuild();
    const r = evaluate();
    let again = false;
    for (const x of r) {
      const need = Math.max(P.ratioK - x.ratioK, P.ratioU - x.ratioU);
      if (need > 0.05) {
        if (D[x.i] >= P.maxDuckDb) capped.add(x.i);
        else {
          D[x.i] = Math.min(P.maxDuckDb, D[x.i] + need + 0.15);
          again = true;
        }
      }
    }
    if (!again) break;
  }
  rebuild();
  const final = evaluate();
  windows.forEach((w, i) => {
    let s = 0;
    let n = 0;
    for (let k = Math.round(w.s * 100); k < Math.round(w.e * 100); k++) {
      s += grid[k];
      n++;
    }
    rows.push({ id: w.id, role: roles[i], depthSet: D[i], meanGainDb: n ? s / n : 0, ratioK: final[i].ratioK, ratioU: final[i].ratioU, capped: capped.has(i) });
  });
  // an easy summary of the gaps
  const lifts = [];
  let run = null;
  for (let k = 0; k < N; k++) {
    if (act[k] < 0.02 && grid[k] > 1) run = run ?? k;
    else if (run !== null) {
      if (k - run >= 40) lifts.push([run / 100, k / 100]);
      run = null;
    }
  }
  return { grid, rows, regions, edges: sortedEdges, lifts, params: P };
}

/** writes the music multiplied by the curve (24 bit) */
export function applyCurve(musicFile, curve, outFile, duration) {
  const rd = new WavReader(musicFile);
  const wr = new WavWriter(outFile, { bits: 24, seed: 31 });
  const total = Math.min(rd.frames, Math.round(duration * SR));
  const B = SR / 2;
  const L = new Float32Array(B);
  const R = new Float32Array(B);
  const g = curve.grid;
  for (let f = 0; f < total; f += B) {
    const n = rd.read(f, Math.min(B, total - f), L, R);
    for (let i = 0; i < n; i++) {
      const pos = (f + i) / (SR / 100);
      const k = Math.floor(pos);
      const x = pos - k;
      const gain = Math.pow(10, ((g[k] ?? 0) * (1 - x) + (g[k + 1] ?? g[k] ?? 0) * x) / 20);
      L[i] *= gain;
      R[i] *= gain;
    }
    wr.write(L, R, n);
  }
  const info = wr.close();
  rd.close();
  return info;
}

/** the real thing, from the files: per line, the voice's loudness, the music's with and without the duck, the ratios, and the worst half second */
export function measureLines({ voiceFile, voiceGainDb, stemFile, duckedFile, windows }) {
  const v = energies(voiceFile);
  const m0 = energies(stemFile);
  const m1 = energies(duckedFile);
  const vg = Math.pow(10, voiceGainDb / 10);
  return windows.map((w) => {
    // over the whole clip (cue.at to cue.at + its length) and, for the speech alone, from the first word to the last
    const a0 = w.cs ?? w.s;
    const b0 = w.ce ?? w.e;
    const vk = windowMean(v.k, a0, b0) * vg;
    const vu = windowMean(v.u, a0, b0) * vg;
    const mk = windowMean(m1.k, a0, b0);
    const mu = windowMean(m1.u, a0, b0);
    const mk0 = windowMean(m0.k, a0, b0);
    const vks = windowMean(v.k, w.s, w.e) * vg;
    const mks = windowMean(m1.k, w.s, w.e);
    // the worst 0.5 s inside the speech (slices that are mostly speech): K-weighted voice over music
    let worst = Infinity;
    for (let a = w.s; a + 0.5 <= w.e + 1e-9; a += 0.25) {
      const sv = windowMean(v.k, a, a + 0.5) * vg;
      if (db(sv) < db(vks) - 6) continue; // a pause or the trailing off of a line: not what the music could mask
      worst = Math.min(worst, db(sv / Math.max(1e-20, windowMean(m1.k, a, a + 0.5))));
    }
    return {
      id: w.id,
      s: w.s,
      e: w.e,
      voiceLufs: -0.691 + db(vks),
      musicLufs: -0.691 + db(mks),
      ratioK: db(vk / Math.max(1e-20, mk)),
      ratioU: db(vu / Math.max(1e-20, mu)),
      ratioKSpeech: db(vks / Math.max(1e-20, mks)),
      depth: db(mk / Math.max(1e-20, mk0)),
      worstSlice: Number.isFinite(worst) ? worst : NaN,
    };
  });
}
