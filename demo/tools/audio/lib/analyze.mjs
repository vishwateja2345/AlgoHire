/* Measurement of the finished stems, done by reading the WAV files back from disk (nothing here trusts the synthesiser's own bookkeeping). */
import { SR, linToDb, Biquad } from './dsp.mjs';
import { KMeter, Welch, integrated, maxShortTerm, octaveBands, dbPower } from './loudness.mjs';
import { renderCue, startFrame } from './sfx.mjs';
import { WavReader } from './wav.mjs';

const HALF = SR / 2; // 0.5 s blocks: every section boundary is a multiple of this

/** one streaming pass over a stem: loudness blocks, peak, a Welch spectrum for the whole file and for each section, a histogram of sample-to-sample jumps */
export function analyzeStem(file, sections) {
  const rd = new WavReader(file);
  const km = new KMeter();
  const whole = new Welch(4096);
  const per = sections.map(() => new Welch(4096));
  const L = new Float32Array(HALF);
  const R = new Float32Array(HALF);
  const mono = new Float32Array(HALF);
  const BINS = 8192;
  const hist = new Float64Array(BINS); // |jump| in 0..0.5, left channel and right channel together
  let peak = 0;
  let prevL = 0;
  let prevR = 0;
  let count = 0;
  for (let f = 0; f < rd.frames; f += HALF) {
    const n = rd.read(f, HALF, L, R);
    km.push(L, R, n);
    for (let i = 0; i < n; i++) {
      mono[i] = 0.5 * (L[i] + R[i]);
      const a = Math.abs(L[i]);
      const b = Math.abs(R[i]);
      if (a > peak) peak = a;
      if (b > peak) peak = b;
      const ja = Math.abs(L[i] - prevL);
      const jb = Math.abs(R[i] - prevR);
      hist[Math.min(BINS - 1, Math.floor(ja * 2 * BINS))]++;
      hist[Math.min(BINS - 1, Math.floor(jb * 2 * BINS))]++;
      prevL = L[i];
      prevR = R[i];
      count += 2;
    }
    whole.push(mono, n);
    const t = f / SR;
    const si = sections.findIndex((s) => t >= s.start - 1e-6 && t < s.end - 1e-6);
    if (si >= 0) per[si].push(mono, n);
  }
  km.end();
  rd.close();
  const pct = (p) => {
    let acc = 0;
    for (let k = 0; k < BINS; k++) {
      acc += hist[k];
      if (acc >= count * p) return (k + 1) / (2 * BINS);
    }
    return 0.5;
  };
  const sec = sections.map((s, i) => {
    const a = Math.round(s.start * 10);
    const b = Math.round(s.end * 10);
    const st = maxShortTerm(km.sub, a, b);
    return { ...s, lufs: integrated(km.sub, a, b), shortTerm: st.shortTerm, momentary: st.momentary, bands: octaveBands(per[i]), welch: per[i] };
  });
  return {
    file,
    frames: rd.frames,
    peak,
    sub: km.sub,
    lufs: integrated(km.sub),
    sections: sec,
    bands: octaveBands(whole),
    welch: whole,
    jumpP9999: pct(0.9999),
    jumpP999: pct(0.999),
  };
}

/** the largest sample-to-sample step in the window of +-ms around each frame, per channel (the file's edges are treated as stepping from and to silence) */
export function maxJumps(file, frames, ms = 10) {
  const rd = new WavReader(file);
  const w = Math.round((ms / 1000) * SR);
  const L = new Float32Array(2 * w + 2);
  const R = new Float32Array(2 * w + 2);
  const out = frames.map((fr) => {
    const from = Math.max(0, fr - w - 1);
    const n = rd.read(from, 2 * w + 2, L, R);
    let m = 0;
    let prevL = fr - w - 1 < 0 ? 0 : L[0];
    let prevR = fr - w - 1 < 0 ? 0 : R[0];
    for (let i = fr - w - 1 < 0 ? 0 : 1; i < n; i++) {
      m = Math.max(m, Math.abs(L[i] - prevL), Math.abs(R[i] - prevR));
      prevL = L[i];
      prevR = R[i];
    }
    if (fr + w >= rd.frames) m = Math.max(m, Math.abs(L[n - 1]), Math.abs(R[n - 1]));
    return { frame: fr, jump: m };
  });
  const first = new Float32Array(1);
  const firstR = new Float32Array(1);
  rd.read(0, 1, first, firstR);
  const last = new Float32Array(1);
  const lastR = new Float32Array(1);
  rd.read(rd.frames - 1, 1, last, lastR);
  const edge = { first: Math.max(Math.abs(first[0]), Math.abs(firstR[0])), last: Math.max(Math.abs(last[0]), Math.abs(lastR[0])) };
  rd.close();
  return { jumps: out, edge };
}

