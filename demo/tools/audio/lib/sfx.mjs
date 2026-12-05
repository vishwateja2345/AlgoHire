/* The sound effects: twenty kinds, each a small synthesis recipe (sines, FM bells, filtered noise, short rooms). Nothing is sampled.
   A cue is rendered alone into its own buffer: mono "core" (panned with the equal-power law) plus an optional stereo room, peak-calibrated per kind
   (worst case over pan = -1, 0, +1) and then scaled by the cue's gain. Seeds come from the kind and the cue time, so two ticks differ a little
   and the same cue is the same every build. Pitched kinds use notes of the key (D major pentatonic). */
import { Biquad, Cascade, Reverb, SR, Svf, clamp, dbToLin, linToDb, midiToHz, smoothstep } from './dsp.mjs';
import { Noise, hash32, rng } from './rng.mjs';

const TAU = Math.PI * 2;
const sec = (s) => Math.max(1, Math.round(s * SR));

/** the contract: name -> { what it is, when to use it, calibrated peak at gain 1 (dBFS, worst-case pan) }. Peaks stay at or under -10 dBFS. */
export const KINDS = {
  tick: { peakDb: -21, what: 'a tiny soft tick (30 ms)', use: 'a number stepping, a list item appearing' },
  count: { peakDb: -19, what: 'a quick roll of ten ticks rising over 0.5 s', use: 'a counter running up (cue at its start)' },
  click: { peakDb: -19, what: 'a soft mouse click', use: 'a click on the footage' },
  key: { peakDb: -20, what: 'a soft keystroke', use: 'typing' },
  pop: { peakDb: -17, what: 'a soft pop (80 ms)', use: 'a label or tag appearing' },
  blip: { peakDb: -17, what: 'a tiny pitched data blip', use: 'a packet or message arriving' },
  whoosh: { peakDb: -14, what: 'a 0.34 s air sweep; dir lr | rl | up | down', use: 'a slide, a camera move, a hand-off' },
  paper: { peakDb: -17, what: 'a paper slide (0.28 s)', use: 'a sheet or document moving' },
  thud: { peakDb: -12, what: 'a soft low impact (0.35 s)', use: 'something heavy landing' },
  stamp: { peakDb: -12, what: 'a firm, dull thunk with a paper rustle (0.3 s)', use: 'kit.stamp landing (cue at its t)' },
  lock: { peakDb: -15, what: 'a latch click (0.2 s)', use: 'sealing, locking' },
  seal: { peakDb: -15, what: 'a seal opening: a crack and a soft shimmer (0.7 s)', use: 'the result seal breaking' },
  scan: { peakDb: -21, what: 'a two-tone scanner beep (0.2 s)', use: 'a QR code read' },
  ding: { peakDb: -20, what: 'one soft bell (0.6 s)', use: 'one check-mark' },
  chime: { peakDb: -19, what: 'a gentle rising two-note (0.9 s)', use: 'a whole thing succeeding' },
  deny: { peakDb: -16, what: 'a short low buzz (0.28 s)', use: 'a refusal, a rejected card' },
  kill: { peakDb: -12, what: 'a low drop and a noise burst (0.5 s)', use: 'the worker being killed' },
  restart: { peakDb: -17, what: 'a small rising blip (0.3 s)', use: 'the worker coming back' },
  riser: { peakDb: -15, what: 'a rising swell (0.25 to 8 s, dur seconds, default 1.5); t is its climax', use: 'leading into a verdict, a reveal, a scene' },
  hit: { peakDb: -11, what: 'a big impact with a low boom (0.8 s)', use: 'a title landing, a part of the film opening' },
};
export const KIND_LIST = Object.keys(KINDS);
export const DIRS = ['lr', 'rl', 'up', 'down'];

