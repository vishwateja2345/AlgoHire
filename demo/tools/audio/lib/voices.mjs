/* The instruments of the music bed. Each voice renders itself into a stereo bus block: run(L, R, i0, i1) adds samples i0..i1 of the current block
   and returns true when it has died away. All randomness comes from the seed in the event, so a note sounds the same every time. */
import { SR, TWO_PI, sinT, blepSaw, tauCoef, clamp, panGains, Svf } from './dsp.mjs';
import { Noise } from './rng.mjs';

const INV_2PI = 1 / TWO_PI;
const FLOOR = 1e-4;

/** soft FM electric piano: a warm "tonebar" (index decays from bright to mellow) plus a very short tine ping. dur = key held, seconds. */
export class EPiano {
  constructor(ev) {
    const f = ev.f;
    const vel = ev.vel;
    const bright = ev.bright ?? 0.5;
    this.inc = f / SR;
    this.ph = 0;
    this.k = 0;
    this.amp = (ev.amp ?? 0.3) * vel;
    this.I0 = 0.5 + 2.0 * bright * (0.4 + 0.6 * vel);
    this.I1 = 0.12 + 0.2 * bright;
    this.ie = 1;
    this.iDec = tauCoef(0.16 + 0.12 * (1 - bright));
    this.env = 1;
    this.dec = tauCoef(ev.tau ?? clamp(2.0 * Math.pow(261.6 / f, 0.55), 0.45, 3.0));
    this.rel = 1;
    this.relDec = tauCoef(ev.rel ?? 0.18);
    this.offAt = Math.max(1, Math.round(ev.dur * SR));
    this.att = Math.round(0.005 * SR);
    this.tine = 0.07 * (0.3 + 0.7 * vel) * bright;
    this.te = 1;
    this.tDec = tauCoef(0.028);
    this.tr = f < 330 ? 5 : 3;
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { ph, k, env, rel, ie, te } = this;
    const { inc, amp, I0, I1, iDec, dec, relDec, offAt, att, tine, tDec, tr, gL, gR } = this;
    for (let i = i0; i < i1; i++) {
      const idx = I1 + I0 * ie;
      const body = sinT(ph + idx * sinT(ph) * INV_2PI);
      let s = body * 0.85;
      if (te > 0.01) s += sinT(ph * tr) * tine * te;
      const a = (k < att ? k / att : 1) * env * rel * amp;
      const o = s * a;
      L[i] += o * gL;
      R[i] += o * gR;
      ph += inc;
      if (ph >= 1) ph -= 1;
      env *= dec;
      ie *= iDec;
      te *= tDec;
      k++;
      if (k >= offAt) rel *= relDec;
      if (env * rel < FLOOR) {
        this.done = true;
        break;
      }
    }
    this.ph = ph;
    this.k = k;
    this.env = env;
    this.rel = rel;
    this.ie = ie;
    this.te = te;
    return this.done === true;
  }
}

/** three detuned band-limited saws per note, slow raised-cosine attack, exponential release; the pad bus is filtered and chorused afterwards */
export class Pad {
  constructor(ev) {
    const f = ev.f;
    const n = new Noise(ev.seed);
    this.inc = [f * 0.9948, f, f * 1.0052].map((x) => x / SR);
    this.ph = [(n.next() + 1) / 2, (n.next() + 1) / 2, (n.next() + 1) / 2];
    this.sub = ev.sub ? 1 : 0;
    this.subInc = f / 2 / SR;
    this.subPh = 0;
    this.k = 0;
    this.att = Math.max(16, Math.round((ev.att ?? 0.6) * SR));
    this.rel = 1;
    this.relDec = tauCoef((ev.rel ?? 0.6) / 4.6);
    this.offAt = Math.max(1, Math.round(ev.dur * SR));
    this.amp = (ev.amp ?? 0.3) * ev.vel;
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { k, rel, subPh } = this;
    const { inc, ph, att, relDec, offAt, amp, gL, gR, sub, subInc } = this;
    let [p0, p1, p2] = ph;
    const [d0, d1, d2] = inc;
    for (let i = i0; i < i1; i++) {
      const s0 = blepSaw(p0, d0);
      const s1 = blepSaw(p1, d1);
      const s2 = blepSaw(p2, d2);
      let l = s0 * 0.5 + s1 * 0.33 + s2 * 0.17;
      let r = s0 * 0.17 + s1 * 0.33 + s2 * 0.5;
      if (sub) {
        const b = sinT(subPh) * 0.55;
        l += b;
        r += b;
        subPh += subInc;
        if (subPh >= 1) subPh -= 1;
      }
      const e = (k < att ? 0.5 - 0.5 * sinT(0.25 + (k / att) * 0.5) : 1) * rel * amp;
      L[i] += l * e * gL;
      R[i] += r * e * gR;
      p0 += d0;
      if (p0 >= 1) p0 -= 1;
      p1 += d1;
      if (p1 >= 1) p1 -= 1;
      p2 += d2;
      if (p2 >= 1) p2 -= 1;
      k++;
      if (k >= offAt) {
        rel *= relDec;
        if (rel < FLOOR) {
          this.done = true;
          break;
        }
      }
    }
    this.k = k;
    this.rel = rel;
    this.subPh = subPh;
    ph[0] = p0;
    ph[1] = p1;
    ph[2] = p2;
    return this.done === true;
  }
}

