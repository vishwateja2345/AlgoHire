/* Renders the composed events to a stereo stem, block by block (nothing but the current block and the live voices is held in memory).
   Signal flow: voices -> buses (keys, pad, bass, percussion, lead, fx) -> pad filter + chorus -> reverb send -> master EQ with the voice-band dip -> safety clip -> fades. */
import { Biquad, Cascade, Chorus, Reverb, SR, softClip, cosFade } from './dsp.mjs';
import { BUS_OF, INSTRUMENTS } from './voices.mjs';

export const BLOCK = 2048;
const BUSES = ['keys', 'pad', 'bass', 'perc', 'lead', 'fx'];
const SEND = { keys: 0.45, pad: 0.3, bass: 0, perc: 0.08, lead: 0.55, fx: 0.3 };

/** master EQ settings, exported so the report can plot the response it applies */
export const MASTER_EQ = {
  highpass: { fc: 38, q: 0.7071 },
  /** the low end is felt, not boomed: small speakers drop it anyway and it eats loudness headroom */
  lowShelf: { fc: 120, gainDb: -3.5 },
  /** the room for the narration: a broad cut centred in the 1 to 4 kHz band */
  dip: { fc: 2000, q: 0.65, gainDb: -7 },
  lowDip: { fc: 650, q: 0.9, gainDb: -1.5 },
  airShelf: { fc: 9000, gainDb: -3 },
  lowpass: { fc: 13000, q: 0.7071 },
};

export function renderMusic(comp, { duration, onBlock, eq = true, endFade = null }) {
  const total = Math.round(duration * SR);
  const bus = Object.fromEntries(BUSES.map((n) => [n, { L: new Float32Array(BLOCK), R: new Float32Array(BLOCK) }]));
  const mixL = new Float32Array(BLOCK);
  const mixR = new Float32Array(BLOCK);
  const send = new Float32Array(BLOCK);
  const wetL = new Float32Array(BLOCK);
  const wetR = new Float32Array(BLOCK);
  const chain = (mk) => [mk(), mk()];
  const padLp = [new Cascade(2), new Cascade(2)];
  const padChorus = new Chorus({ mix: 0.5 });
  const keysLp = chain(() => new Biquad().lowpass(3200, 0.6));
  const leadLp = chain(() => new Biquad().lowpass(4500, 0.6));
  const bassLp = chain(() => new Biquad().lowpass(900, 0.7));
  const reverb = new Reverb({ rt60: 2.1, size: 1, damp: 0.45, predelay: 0.028 });
  const E = MASTER_EQ;
  const masterEq = [0, 1].map(() => [
    new Biquad().highpass(E.highpass.fc, E.highpass.q),
    new Biquad().lowshelf(E.lowShelf.fc, E.lowShelf.gainDb),
    ...(eq ? [new Biquad().peaking(E.dip.fc, E.dip.q, E.dip.gainDb), new Biquad().peaking(E.lowDip.fc, E.lowDip.q, E.lowDip.gainDb), new Biquad().highshelf(E.airShelf.fc, E.airShelf.gainDb)] : []),
    new Biquad().lowpass(E.lowpass.fc, E.lowpass.q),
  ]);

  const firstMood = comp.sections[0]?.mood;
  const lastMood = comp.sections[comp.sections.length - 1]?.mood;
  const fadeIn = Math.round((firstMood === 'rise' ? 0.08 : 0.25) * SR);
  const fadeLen = endFade ?? (lastMood === 'resolve' ? 2.4 : 1.6);
  const fadeEnd = Math.max(1, total - Math.round(0.3 * SR));
  const fadeStart = Math.max(0, fadeEnd - Math.round(fadeLen * SR));

  const cut = comp.cutoff;
  let ci = 0;
  const cutAt = (t) => {
    if (!cut.length) return 1200;
    while (ci + 1 < cut.length && cut[ci + 1].t <= t) ci++;
    const a = cut[ci];
    const b = cut[ci + 1];
    if (!b || t <= a.t) return a.hz;
    const x = Math.min(1, (t - a.t) / Math.max(1e-6, b.t - a.t));
    return a.hz * Math.pow(b.hz / a.hz, x);
  };

  const ev = comp.events;
  let next = 0;
  const active = [];
  const power = Object.fromEntries([...BUSES, 'wet'].map((n) => [n, 0]));
  const bp = Object.fromEntries([...BUSES, 'wet'].map((n) => [n, 0]));
  let voicesMax = 0;

  for (let b0 = 0; b0 < total; b0 += BLOCK) {
    const n = Math.min(BLOCK, total - b0);
    for (const k of BUSES) {
      bus[k].L.fill(0, 0, n);
      bus[k].R.fill(0, 0, n);
    }
    while (next < ev.length && Math.round(ev[next].t * SR) < b0 + n) {
      const e = ev[next++];
      const v = new INSTRUMENTS[e.inst](e);
      v.start = Math.round(e.t * SR);
      v.bus = bus[BUS_OF[e.inst]];
      active.push(v);
    }
    if (active.length > voicesMax) voicesMax = active.length;
    for (let j = 0; j < active.length; j++) {
      const v = active[j];
      const i0 = v.start > b0 ? v.start - b0 : 0;
      if (v.run(v.bus.L, v.bus.R, i0, n)) active.splice(j--, 1);
    }

    // pad: low-pass with the automated cutoff, then chorus
    const hz = cutAt((b0 + n / 2) / SR);
    padLp[0].lowpass(hz);
    padLp[1].lowpass(hz);
    padLp[0].run(bus.pad.L, 0, n);
    padLp[1].run(bus.pad.R, 0, n);
    padChorus.run(bus.pad.L, bus.pad.R, 0, n);
    keysLp[0].run(bus.keys.L, 0, n);
    keysLp[1].run(bus.keys.R, 0, n);
    leadLp[0].run(bus.lead.L, 0, n);
    leadLp[1].run(bus.lead.R, 0, n);
    bassLp[0].run(bus.bass.L, 0, n);
    bassLp[1].run(bus.bass.R, 0, n);

    for (const k of Object.keys(bp)) bp[k] = 0;
    for (let i = 0; i < n; i++) {
      let l = 0;
      let r = 0;
      let s = 0;
      for (const k of BUSES) {
        const bl = bus[k].L[i];
        const br = bus[k].R[i];
        l += bl;
        r += br;
        s += (bl + br) * SEND[k];
        bp[k] += bl * bl + br * br;
      }
      mixL[i] = l;
      mixR[i] = r;
      send[i] = s * 0.5;
    }
    reverb.run(send, wetL, wetR, 0, n);
    for (let i = 0; i < n; i++) {
      mixL[i] += wetL[i] * 0.9;
      mixR[i] += wetR[i] * 0.9;
      bp.wet += wetL[i] * wetL[i] + wetR[i] * wetR[i];
    }
    for (const k of Object.keys(bp)) power[k] += bp[k];
    for (const f of masterEq[0]) f.run(mixL, 0, n);
    for (const f of masterEq[1]) f.run(mixR, 0, n);
    for (let i = 0; i < n; i++) {
      const f = b0 + i;
      let g = 1;
      if (f < fadeIn) g = cosFade(f / fadeIn);
      if (f >= fadeStart) g *= f >= fadeEnd ? 0 : 1 - cosFade((f - fadeStart) / (fadeEnd - fadeStart));
      mixL[i] = softClip(mixL[i]) * g;
      mixR[i] = softClip(mixR[i]) * g;
    }
    onBlock(mixL, mixR, n, b0, bp);
  }
  return { power, frames: total, voicesMax };
}