/* ------------------------------------------------------------ small helpers */
const noiseBuf = (n, seed) => {
  const nz = new Noise(seed);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = nz.next();
  return b;
};
const filt = (x, biq) => {
  biq.run(x);
  return x;
};
const mix = (dst, src, at = 0, g = 1) => {
  for (let i = 0; i < src.length && at + i < dst.length; i++) if (at + i >= 0) dst[at + i] += src[i] * g;
};
const expDecay = (t, tau) => Math.exp(-t / tau);
/** adds a decaying sine (with optional harmonics [amp, ...] for 2f, 3f, ...) starting at t0 seconds */
function addTone(buf, t0, f, amp, { att = 0.002, tau = 0.1, harm = [], rel = 0, dur = null, glide = 0, glideTau = 0.01 } = {}) {
  const i0 = Math.round(t0 * SR);
  const n = dur !== null ? sec(dur) : Math.min(buf.length - i0, sec(tau * 7));
  let ph = 0;
  for (let k = 0; k < n && i0 + k < buf.length; k++) {
    const t = k / SR;
    const fr = f * (1 + glide * Math.exp(-t / glideTau));
    ph += (TAU * fr) / SR;
    let s = Math.sin(ph);
    for (let h = 0; h < harm.length; h++) s += harm[h] * Math.sin(ph * (h + 2));
    let e = (t < att ? t / att : 1) * (tau > 0 ? Math.exp(-t / tau) : 1);
    if (rel > 0 && dur !== null && k > n - rel * SR) e *= Math.max(0, (n - k) / (rel * SR));
    buf[i0 + k] += s * amp * e;
  }
}
/** a short filtered-noise burst */
function addBurst(buf, t0, amp, { tau = 0.003, fc = 2500, q = 1, seed = 1, type = 'bp' } = {}) {
  const i0 = Math.round(t0 * SR);
  const n = Math.min(buf.length - i0, sec(tau * 8));
  if (n <= 0) return;
  const nz = new Noise(seed);
  const b = new Biquad();
  if (type === 'bp') b.bandpass(fc, q);
  else if (type === 'lp') b.lowpass(fc, q);
  else b.highpass(fc, q);
  for (let k = 0; k < n; k++) {
    const t = k / SR;
    buf[i0 + k] += b.process(nz.next()) * amp * Math.exp(-t / tau) * (k < 8 ? k / 8 : 1);
  }
}
/** a small stereo room for polish; returns { L, R } at `wet` level, length n + tail */
function room(core, { rt60 = 0.8, size = 0.5, wet = 0.25, pre = 0.006, damp = 0.5, tail = 0.4 } = {}) {
  const n = core.length + sec(tail);
  const send = new Float32Array(n);
  send.set(core);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  new Reverb({ rt60, size, damp, predelay: pre, wetHp: 200, wetLp: 6500, mod: 0.3 }).run(send, L, R, 0, n);
  for (let i = 0; i < n; i++) {
    L[i] *= wet * 3;
    R[i] *= wet * 3;
  }
  return { L, R };
}