/** round plucked bass: a sine with a little second and third harmonic that fades quickly, and a tiny pitch settle at the start */
export class Bass {
  constructor(ev) {
    this.inc = ev.f / SR;
    this.ph = 0;
    this.k = 0;
    this.att = Math.round(0.007 * SR);
    this.env = 1;
    this.dec = tauCoef(ev.tau ?? 1.0);
    this.rel = 1;
    this.relDec = tauCoef(ev.rel ?? 0.14);
    this.offAt = Math.max(1, Math.round(ev.dur * SR));
    this.amp = (ev.amp ?? 0.16) * ev.vel;
    this.h2 = ev.h2 ?? 0.32;
    this.h3 = ev.h3 ?? 0.1;
    this.be = 1;
    this.beDec = tauCoef(0.3);
    this.pd = 1;
    this.pdDec = tauCoef(0.02);
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { ph, k, env, rel, be, pd } = this;
    const { inc, att, dec, relDec, offAt, amp, h2, h3, beDec, pdDec, gL, gR } = this;
    for (let i = i0; i < i1; i++) {
      const s = sinT(ph) + be * (h2 * sinT(ph * 2) + h3 * sinT(ph * 3));
      const o = s * (k < att ? k / att : 1) * env * rel * amp;
      L[i] += o * gL;
      R[i] += o * gR;
      ph += inc * (1 + 0.018 * pd);
      if (ph >= 1) ph -= 1;
      env *= dec;
      be *= beDec;
      pd *= pdDec;
      k++;
      if (k >= offAt) rel *= relDec;
      if (env * rel < FLOOR) {
        this.done = true;
        break;
      }
    }
    this.ph = ph;
    this.k = k;
    this.env = env;
    this.rel = rel;
    this.be = be;
    this.pd = pd;
    return this.done === true;
  }
}

/** a long sustained low sine with a soft upper harmonic (the pedal of the tense sections) */
export class Drone {
  constructor(ev) {
    this.inc = ev.f / SR;
    this.ph = 0;
    this.k = 0;
    this.att = Math.round((ev.att ?? 2) * SR);
    this.rel = 1;
    this.relDec = tauCoef((ev.rel ?? 2) / 4.6);
    this.offAt = Math.max(1, Math.round(ev.dur * SR));
    this.amp = (ev.amp ?? 0.3) * ev.vel;
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { ph, k, rel } = this;
    const { inc, att, relDec, offAt, amp, gL, gR } = this;
    for (let i = i0; i < i1; i++) {
      const s = sinT(ph) + 0.55 * sinT(ph * 2) + 0.25 * sinT(ph * 3);
      const e = (k < att ? 0.5 - 0.5 * sinT(0.25 + (k / att) * 0.5) : 1) * rel * amp;
      L[i] += s * e * gL;
      R[i] += s * e * gR;
      ph += inc;
      if (ph >= 1) ph -= 1;
      k++;
      if (k >= offAt) {
        rel *= relDec;
        if (rel < FLOOR) {
          this.done = true;
          break;
        }
      }
    }
    this.ph = ph;
    this.k = k;
    this.rel = rel;
    return this.done === true;
  }
}