/* ------------------------------------------------------------ the beat grid */
/**
 * Do the kick and the bass sit on the sixteenth-note grid (0.125 s at 120 BPM)? The onsets of the sub-150 Hz envelope (2.5 ms steps) are compared
 * with the grid; the median offset (the low-pass filter's own delay) is removed, then the share within 10 ms is counted.
 */
export function beatGrid(file, step = 0.125) {
  const rd = new WavReader(file);
  const hop = Math.round(0.0025 * SR);
  const win = Math.round(0.015 * SR);
  const lpA = new Biquad().lowpass(150, 0.7071);
  const lpB = new Biquad().lowpass(150, 0.7071);
  const L = new Float32Array(SR);
  const R = new Float32Array(SR);
  const sq = []; // the filtered signal, squared, in 2.5 ms sums
  for (let f = 0; f < rd.frames; f += SR) {
    const n = rd.read(f, SR, L, R);
    for (let i = 0; i < n; i++) L[i] = lpB.process(lpA.process(0.5 * (L[i] + R[i])));
    for (let i = 0; i + hop <= n; i += hop) {
      let s = 0;
      for (let j = i; j < i + hop; j++) s += L[j] * L[j];
      sq.push(s);
    }
  }
  rd.close();
  // a 15 ms trailing RMS in dB: a kick or a bass note is a step up in it; a held note is not
  const w = Math.round(win / hop);
  const env = sq.map((_, k) => {
    let s = 0;
    for (let j = Math.max(0, k - w + 1); j <= k; j++) s += sq[j];
    return 10 * Math.log10(s / (w * hop) + 1e-12);
  });
  const d = env.map((e, k) => (k >= w ? e - env[k - w] : 0));
  const offsets = [];
  let lastK = -100;
  for (let k = w + 1; k < env.length - 1; k++) {
    if (d[k] > 9 && env[k] > -60 && d[k] >= d[k - 1] && d[k] > d[k + 1] && k - lastK > 20) {
      lastK = k;
      const t = ((k - w / 2) * hop) / SR; // the middle of the rise
      let o = t % step;
      if (o > step / 2) o -= step;
      offsets.push(o * 1000);
    }
  }
  if (offsets.length < 4) return { count: offsets.length, medianMs: 0, within10: 1, p95Ms: 0 };
  const sorted = offsets.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const dev = offsets.map((o) => Math.abs(o - median)).sort((a, b) => a - b);
  return { count: offsets.length, medianMs: median, within10: dev.filter((x) => x <= 10).length / dev.length, p95Ms: dev[Math.floor(dev.length * 0.95)] };
}

/** the composer's own schedule: how far is each instrument's notes from the sixteenth-note grid (0.125 s), in ms (the humanised parts are meant to be a little loose) */
export function gridAudit(events, step = 0.125) {
  const by = new Map();
  for (const e of events) {
    const o = Math.abs(((e.t + step / 2) % step) - step / 2) * 1000;
    const a = by.get(e.inst) ?? { n: 0, max: 0 };
    a.n++;
    a.max = Math.max(a.max, o);
    by.set(e.inst, a);
  }
  return by;
}

/* ------------------------------------------------------------ onsets: does every cue land at its time? */
const EMERGE_DB = -40;

function mono(buf, off = 0) {
  const m = new Float32Array(buf.len);
  for (let i = 0; i < buf.len; i++) m[i] = 0.5 * (buf.L[i] + buf.R[i]);
  return m;
}
const peakIdx = (x, from = 0, to = x.length) => {
  let m = 0;
  let k = from;
  for (let i = from; i < to; i++) {
    const a = Math.abs(x[i]);
    if (a > m) {
      m = a;
      k = i;
    }
  }
  return { k, m };
};
/** where the 10 ms RMS envelope is highest in [from, to): the climax of a swell, robust against a single lucky noise sample */
function envPeakIdx(x, from, to) {
  const hop = SR / 1000;
  const win = SR / 100;
  let best = -1;
  let at = from;
  for (let c = Math.max(0, from); c < Math.min(x.length, to); c += hop) {
    const a = Math.max(0, c - win / 2);
    const b = Math.min(x.length, c + win / 2);
    let s = 0;
    for (let i = a; i < b; i++) s += x[i] * x[i];
    const e = s / (b - a);
    if (e > best) {
      best = e;
      at = c;
    }
  }
  return at;
}
/** first sample where the 1 ms peak envelope rises through `thr` (from below); -1 if it never does */
function riseThrough(x, thr) {
  const ms = SR / 1000;
  let below = true;
  for (let i = 0; i < x.length; i += ms) {
    let m = 0;
    for (let j = i; j < Math.min(x.length, i + ms); j++) m = Math.max(m, Math.abs(x[j]));
    if (m >= thr && below) {
      for (let j = i; j < Math.min(x.length, i + ms); j++) if (Math.abs(x[j]) >= thr) return j;
    }
    below = m < thr;
  }
  return -1;
}