/* ------------------------------------------------------------ the recipes: (rng, params) -> { core, amb?: {L, R}, pos? } */
const RECIPES = {
  tick(r) {
    const n = sec(0.045);
    const core = new Float32Array(n);
    const nz = new Noise(r.int(1, 1 << 30));
    const bp = new Biquad().bandpass(2600 * (1 + 0.08 * r.bi()), 1.1);
    const f1 = 1180 * (1 + 0.06 * r.bi());
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const a = i < 10 ? i / 10 : 1;
      core[i] = (bp.process(nz.next()) * expDecay(t, 0.0014) * 2.2 + Math.sin(TAU * f1 * t) * expDecay(t, 0.0065) * 0.8) * a;
    }
    return { core };
  },

  count(r) {
    const ladder = [74, 76, 79, 81, 86, 88, 91, 93, 98, 100];
    const core = new Float32Array(sec(0.62));
    ladder.forEach((m, k) => {
      const t0 = k * 0.05;
      const amp = 0.4 + 0.6 * Math.pow(k / 9, 0.8);
      addTone(core, t0, midiToHz(m) * (1 + 0.004 * r.bi()), amp, { att: 0.0008, tau: 0.011 });
      addBurst(core, t0, amp * 0.5, { tau: 0.0012, fc: 3200, q: 1, seed: r.int(1, 1 << 30) });
    });
    return { core };
  },

  click(r) {
    const core = new Float32Array(sec(0.12));
    const down = (t0, a) => {
      addBurst(core, t0, a * 1.6, { tau: 0.0028, fc: 2200 * (1 + 0.06 * r.bi()), q: 0.9, seed: r.int(1, 1 << 30) });
      addTone(core, t0, 1500 * (1 + 0.04 * r.bi()), a * 0.4, { att: 0.0006, tau: 0.006 });
      addTone(core, t0, 380, a * 0.55, { att: 0.0008, tau: 0.011 });
    };
    down(0, 1);
    down(0.066, 0.34);
    return { core };
  },

  key(r) {
    const core = new Float32Array(sec(0.075));
    addTone(core, 0, 190 * (1 + 0.08 * r.bi()), 0.9, { att: 0.0007, tau: 0.016 });
    addBurst(core, 0, 1.1, { tau: 0.005, fc: 1700, q: 0.7, seed: r.int(1, 1 << 30), type: 'lp' });
    addTone(core, 0, 2400 * (1 + 0.05 * r.bi()), 0.22, { att: 0.0004, tau: 0.0012 });
    return { core };
  },

  pop(r) {
    const n = sec(0.1);
    const core = new Float32Array(n);
    const f0 = 360 * (1 + 0.05 * r.bi());
    const f1 = f0 * 2.1;
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      ph += (TAU * (f0 + (f1 - f0) * (1 - Math.exp(-t / 0.012)))) / SR;
      const e = (1 - Math.exp(-t / 0.0015)) * Math.exp(-t / 0.022);
      core[i] = (Math.sin(ph) + 0.12 * Math.sin(2 * ph)) * e;
    }
    return { core };
  },

  blip(r) {
    // pitches are the notes the major key and its parallel minor share (D, E, G, A), so a blip never clashes with the tense section
    const m = r.pick([74, 76, 79, 81, 86, 88, 93]);
    const core = new Float32Array(sec(0.12));
    addTone(core, 0, midiToHz(m) * (1 + 0.002 * r.bi()), 1, { att: 0.0015, tau: 0.026, harm: [0.2], glide: 0.04, glideTau: 0.006 });
    return { core, amb: room(core, { rt60: 0.25, size: 0.35, wet: 0.1, tail: 0.05 }) };
  },

  whoosh(r, p) {
    const dir = DIRS.includes(p.dir) ? p.dir : 'lr';
    const dur = 0.34;
    const n = sec(dur + 0.04);
    const core = new Float32Array(n);
    const pos = dir === 'lr' || dir === 'rl' ? new Float32Array(n) : null;
    const nz = new Noise(r.int(1, 1 << 30));
    const f = new Svf();
    const hp = new Biquad().highpass(160, 0.7);
    const vert = dir === 'up' || dir === 'down';
    const lo = (vert ? 300 : 500) * (1 + 0.08 * r.bi());
    const hi = (vert ? 4800 : 3200) * (1 + 0.08 * r.bi());
    for (let i = 0; i < n; i++) {
      const x = i / (dur * SR);
      const xs = Math.min(1, x);
      const path = dir === 'down' ? 1 - Math.pow(xs, 0.8) : Math.pow(xs, 0.8);
      const fc = lo * Math.pow(hi / lo, path);
      const env = x <= 1 ? Math.pow(Math.sin(Math.PI * Math.pow(xs, 0.6)), 2) : 0;
      core[i] = hp.process(f.process(nz.next(), fc, 1.3)) * env;
      if (pos) pos[i] = (dir === 'lr' ? -1 : 1) * 0.85 * (1 - 2 * smoothstep(xs));
    }
    return { core, pos, amb: room(core, { rt60: 0.3, size: 0.4, wet: 0.07, tail: 0.05 }) };
  },

  paper(r) {
    const D = 0.28;
    const n = sec(D + 0.04);
    const core = new Float32Array(n);
    const nz = new Noise(r.int(1, 1 << 30));
    const bp = new Biquad().bandpass(4200 * (1 + 0.1 * r.bi()), 0.7);
    const hp = new Biquad().highpass(1500, 0.7);
    const flutter = new Noise(r.int(1, 1 << 30));
    let fl = 0.7;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      fl += (0.5 + 0.5 * flutter.next() - fl) * 0.004;
      const env = t < D ? Math.sin((Math.PI * t) / D) : 0;
      core[i] = hp.process(bp.process(nz.next())) * env * (0.5 + 0.7 * fl);
    }
    const m = r.int(7, 12);
    for (let j = 0; j < m; j++) {
      const t0 = r.range(0.015, D - 0.03);
      const env = Math.sin((Math.PI * t0) / D);
      addBurst(core, t0, r.range(0.5, 1.4) * (0.4 + env), { tau: 0.0014, fc: r.range(3000, 6000), q: 1, seed: r.int(1, 1 << 30) });
    }
    return { core };
  },

  thud(r) {
    const n = sec(0.4);
    const core = new Float32Array(n);
    let ph = 0;
    const nz = new Noise(r.int(1, 1 << 30));
    const lp = new Biquad().lowpass(350, 0.7);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      ph += (TAU * (52 + 50 * Math.exp(-t / 0.04))) / SR;
      const e = (1 - Math.exp(-t / 0.002)) * Math.exp(-t / 0.085);
      core[i] = Math.sin(ph) * e + 0.25 * Math.sin(2 * ph) * Math.exp(-t / 0.035) + lp.process(nz.next()) * Math.exp(-t / 0.01) * 0.9;
    }
    return { core, amb: room(core, { rt60: 0.3, size: 0.45, wet: 0.08, tail: 0.05, damp: 0.7 }) };
  },

  stamp(r) {
    const n = sec(0.36);
    const core = new Float32Array(n);
    let ph = 0;
    const nz = new Noise(r.int(1, 1 << 30));
    const lp = new Biquad().lowpass(900, 0.7);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      ph += (TAU * (68 + 57 * Math.exp(-t / 0.025))) / SR;
      const e = (1 - Math.exp(-t / 0.001)) * Math.exp(-t / 0.055);
      core[i] = Math.sin(ph) * e + 0.3 * Math.sin(2 * ph) * Math.exp(-t / 0.025) + lp.process(nz.next()) * Math.exp(-t / 0.007) * 0.6;
    }
    // the paper rustle: band noise with a ragged envelope, starting just after the thunk
    const rn = new Noise(r.int(1, 1 << 30));
    const am = new Noise(r.int(1, 1 << 30));
    const bp = new Biquad().bandpass(3500 * (1 + 0.1 * r.bi()), 0.7);
    let ragged = 0.5;
    const i0 = sec(0.01);
    for (let k = 0; i0 + k < n && k < sec(0.2); k++) {
      const t = k / SR;
      ragged += (0.5 + 0.5 * am.next() - ragged) * 0.05;
      const env = (1 - Math.exp(-t / 0.005)) * Math.exp(-t / 0.055);
      core[i0 + k] += bp.process(rn.next()) * env * ragged * 0.55;
    }
    return { core, amb: room(core, { rt60: 0.3, size: 0.4, wet: 0.07, tail: 0.04, damp: 0.7 }) };
  },

  lock(r) {
    const core = new Float32Array(sec(0.22));
    const nzs = () => r.int(1, 1 << 30);
    addBurst(core, 0, 1.2, { tau: 0.0028, fc: 1700, q: 2, seed: nzs() });
    addTone(core, 0, 2300 * (1 + 0.03 * r.bi()), 0.3, { att: 0.0004, tau: 0.015 });
    addTone(core, 0, 220, 0.4, { att: 0.0006, tau: 0.011 });
    addBurst(core, 0.06, 1.3, { tau: 0.004, fc: 900, q: 1.5, seed: nzs() });
    addTone(core, 0.06, 1500 * (1 + 0.03 * r.bi()), 0.28, { att: 0.0004, tau: 0.022 });
    addTone(core, 0.06, 150, 0.65, { att: 0.0006, tau: 0.016 });
    return { core, amb: room(core, { rt60: 0.25, size: 0.35, wet: 0.08, tail: 0.04 }) };
  },

  seal(r) {
    const n = sec(0.8);
    const core = new Float32Array(n);
    const nzs = () => r.int(1, 1 << 30);
    addBurst(core, 0, 1.4, { tau: 0.007, fc: 2200, q: 0.5, seed: nzs() });
    addBurst(core, 0.026, 0.6, { tau: 0.0045, fc: 3000, q: 0.6, seed: nzs() });
    addTone(core, 0, 170, 0.7, { att: 0.0008, tau: 0.028, glide: -0.4, glideTau: 0.035 });
    // the shimmer: a cloud of bell partials of the key, each swelling in at its own moment
    const partials = [74, 76, 81, 86, 88, 93, 98].map((m) => midiToHz(m));
    for (const f of partials) {
      const t0 = r.range(0.02, 0.17);
      const tau = r.range(0.13, 0.25);
      const amp = r.range(0.12, 0.26);
      const i0 = Math.round(t0 * SR);
      const len = Math.min(n - i0, sec(tau * 5));
      let ph = r.range(0, TAU);
      const vib = r.range(4, 7);
      for (let k = 0; k < len; k++) {
        const t = k / SR;
        ph += (TAU * f * (1 + 0.0015 * Math.sin(TAU * vib * t))) / SR;
        const e = (1 - Math.exp(-t / 0.035)) * Math.exp(-t / tau);
        core[i0 + k] += Math.sin(ph) * amp * e;
      }
    }
    return { core, amb: room(core, { rt60: 0.5, size: 0.6, wet: 0.2, tail: 0.15 }) };
  },

  scan(r) {
    const n = sec(0.21);
    const core = new Float32Array(n);
    const beep = (t0, dur, f) => {
      const i0 = Math.round(t0 * SR);
      const len = sec(dur);
      let ph = 0;
      for (let k = 0; k < len; k++) {
        const t = k / SR;
        ph += (TAU * f) / SR;
        const e = Math.min(1, t / 0.0025) * Math.min(1, (dur - t) / 0.01);
        core[i0 + k] += (Math.sin(ph) + 0.18 * Math.sin(3 * ph) + 0.07 * Math.sin(5 * ph)) * Math.max(0, e);
      }
    };
    const d = 1 + 0.003 * r.bi();
    beep(0, 0.07, midiToHz(81) * d);
    beep(0.08, 0.1, midiToHz(86) * d);
    return { core, amb: room(core, { rt60: 0.25, size: 0.3, wet: 0.07, tail: 0.03 }) };
  },

  ding(r) {
    const core = new Float32Array(sec(0.8));
    const f0 = midiToHz(81) * (1 + 0.002 * r.bi());
    [[1, 1, 0.2], [2.0, 0.32, 0.11], [2.756, 0.16, 0.07], [4.07, 0.06, 0.04]].forEach(([ratio, a, tau]) => addTone(core, 0, f0 * ratio, a, { att: 0.0012, tau }));
    return { core, amb: room(core, { rt60: 0.4, size: 0.55, wet: 0.15, tail: 0.12 }) };
  },

  chime(r) {
    const core = new Float32Array(sec(1.1));
    const bell = (t0, f, a, tau) => [[1, 1, tau], [2.0, 0.3, tau * 0.55], [2.756, 0.14, tau * 0.3], [4.07, 0.05, tau * 0.2]].forEach(([ratio, g, tt]) => addTone(core, t0, f * ratio, a * g, { att: 0.0015, tau: tt }));
    const d = 1 + 0.002 * r.bi();
    bell(0, midiToHz(81) * d, 0.85, 0.26);
    bell(0.12, midiToHz(86) * d, 1, 0.34);
    addTone(core, 0.14, midiToHz(98) * d, 0.07, { att: 0.008, tau: 0.2 });
    return { core, amb: room(core, { rt60: 0.6, size: 0.7, wet: 0.22, tail: 0.2 }) };
  },

  deny(r) {
    const n = sec(0.3);
    const core = new Float32Array(n);
    const lp = new Biquad().lowpass(1100, 0.8);
    const pulse = (t0, dur, f) => {
      const i0 = Math.round(t0 * SR);
      const len = sec(dur);
      let ph = 0;
      for (let k = 0; k < len; k++) {
        const t = k / SR;
        ph += f / SR;
        if (ph >= 1) ph -= 1;
        let s = 0;
        for (let h = 1; h <= 8; h++) s += Math.sin(TAU * ph * h) / h;
        const e = Math.min(1, t / 0.004) * Math.min(1, (dur - t) / 0.02);
        core[i0 + k] += s * e * (0.8 + 0.2 * Math.sin(TAU * 38 * t));
      }
    };
    const d = 1 + 0.004 * r.bi();
    pulse(0, 0.09, 220 * d);
    pulse(0.105, 0.17, 185 * d);
    lp.run(core);
    return { core, amb: room(core, { rt60: 0.25, size: 0.3, wet: 0.05, tail: 0.03 }) };
  },

  kill(r) {
    const n = sec(0.6);
    const core = new Float32Array(n);
    let ph = 0;
    const nz = new Noise(r.int(1, 1 << 30));
    const nz2 = new Noise(r.int(1, 1 << 30));
    const f = new Svf();
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      ph += (TAU * (38 + 150 * Math.exp(-t / 0.14))) / SR;
      const e = (1 - Math.exp(-t / 0.001)) * Math.exp(-t / 0.2);
      const fc = 300 + 2700 * Math.exp(-t / 0.04);
      f.process(nz.next(), fc, 0.8);
      const burst = f.lp * Math.exp(-t / 0.05) * 1.1;
      const crunch = Math.tanh(3 * nz2.next() * Math.exp(-t / 0.035)) * Math.exp(-t / 0.035) * 0.25;
      core[i] = Math.sin(ph) * e + 0.3 * Math.sin(2 * ph) * e * e + burst + crunch;
    }
    return { core, amb: room(core, { rt60: 0.4, size: 0.5, wet: 0.1, tail: 0.1, damp: 0.7 }) };
  },

  restart(r) {
    const n = sec(0.3);
    const core = new Float32Array(n);
    let ph = 0;
    const d = 1 + 0.003 * r.bi();
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const x = Math.min(1, t / 0.1);
      const f = 440 * d * Math.pow(2, Math.pow(x, 0.8));
      ph += (TAU * f) / SR;
      const e = Math.min(1, t / 0.003) * (t < 0.1 ? 1 : Math.exp(-(t - 0.1) / 0.07));
      core[i] = (Math.sin(ph) + 0.15 * Math.sin(3 * ph)) * e * 0.8;
    }
    addTone(core, 0.1, midiToHz(86) * d, 0.22, { att: 0.002, tau: 0.08 });
    return { core, amb: room(core, { rt60: 0.3, size: 0.35, wet: 0.1, tail: 0.05 }) };
  },

  riser(r, p) {
    const dur = clamp(p.dur ?? 1.5, 0.25, 8);
    const tail = 0.08;
    const n = sec(dur + tail);
    const core = new Float32Array(n);
    const nz = new Noise(r.int(1, 1 << 30));
    const f = new Svf();
    let ph1 = 0;
    let ph2 = 0;
    const peakI = sec(dur);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const x = Math.min(1, t / dur);
      const rise = Math.pow(x, 2.3);
      const after = i < peakI ? 1 : Math.exp(-(t - dur) / 0.028);
      const fc = 250 * Math.pow(6500 / 250, Math.pow(x, 1.5));
      const noise = f.process(nz.next(), fc, 0.9) * rise * 0.9;
      const fr = midiToHz(62) * Math.pow(4, Math.pow(x, 1.3));
      ph1 += (TAU * fr) / SR;
      ph2 += (TAU * fr * 1.5) / SR;
      const tone = (Math.sin(ph1) * 0.5 + Math.sin(ph2) * 0.28) * rise * (0.2 + 0.8 * x);
      const fade = i < 24 ? i / 24 : 1;
      core[i] = (noise + tone) * after * fade;
    }
    return { core, amb: room(core, { rt60: 0.35, size: 0.5, wet: 0.1, tail: 0.05 }) };
  },

  hit(r) {
    const n = sec(0.9);
    const core = new Float32Array(n);
    let ph = 0;
    const nz = new Noise(r.int(1, 1 << 30));
    const nz2 = new Noise(r.int(1, 1 << 30));
    const lp = new Biquad().lowpass(450, 0.7);
    const air = new Biquad().lowpass(3500, 0.7);
    const air2 = new Biquad().highpass(600, 0.7);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      ph += (TAU * (41 + 70 * Math.exp(-t / 0.07))) / SR;
      const boom = Math.sin(ph) * (1 - Math.exp(-t / 0.002)) * Math.exp(-t / 0.2);
      const thump = lp.process(nz.next()) * Math.exp(-t / 0.025) * 0.8;
      const burst = air2.process(air.process(nz2.next())) * Math.exp(-t / 0.09) * 0.3;
      core[i] = boom + thump + burst;
    }
    [38, 45, 50].forEach((m, k) => addTone(core, 0, midiToHz(m), 0.2 - k * 0.04, { att: 0.008, tau: 0.28 }));
    return { core, amb: room(core, { rt60: 0.6, size: 0.8, wet: 0.2, tail: 0.15, damp: 0.6 }) };
  },
};