/** soft kick: a sine falling from ~110 to ~46 Hz with a short decay (felt more than heard) */
export class Kick {
  constructor(ev) {
    this.ph = 0;
    this.k = 0;
    this.f = 1;
    this.fDec = tauCoef(0.03);
    this.env = 1;
    this.dec = tauCoef(ev.tau ?? 0.11);
    this.amp = (ev.amp ?? 0.3) * ev.vel;
    this.base = ev.kf ?? 46;
    this.n = new Noise(ev.seed);
    this.lp = 0;
    [this.gL, this.gR] = panGains(0);
  }
  run(L, R, i0, i1) {
    let { ph, k, f, env, lp } = this;
    const { fDec, dec, amp, base, gL, gR, n } = this;
    for (let i = i0; i < i1; i++) {
      const fr = base + 70 * f;
      const s = sinT(ph) * (1 - Math.exp(-k / (0.0008 * SR)));
      lp += (n.next() - lp) * 0.18;
      const click = k < 144 ? lp * (1 - k / 144) * 0.16 : 0;
      const o = (s + click) * env * amp;
      L[i] += o * gL;
      R[i] += o * gR;
      ph += fr / SR;
      if (ph >= 1) ph -= 1;
      f *= fDec;
      env *= dec;
      k++;
      if (env < FLOOR) {
        this.done = true;
        break;
      }
    }
    this.ph = ph;
    this.k = k;
    this.f = f;
    this.env = env;
    this.lp = lp;
    return this.done === true;
  }
}

/** shaker or closed hat: band-limited noise (about 4.8 to 9.5 kHz) with a short envelope; stays out of the voice band */
export class Hat {
  constructor(ev) {
    this.n = new Noise(ev.seed);
    this.k = 0;
    this.att = Math.max(1, Math.round((ev.att ?? 0.0008) * SR));
    this.env = 1;
    this.dec = tauCoef(ev.tau ?? 0.03);
    this.amp = (ev.amp ?? 1.0) * ev.vel;
    this.hk = 1 - Math.exp((-TWO_PI * (ev.hp ?? 4800)) / SR);
    this.lk = 1 - Math.exp((-TWO_PI * (ev.lp ?? 9500)) / SR);
    this.s1 = 0;
    this.s2 = 0;
    this.s3 = 0;
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { k, env, s1, s2, s3 } = this;
    const { n, att, dec, amp, hk, lk, gL, gR } = this;
    for (let i = i0; i < i1; i++) {
      const x = n.next();
      s1 += (x - s1) * hk;
      const h1 = x - s1;
      s2 += (h1 - s2) * hk;
      const h2 = h1 - s2;
      s3 += (h2 - s3) * lk;
      const o = s3 * (k < att ? k / att : 1) * env * amp;
      L[i] += o * gL;
      R[i] += o * gR;
      env *= dec;
      k++;
      if (env < 2e-3) {
        this.done = true;
        break;
      }
    }
    this.k = k;
    this.env = env;
    this.s1 = s1;
    this.s2 = s2;
    this.s3 = s3;
    return this.done === true;
  }
}

/** soft mallet: two-operator FM with a quickly fading index (kalimba / marimba like), the lead voice for motifs */
export class Pluck {
  constructor(ev) {
    this.inc = ev.f / SR;
    this.ph = 0;
    this.k = 0;
    this.amp = (ev.amp ?? 0.34) * ev.vel;
    this.I0 = ev.I0 ?? 0.5 + 1.3 * ev.vel;
    this.ie = 1;
    this.iDec = tauCoef(0.05);
    this.ratio = ev.ratio ?? 3;
    this.env = 1;
    this.dec = tauCoef(ev.tau ?? 0.42);
    this.rel = 1;
    this.relDec = tauCoef(ev.rel ?? 0.12);
    this.offAt = Math.max(1, Math.round(ev.dur * SR));
    this.att = Math.round(0.002 * SR);
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { ph, k, env, rel, ie } = this;
    const { inc, amp, I0, iDec, ratio, dec, relDec, offAt, att, gL, gR } = this;
    for (let i = i0; i < i1; i++) {
      const s = sinT(ph + I0 * ie * sinT(ph * ratio) * INV_2PI);
      const o = s * (k < att ? k / att : 1) * env * rel * amp;
      L[i] += o * gL;
      R[i] += o * gR;
      ph += inc;
      if (ph >= 1) ph -= 1;
      env *= dec;
      ie *= iDec;
      k++;
      if (k >= offAt) rel *= relDec;
      if (env * rel < FLOOR) {
        this.done = true;
        break;
      }
    }
    this.ph = ph;
    this.k = k;
    this.env = env;
    this.rel = rel;
    this.ie = ie;
    return this.done === true;
  }
}

