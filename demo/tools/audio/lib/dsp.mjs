/* DSP building blocks for the audio builder: pure JS, no dependencies, deterministic.
   Everything runs at SR = 48 kHz. Filters keep Float64 state; buffers are Float32Array. */

export const SR = 48000;
export const TWO_PI = Math.PI * 2;

export const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
export const dbToLin = (db) => Math.pow(10, db / 20);
export const linToDb = (x) => 20 * Math.log10(Math.max(x, 1e-12));
export const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
/** one-pole smoothing coefficient for a time constant in seconds */
export const tauCoef = (tau) => Math.exp(-1 / (Math.max(tau, 1e-5) * SR));

/* ------------------------------------------------------------ sine table (phase in turns) */
const TBL = 4096;
const SINE = new Float32Array(TBL + 2);
for (let i = 0; i < TBL + 2; i++) SINE[i] = Math.sin((i / TBL) * TWO_PI);
/** sin(2 pi p), p in turns, any real number */
export function sinT(p) {
  p -= Math.floor(p);
  const x = p * TBL;
  const i = x | 0;
  const f = x - i;
  return SINE[i] + (SINE[i + 1] - SINE[i]) * f;
}

/** band-limited sawtooth sample (PolyBLEP) for phase ph in [0,1) and phase step dt */
export function blepSaw(ph, dt) {
  let v = 2 * ph - 1;
  if (ph < dt) {
    const t = ph / dt;
    v -= t + t - t * t - 1;
  } else if (ph > 1 - dt) {
    const t = (ph - 1) / dt;
    v -= t * t + t + t + 1;
  }
  return v;
}