/* ------------------------------------------------------------ finishing: the 9 kHz cap, trimming, calibration */
function cap(x) {
  // a steep cap above ~9 kHz: a 24 dB/oct low-pass at 8.5 kHz plus a second order at 10.5 kHz, and a gentle high-pass at 24 Hz against any DC
  new Cascade(2).lowpass(8500).run(x);
  new Biquad().lowpass(10500, 0.7071).run(x);
  new Biquad().highpass(24, 0.7071).run(x);
}

function finish(res, r) {
  const { core, pos } = res;
  const ambL = res.amb?.L ?? new Float32Array(0);
  const ambR = res.amb?.R ?? new Float32Array(0);
  cap(core);
  if (ambL.length) {
    cap(ambL);
    cap(ambR);
  }
  const n = Math.max(core.length, ambL.length);
  // snappy: cut the tail where it has fallen 54 dB under the cue's own peak, with a 10 ms fade so nothing ends on a step
  let pk = 0;
  for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(core[i] ?? 0), Math.abs(ambL[i] ?? 0), Math.abs(ambR[i] ?? 0));
  const floor = Math.max(pk * 2e-3, 1e-7);
  let last = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(Math.abs(core[i] ?? 0), Math.abs(ambL[i] ?? 0), Math.abs(ambR[i] ?? 0));
    if (v > floor) last = i;
  }
  const fade = sec(0.01);
  const len = Math.min(n, last + 1 + fade);
  const fit = (a) => {
    const o = new Float32Array(len);
    for (let i = 0; i < len && i < a.length; i++) o[i] = a[i];
    for (let i = 0; i < fade && len - 1 - i >= 0; i++) o[len - 1 - i] *= i / fade;
    return o;
  };
  void r;
  return { core: fit(core), ambL: fit(ambL), ambR: fit(ambR), pos: pos ? fit(pos) : null, len };
}