/** glass bell: a pure tone with an octave and a twelfth that die away faster (a music-box sparkle, always in tune) */
export class Bell {
  constructor(ev) {
    this.inc = ev.f / SR;
    this.ph = 0;
    this.k = 0;
    this.amp = (ev.amp ?? 0.22) * ev.vel;
    const tau = ev.tau ?? 1.1;
    this.d1 = tauCoef(tau);
    this.d2 = tauCoef(tau * 0.45);
    this.d3 = tauCoef(tau * 0.2);
    this.e1 = this.e2 = this.e3 = 1;
    this.att = Math.round(0.003 * SR);
    [this.gL, this.gR] = panGains(ev.pan ?? 0);
  }
  run(L, R, i0, i1) {
    let { ph, k, e1, e2, e3 } = this;
    const { inc, amp, d1, d2, d3, att, gL, gR } = this;
    for (let i = i0; i < i1; i++) {
      const s = sinT(ph) * e1 + 0.3 * sinT(ph * 2) * e2 + 0.12 * sinT(ph * 3) * e3;
      const o = s * (k < att ? k / att : 1) * amp;
      L[i] += o * gL;
      R[i] += o * gR;
      ph += inc;
      if (ph >= 1) ph -= 1;
      e1 *= d1;
      e2 *= d2;
      e3 *= d3;
      k++;
      if (e1 < FLOOR) {
        this.done = true;
        break;
      }
    }
    this.ph = ph;
    this.k = k;
    this.e1 = e1;
    this.e2 = e2;
    this.e3 = e3;
    return this.done === true;
  }
}

/** a band-passed noise sweep (the music's own risers): centre frequency glides f0 -> f1 over dur, level rises with the given power, then a short fade */
export class Sweep {
  constructor(ev) {
    this.nL = new Noise(ev.seed);
    this.nR = new Noise(ev.seed ^ 0x5bd1e995);
    this.fL = new Svf();
    this.fR = new Svf();
    this.n = Math.max(1, Math.round(ev.dur * SR));
    this.k = 0;
    this.f0 = ev.f0 ?? 500;
    this.f1 = ev.f1 ?? 6000;
    this.pow = ev.pow ?? 2.2;
    this.q = ev.q ?? 1.2;
    this.amp = (ev.amp ?? 0.2) * ev.vel;
    this.fade = Math.round(0.03 * SR);
  }
  run(L, R, i0, i1) {
    let { k } = this;
    const { n, f0, f1, pow, q, amp, fade, nL, nR, fL, fR } = this;
    const ratio = f1 / f0;
    for (let i = i0; i < i1; i++) {
      const x = k / n;
      const fc = f0 * Math.pow(ratio, x);
      const a = Math.pow(x, pow) * (n - k < fade ? (n - k) / fade : 1) * amp;
      L[i] += fL.process(nL.next(), fc, q) * a;
      R[i] += fR.process(nR.next(), fc, q) * a;
      k++;
      if (k >= n) {
        this.done = true;
        break;
      }
    }
    this.k = k;
    return this.done === true;
  }
}

export const INSTRUMENTS = { epiano: EPiano, pad: Pad, bass: Bass, drone: Drone, kick: Kick, hat: Hat, pluck: Pluck, bell: Bell, sweep: Sweep };
/** which bus each instrument plays into */
export const BUS_OF = { epiano: 'keys', pad: 'pad', bass: 'bass', drone: 'bass', kick: 'perc', hat: 'perc', pluck: 'lead', bell: 'lead', sweep: 'fx' };
