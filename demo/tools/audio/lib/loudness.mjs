/* Measurement: ITU-R BS.1770 loudness (K-weighting, 400 ms blocks, absolute and relative gates), a radix-2 FFT and Welch-averaged spectra.
   Cross-checked against ffmpeg's ebur128 in the report. All streaming: feed blocks, keep only 100 ms energies. */
import { SR } from './dsp.mjs';

/* K-weighting filters for 48 kHz (BS.1770-4 table coefficients) */
const S1 = { b: [1.53512485958697, -2.69169618940638, 1.19839281085285], a: [-1.69065929318241, 0.73248077421585] };
const S2 = { b: [1, -2, 1], a: [-1.99004745483398, 0.99007225036621] };

class KFilter {
  constructor() {
    this.s = [0, 0, 0, 0];
  }
  process(x) {
    const s = this.s;
    // stage 1 (transposed direct form II)
    let y = S1.b[0] * x + s[0];
    s[0] = S1.b[1] * x - S1.a[0] * y + s[1];
    s[1] = S1.b[2] * x - S1.a[1] * y;
    // stage 2
    const x2 = y;
    y = S2.b[0] * x2 + s[2];
    s[2] = S2.b[1] * x2 - S2.a[0] * y + s[3];
    s[3] = S2.b[2] * x2 - S2.a[1] * y;
    return y;
  }
}

const SUB = SR / 10; // 100 ms

export class KMeter {
  constructor() {
    this.fl = new KFilter();
    this.fr = new KFilter();
    this.acc = 0;
    this.cnt = 0;
    /** mean square of the K-weighted signal, left + right, per 100 ms */
    this.sub = [];
    this.peak = 0;
  }
  push(L, R, n, i0 = 0) {
    let acc = this.acc;
    let cnt = this.cnt;
    for (let i = i0; i < i0 + n; i++) {
      const a = this.fl.process(L[i]);
      const b = this.fr.process(R[i]);
      acc += a * a + b * b;
      const p = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (p > this.peak) this.peak = p;
      if (++cnt === SUB) {
        this.sub.push(acc / SUB);
        acc = 0;
        cnt = 0;
      }
    }
    this.acc = acc;
    this.cnt = cnt;
  }
  /** flush the last partial 100 ms (zero padded) */
  end() {
    if (this.cnt > 0) {
      this.sub.push(this.acc / SUB);
      this.acc = 0;
      this.cnt = 0;
    }
    return this;
  }
}

const lufs = (ms) => -0.691 + 10 * Math.log10(Math.max(ms, 1e-12));

/** gated integrated loudness over 100 ms sub-blocks [a, b) (400 ms windows stepping by 100 ms) */
export function integrated(sub, a = 0, b = sub.length) {
  const blocks = [];
  for (let j = a; j + 4 <= b; j++) blocks.push((sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / 4);
  const abs = blocks.filter((e) => lufs(e) > -70);
  if (!abs.length) return -Infinity;
  const mean = abs.reduce((s, e) => s + e, 0) / abs.length;
  const thr = lufs(mean) - 10;
  const rel = abs.filter((e) => lufs(e) > thr);
  if (!rel.length) return -Infinity;
  return lufs(rel.reduce((s, e) => s + e, 0) / rel.length);
}

/** loudest 3 s (short-term) over a range, and loudest 400 ms (momentary), both ungated */
export function maxShortTerm(sub, a = 0, b = sub.length) {
  let st = -Infinity;
  let mo = -Infinity;
  for (let j = a; j + 4 <= b; j++) mo = Math.max(mo, lufs((sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / 4));
  const w = Math.min(30, b - a);
  if (w >= 10) {
    let s = 0;
    for (let j = a; j < a + w; j++) s += sub[j];
    st = lufs(s / w);
    for (let j = a + w; j < b; j++) {
      s += sub[j] - sub[j - w];
      st = Math.max(st, lufs(s / w));
    }
  }
  return { shortTerm: st, momentary: mo };
}

/* ------------------------------------------------------------ FFT and spectra */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Welch power spectrum accumulator for a mono signal (Hann window, 50 % overlap) */
export class Welch {
  constructor(n = 4096) {
    this.n = n;
    this.win = new Float64Array(n);
    for (let i = 0; i < n; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    this.winPow = this.win.reduce((s, w) => s + w * w, 0);
    this.buf = new Float64Array(n);
    this.fill = 0;
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.psd = new Float64Array(n / 2 + 1);
    this.frames = 0;
  }
  push(x, n, i0 = 0) {
    const N = this.n;
    for (let i = i0; i < i0 + n; i++) {
      this.buf[this.fill++] = x[i];
      if (this.fill === N) {
        for (let k = 0; k < N; k++) {
          this.re[k] = this.buf[k] * this.win[k];
          this.im[k] = 0;
        }
        fft(this.re, this.im);
        for (let k = 0; k <= N / 2; k++) this.psd[k] += this.re[k] * this.re[k] + this.im[k] * this.im[k];
        this.frames++;
        this.buf.copyWithin(0, N / 2);
        this.fill = N / 2;
      }
    }
  }
  /** power (linear, per sample squared) in [f0, f1) Hz */
  band(f0, f1) {
    if (!this.frames) return 0;
    const df = SR / this.n;
    let s = 0;
    for (let k = Math.max(1, Math.ceil(f0 / df)); k < this.n / 2 && k * df < f1; k++) s += this.psd[k] * (k === 0 || k === this.n / 2 ? 1 : 2);
    return s / (this.frames * this.winPow * this.n) * 1; // mean square contribution of the band
  }
}

export const dbPower = (x) => 10 * Math.log10(Math.max(x, 1e-20));

/** octave band table (63 Hz .. 16 kHz) in dB relative to the full-band power */
export function octaveBands(w) {
  const centres = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const total = w.band(20, SR / 2);
  return centres.map((c) => ({ fc: c, db: dbPower(w.band(c / Math.SQRT2, c * Math.SQRT2) / total) }));
}