/** gains for the equal-power law (pan in -1..1) */
function place(f, gain, pan) {
  const { core, ambL, ambR, pos, len } = f;
  const L = new Float32Array(len);
  const R = new Float32Array(len);
  if (!pos) {
    const th = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
    const gl = Math.cos(th) * gain;
    const gr = Math.sin(th) * gain;
    for (let i = 0; i < len; i++) {
      L[i] = core[i] * gl + ambL[i] * gain;
      R[i] = core[i] * gr + ambR[i] * gain;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const th = ((clamp(pos[i] + pan, -1, 1) + 1) * Math.PI) / 4;
      L[i] = core[i] * Math.cos(th) * gain + ambL[i] * gain;
      R[i] = core[i] * Math.sin(th) * gain + ambR[i] * gain;
    }
  }
  return { L, R, len };
}

const peakOf = (b) => {
  let m = 0;
  for (let i = 0; i < b.len; i++) m = Math.max(m, Math.abs(b.L[i]), Math.abs(b.R[i]));
  return m;
};

/**
 * Renders one cue to a stereo buffer { L, R, len, peak } with gain and pan applied (not placed in time: the caller starts it at round(t * SR),
 * or at round((t - dur) * SR) for a riser). `seed` is the film-wide seed.
 */
export function renderCue(cue, seed = 1) {
  const kind = cue.kind;
  const r = rng(hash32(seed, kind, Math.round(cue.t * 1000), cue.dir ?? '', cue.dur ?? ''));
  const f = finish(RECIPES[kind](r, cue), r);
  // calibrate so that the worst case over pan (-1, 0, +1) at gain 1 sits at the kind's peak
  const worst = Math.max(peakOf(place(f, 1, -1)), peakOf(place(f, 1, 0)), peakOf(place(f, 1, 1)), 1e-9);
  const jitter = dbToLin(-1.1 * r.next()); // a little quieter now and then, never louder
  const cal = (dbToLin(KINDS[kind].peakDb) / worst) * jitter;
  const out = place(f, (cue.gain ?? 1) * cal, cue.pan ?? 0);
  out.peak = peakOf(out);
  out.lead = kind === 'riser' ? sec(clamp(cue.dur ?? 1.5, 0.25, 8)) : 0;
  return out;
}