/* ------------------------------------------------------------ biquad (RBJ cookbook), transposed direct form II */
export class Biquad {
  constructor() {
    this.b0 = 1;
    this.b1 = 0;
    this.b2 = 0;
    this.a1 = 0;
    this.a2 = 0;
    this.z1 = 0;
    this.z2 = 0;
  }
  set(b0, b1, b2, a0, a1, a2) {
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
    return this;
  }
  lowpass(fc, q = 0.7071) {
    const w = (TWO_PI * Math.min(fc, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    return this.set((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al);
  }
  highpass(fc, q = 0.7071) {
    const w = (TWO_PI * Math.min(fc, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    return this.set((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
  }
  bandpass(fc, q = 1) {
    const w = (TWO_PI * Math.min(fc, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    return this.set(al, 0, -al, 1 + al, -2 * c, 1 - al);
  }
  peaking(fc, q, gainDb) {
    const A = Math.pow(10, gainDb / 40);
    const w = (TWO_PI * Math.min(fc, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    return this.set(1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A);
  }
  highshelf(fc, gainDb, slope = 1) {
    const A = Math.pow(10, gainDb / 40);
    const w = (TWO_PI * Math.min(fc, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = (Math.sin(w) / 2) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
    const k = 2 * Math.sqrt(A) * al;
    return this.set(A * (A + 1 + (A - 1) * c + k), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - k), A + 1 - (A - 1) * c + k, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - k);
  }
  lowshelf(fc, gainDb, slope = 1) {
    const A = Math.pow(10, gainDb / 40);
    const w = (TWO_PI * Math.min(fc, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = (Math.sin(w) / 2) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
    const k = 2 * Math.sqrt(A) * al;
    return this.set(A * (A + 1 - (A - 1) * c + k), 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - k), A + 1 + (A - 1) * c + k, -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - k);
  }
  process(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
  /** filters buf[i0..i1) in place */
  run(buf, i0 = 0, i1 = buf.length) {
    let { b0, b1, b2, a1, a2, z1, z2 } = this;
    for (let i = i0; i < i1; i++) {
      const x = buf[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      buf[i] = y;
    }
    this.z1 = z1;
    this.z2 = z2;
    return buf;
  }
  reset() {
    this.z1 = this.z2 = 0;
  }
}

/** a cascade of biquads of one kind (steeper skirts): lowpass24 = two 12 dB/oct sections with Butterworth-ish Qs */
export class Cascade {
  constructor(n) {
    this.s = Array.from({ length: n }, () => new Biquad());
  }
  lowpass(fc, q1 = 0.5412, q2 = 1.3066) {
    this.s[0].lowpass(fc, q1);
    if (this.s[1]) this.s[1].lowpass(fc, q2);
    return this;
  }
  highpass(fc, q1 = 0.5412, q2 = 1.3066) {
    this.s[0].highpass(fc, q1);
    if (this.s[1]) this.s[1].highpass(fc, q2);
    return this;
  }
  process(x) {
    for (const b of this.s) x = b.process(x);
    return x;
  }
  run(buf, i0 = 0, i1 = buf.length) {
    for (const b of this.s) b.run(buf, i0, i1);
    return buf;
  }
}

/** one-pole low-pass on a signal; k = 1 - exp(-2 pi fc / SR) */
export class OnePole {
  constructor(fc = 1000) {
    this.y = 0;
    this.setFreq(fc);
  }
  setFreq(fc) {
    this.k = 1 - Math.exp((-TWO_PI * fc) / SR);
    return this;
  }
  process(x) {
    this.y += (x - this.y) * this.k;
    return this.y;
  }
}

/** zero-delay-feedback state-variable filter (Simper); cheap to retune every sample, stable for fc up to ~ SR/3 */
export class Svf {
  constructor() {
    this.ic1 = 0;
    this.ic2 = 0;
    this.lp = 0;
    this.bp = 0;
    this.hp = 0;
  }
  /** process one sample; q is the resonance (0.5 = flat, bigger = narrower) */
  process(x, fc, q) {
    const g = Math.tan((Math.PI * Math.min(fc, SR * 0.45)) / SR);
    const k = 1 / q;
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = x - this.ic2;
    const v1 = a1 * this.ic1 + a2 * v3;
    const v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    this.lp = v2;
    this.bp = v1;
    this.hp = x - k * v1 - v2;
    return v1;
  }
}

/* ------------------------------------------------------------ delay line with linear interpolation */
export class DelayLine {
  constructor(maxSamples) {
    this.size = 1;
    while (this.size < maxSamples + 4) this.size <<= 1;
    this.mask = this.size - 1;
    this.buf = new Float32Array(this.size);
    this.w = 0;
  }
  write(x) {
    this.buf[this.w] = x;
    this.w = (this.w + 1) & this.mask;
  }
  /** value written `d` samples ago (d >= 1, fractional ok) */
  read(d) {
    const di = d | 0;
    const f = d - di;
    const i0 = (this.w - di) & this.mask;
    const i1 = (i0 - 1) & this.mask;
    return this.buf[i0] + (this.buf[i1] - this.buf[i0]) * f;
  }
  readInt(d) {
    return this.buf[(this.w - d) & this.mask];
  }
}

class Allpass {
  constructor(len, g) {
    this.d = new DelayLine(len);
    this.len = len;
    this.g = g;
  }
  process(x) {
    const z = this.d.readInt(this.len);
    const v = x - this.g * z;
    this.d.write(v);
    return z + this.g * v;
  }
}

/* ------------------------------------------------------------ stereo chorus (two slow modulated taps per side) */
export class Chorus {
  constructor({ base = 0.019, depth = 0.0035, rates = [0.21, 0.157, 0.18, 0.131], mix = 0.5, phase = 0 } = {}) {
    this.dl = [new DelayLine(Math.ceil(SR * 0.06)), new DelayLine(Math.ceil(SR * 0.06))];
    this.base = base * SR;
    this.depth = depth * SR;
    this.inc = rates.map((r) => r / SR);
    this.ph = [phase, phase + 0.25, phase + 0.5, phase + 0.75].map((p) => p % 1);
    this.mix = mix;
  }
  /** in-place on a stereo pair of Float32Array blocks */
  run(L, R, i0, i1) {
    const [dl, dr] = this.dl;
    const { base, depth, inc, mix } = this;
    const ph = this.ph;
    for (let i = i0; i < i1; i++) {
      const xl = L[i];
      const xr = R[i];
      dl.write(xl);
      dr.write(xr);
      const a = dl.read(base + depth * sinT(ph[0]));
      const b = dr.read(base * 1.27 + depth * 1.2 * sinT(ph[1]));
      const c = dl.read(base * 1.27 + depth * 1.2 * sinT(ph[2]));
      const d = dr.read(base + depth * sinT(ph[3]));
      for (let k = 0; k < 4; k++) {
        ph[k] += inc[k];
        if (ph[k] >= 1) ph[k] -= 1;
      }
      L[i] = xl * (1 - mix) + (a * 0.65 + b * 0.35) * mix;
      R[i] = xr * (1 - mix) + (d * 0.65 + c * 0.35) * mix;
    }
  }
}

/* ------------------------------------------------------------ feedback delay network reverb (8 lines, Hadamard mix, damped, slowly modulated) */
const FDN_LEN = [1117, 1319, 1523, 1721, 1949, 2179, 2399, 2647];
export class Reverb {
  /** rt60 seconds; size scales the delay lengths (1 = a medium hall, 0.3 = a small room); damp 0..1 darkens the tail; predelay in seconds */
  constructor({ rt60 = 2, size = 1, damp = 0.4, predelay = 0.02, wetHp = 160, wetLp = 6500, mod = 0.6 } = {}) {
    this.n = 8;
    this.len = FDN_LEN.map((l) => Math.max(23, Math.round(l * size)));
    this.lines = this.len.map((l) => new DelayLine(l + 64));
    this.g = this.len.map((l) => Math.pow(10, (-3 * l) / (Math.max(rt60, 0.05) * SR)));
    this.lp = new Float64Array(8);
    this.dampK = 1 - damp * 0.8;
    this.pre = new DelayLine(Math.ceil(SR * Math.max(predelay, 0.001)) + 4);
    this.preN = Math.max(1, Math.round(SR * predelay));
    this.ap = [new Allpass(142, 0.62), new Allpass(107, 0.62), new Allpass(379, 0.55), new Allpass(277, 0.55)];
    this.modDepth = mod * (size < 0.6 ? 2 : 6);
    this.modInc = [0.11, 0.17, 0.23, 0.29, 0.13, 0.19, 0.31, 0.37].map((r) => r / SR);
    this.modPh = [0, 0.31, 0.57, 0.83, 0.12, 0.45, 0.68, 0.94];
    this.hpL = new OnePole(wetHp);
    this.hpR = new OnePole(wetHp);
    this.lpL = [new OnePole(wetLp), new OnePole(wetLp)];
    this.lpR = [new OnePole(wetLp), new OnePole(wetLp)];
    this.tmp = new Float64Array(8);
  }
  /** mono send in, stereo wet out (overwrites wetL/wetR[i0..i1)) */
  run(send, wetL, wetR, i0, i1) {
    const { lines, g, lp, dampK, tmp, ap, modDepth, modInc, modPh, len } = this;
    for (let i = i0; i < i1; i++) {
      this.pre.write(send[i]);
      let x = this.pre.readInt(this.preN);
      for (let k = 0; k < 4; k++) x = ap[k].process(x);
      for (let k = 0; k < 8; k++) {
        const d = len[k] + modDepth * sinT(modPh[k]);
        modPh[k] += modInc[k];
        if (modPh[k] >= 1) modPh[k] -= 1;
        const o = lines[k].read(d);
        lp[k] += (o - lp[k]) * dampK;
        tmp[k] = lp[k] * g[k];
      }
      // Walsh-Hadamard mix (energy preserving)
      for (let h = 1; h < 8; h <<= 1) {
        for (let a = 0; a < 8; a += h << 1) {
          for (let b = a; b < a + h; b++) {
            const u = tmp[b];
            const v = tmp[b + h];
            tmp[b] = u + v;
            tmp[b + h] = u - v;
          }
        }
      }
      const inj = x * 0.5;
      for (let k = 0; k < 8; k++) lines[k].write(tmp[k] * 0.35355339 + (k & 1 ? -inj : inj));
      // taps: decorrelated left and right
      const l = lp[0] - lp[1] + lp[2] - lp[3] + lp[4] - lp[5] + lp[6] - lp[7];
      const r = lp[0] + lp[1] - lp[2] - lp[3] + lp[4] + lp[5] - lp[6] - lp[7];
      let wl = l * 0.3;
      let wr = r * 0.3;
      wl -= this.hpL.process(wl);
      wr -= this.hpR.process(wr);
      wl = this.lpL[1].process(this.lpL[0].process(wl));
      wr = this.lpR[1].process(this.lpR[0].process(wr));
      wetL[i] = wl;
      wetR[i] = wr;
    }
  }
}

/* ------------------------------------------------------------ gain stage helpers */
/** transparent below 0.8, smoothly saturating to 1: a safety net, not a sound */
export function softClip(x) {
  const a = x < 0 ? -x : x;
  if (a <= 0.8) return x;
  const y = 0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2);
  return x < 0 ? -y : y;
}

/** equal-power pan gains for pan in [-1, 1] */
export function panGains(pan) {
  const th = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  return [Math.cos(th), Math.sin(th)];
}

/** raised-cosine fade value for x in [0,1] (0 -> 0, 1 -> 1) */
export const cosFade = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * x));