/**
 * For every cue: the cue is rendered alone (the same code, the same seed) to learn how it begins (the time its envelope first rises through -40 dB of its own peak;
 * for a riser, its peak), and sfx.wav is read back from disk to find that moment where the cue should be. A cue with no other sound near it is detected directly in
 * sfx.wav; one that overlaps another is detected in what is left of sfx.wav once the others are subtracted (they are rendered by the same code).
 */
export function verifyAlignment(file, cues, seed, toleranceMs = 10) {
  const rd = new WavReader(file);
  const items = cues.map((c, i) => {
    const b = renderCue(c, seed);
    const m = mono(b);
    return { i, c, start: startFrame(c), len: b.len, m, peak: peakIdx(m).m };
  });
  items.sort((a, b) => a.start - b.start || a.i - b.i);
  const rows = [];
  const PRE = Math.round(0.06 * SR);
  for (let a = 0; a < items.length; a++) {
    const it = items[a];
    const { c } = it;
    const isRiser = c.kind === 'riser';
    const anchor = Math.round(c.t * SR);
    if (it.peak < 1e-7) {
      rows.push({ i: it.i, c, status: 'silent', note: 'gain 0' });
      continue;
    }
    // what the cue does when alone
    const thr = it.peak * Math.pow(10, EMERGE_DB / 20);
    const anchorInBuf = anchor - it.start;
    const soloAt = isRiser ? envPeakIdx(it.m, Math.max(0, anchorInBuf - Math.round(0.1 * SR)), Math.min(it.len, anchorInBuf + Math.round(0.1 * SR))) : riseThrough(it.m, thr);
    const expected = it.start + soloAt;
    // the window of sfx.wav to look at
    const W0 = Math.max(0, expected - PRE);
    const W1 = Math.min(rd.frames, expected + Math.round(0.12 * SR));
    const n = W1 - W0;
    if (n <= 0) {
      rows.push({ i: it.i, c, status: 'outside', note: 'the cue falls outside the film' });
      continue;
    }
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    rd.read(W0, n, L, R);
    const x = new Float32Array(n);
    for (let k = 0; k < n; k++) x[k] = 0.5 * (L[k] + R[k]);
    // the others that sound inside the window
    const others = items.filter((o) => o !== it && o.start < W1 && o.start + o.len > W0);
    const isolated = !items.some((o) => o !== it && o.start < expected + Math.round(0.3 * SR) && o.start + o.len > expected - Math.round(0.1 * SR));
    let y = x;
    if (!isolated) {
      y = x.slice();
      for (const o of others) for (let k = Math.max(W0, o.start); k < Math.min(W1, o.start + o.len); k++) y[k - W0] -= o.m[k - o.start];
    }
    let found;
    if (isRiser) {
      // the climax: where the envelope is highest around t
      const lo = Math.max(0, anchor - Math.round(0.1 * SR) - W0);
      const hi = Math.min(n, anchor + Math.round(0.1 * SR) - W0);
      found = hi > lo ? W0 + envPeakIdx(y, lo, hi) : -1;
    } else {
      const k = riseThrough(y, thr);
      found = k < 0 ? -1 : W0 + k;
    }
    if (found < 0) {
      rows.push({ i: it.i, c, status: 'missing', note: 'no onset found where the cue should be' });
      continue;
    }
    rows.push({ i: it.i, c, status: 'ok', method: isolated ? 'direct' : 'residual', expectedMs: (expected / SR) * 1000, foundMs: (found / SR) * 1000, deltaMs: ((found - expected) / SR) * 1000, latencyMs: ((expected - anchor) / SR) * 1000, tolerance: toleranceMs });
  }
  rd.close();
  rows.sort((a, b) => a.i - b.i);
  return rows;
}

export { linToDb, dbPower };