/** frame at which a cue's buffer starts (a riser's t is its climax) */
export const startFrame = (cue) => Math.round(cue.t * SR) - (cue.kind === 'riser' ? sec(clamp(cue.dur ?? 1.5, 0.25, 8)) : 0);

export function describePeak(b) {
  return linToDb(b.peak);
}

/* ------------------------------------------------------------ validation */
const KNOWN_FIELDS = ['t', 'kind', 'gain', 'pan', 'dir', 'dur'];
/** returns { cue, errors, warnings }: errors mean the entry is rejected */
export function validateCue(c, duration) {
  const errors = [];
  const warnings = [];
  if (c === null || typeof c !== 'object') return { errors: ['not an object'], warnings };
  if (!KIND_LIST.includes(c.kind)) errors.push(`unknown kind ${JSON.stringify(c.kind)}`);
  if (typeof c.t !== 'number' || !Number.isFinite(c.t)) errors.push(`t must be a number of seconds (got ${JSON.stringify(c.t)})`);
  else if (c.t < 0 || c.t > duration) errors.push(`t = ${c.t} is outside 0..${duration}`);
  if (c.gain !== undefined && (typeof c.gain !== 'number' || !(c.gain >= 0 && c.gain <= 1))) errors.push(`gain ${JSON.stringify(c.gain)} is outside 0..1`);
  if (c.pan !== undefined && (typeof c.pan !== 'number' || !(c.pan >= -1 && c.pan <= 1))) errors.push(`pan ${JSON.stringify(c.pan)} is outside -1..1`);
  if (c.dir !== undefined) {
    if (c.kind !== 'whoosh') warnings.push('dir is only used by whoosh');
    else if (!DIRS.includes(c.dir)) errors.push(`dir ${JSON.stringify(c.dir)} is not one of ${DIRS.join(' | ')}`);
  }
  if (c.dur !== undefined) {
    if (c.kind !== 'riser') warnings.push('dur is only used by riser');
    else if (typeof c.dur !== 'number' || !(c.dur >= 0.25 && c.dur <= 8)) errors.push(`dur ${JSON.stringify(c.dur)} is outside 0.25..8 s`);
  }
  for (const k of Object.keys(c)) if (!KNOWN_FIELDS.includes(k)) warnings.push(`unknown field "${k}" ignored`);
  if (!errors.length && c.kind === 'riser' && c.t - (c.dur ?? 1.5) < 0) warnings.push(`riser starts ${(-(c.t - (c.dur ?? 1.5))).toFixed(2)} s before the film begins: its first part is cut`);
  return { errors, warnings };
}
