/* The composer: turns MUSIC_PLAN sections into note events (pure data). 120 BPM, 4/4, D major; one chord a bar; every section is laid out on its own bar
   grid starting at its first beat, always on the global half-second grid, so every scene boundary falls on a beat.
   The bed is brisk and forward-moving: a soft kick on the beats, 8th-note e-piano and plucks, shaker and closed hat at 8ths and 16ths, a short riser into every
   transition that climaxes on the beat it lands, and a hit on every part change. Each mood is a small arrangement of layers that changes every eight bars. */
import { midiToHz } from './dsp.mjs';
import { hash32, rng } from './rng.mjs';
import { CHORDS, RHYTHMS, bassNote, makePhrase, notesIn, voice } from './theory.mjs';

export const BPM = 120;
export const BEAT = 60 / BPM;
export const MOODS = ['rise', 'curious', 'steady', 'tense-resolve', 'resolve', 'warm', 'busy', 'calm', 'lift'];
export const moodOf = (m) => (MOODS.includes(m) ? m : 'steady');
/** transition kinds that open a new part of the film (the music hits there); the others are steps inside a part (a riser and a small accent) */
const PART_KINDS = ['wipe', 'wipeUp', 'wipeDown', 'rise', 'zoom', 'fade'];

class Score {
  constructor(seed) {
    this.seed = seed;
    this.events = [];
    this.cutoff = [];
    this.n = 0;
  }
  add(inst, t, ev) {
    if (t < 0) return;
    this.events.push({ inst, t, n: this.n++, seed: hash32(this.seed, inst, Math.round(t * 1000), Math.round((ev.f ?? 0) * 10), this.n), ...ev });
  }
}

/* ------------------------------------------------------------ chord plans */
const LOOP_A = ['I', 'V', 'vi', 'IV'];
const LOOP_C = ['vi', 'IV', 'I', 'V'];

/**
 * One chord per bar for `nb` beats (a short last bar if the section does not end on a bar line). A section that leads into another ends on V;
 * the last section ends on a tonic that rings for `finalBeats`.
 */
function majorSegs(nb, { last = false, startBar = 0, finalBeats = 6 } = {}) {
  const body = last ? Math.max(0, nb - finalBeats) : nb;
  const bars = Math.floor(body / 4);
  const rem = body - bars * 4;
  const total = bars + (rem ? 1 : 0);
  const ids = [];
  for (let b = 0; b < total; b++) {
    const g = b + startBar;
    const loop = Math.floor(g / 8) % 2 === 0 ? LOOP_A : LOOP_C;
    ids.push(loop[g % 4]);
    if (g % 8 === 7 && Math.floor(g / 8) % 2 === 0) ids[b] = 'V';
  }
  if (total >= 1) {
    if (last) {
      if (ids[total - 1] !== 'V' && ids[total - 1] !== 'IV') ids[total - 1] = 'IV';
    } else {
      ids[total - 1] = 'V';
      if (total >= 3) ids[total - 2] = ids[total - 3] === 'IV' ? 'vi' : 'IV';
    }
  }
  const segs = ids.map((id, b) => ({ b0: b * 4, nb: b === total - 1 && rem ? rem : 4, chord: CHORDS[id], bar: b }));
  if (last) segs.push({ b0: body, nb: nb - body, chord: CHORDS.I, bar: segs.length, final: true });
  return segs;
}

/* ------------------------------------------------------------ context and layer helpers */
function makeCtx(sec, idx, plan, score, opts) {
  const nb = Math.round((sec.end - sec.start) / BEAT);
  const r = rng(hash32(opts.seed, 'section', sec.id, sec.start, sec.mood));
  const ctx = {
    sec,
    idx,
    score,
    opts,
    nb,
    r,
    isFirst: idx === 0,
    isLast: idx === plan.length - 1,
    t: (beat) => sec.start + beat * BEAT,
    hum: (ms) => Math.max(-2, Math.min(2, r.gauss())) * (ms / 1000 / 2),
    prevBass: 40,
    prevVoicing: null,
  };
  ctx.limit = (t, dur, over = 0.02) => Math.min(dur, sec.end + over - t);
  return ctx;
}

/** schedule an instrument note at a beat of the section; dur in beats; the note stops at the section end so the next section can take over */
function note(ctx, inst, beat, durBeats, midi, vel, o = {}) {
  const t = ctx.t(beat) + (o.hum ? ctx.hum(o.hum) : 0);
  const dur = ctx.limit(t, durBeats * BEAT, o.over ?? 0.02);
  if (dur < 0.03 || t >= ctx.sec.end) return;
  const { hum, over, ...rest } = o;
  ctx.score.add(inst, t, { f: midiToHz(midi), dur, vel, midi, ...rest });
}

/** chords held as pad: each chord a smooth voicing, notes overlap the next chord a little (the cross-fade) */
function layerPad(ctx, segs, { vel = 0.6, att = 0.3, rel = 0.6, lo = 50, hi = 72, center = 61, sub = false } = {}) {
  let i = 0;
  while (i < segs.length) {
    let j = i;
    let beats = segs[i].nb;
    while (j + 1 < segs.length && segs[j + 1].chord.id === segs[i].chord.id) {
      j++;
      beats += segs[j].nb;
    }
    const ch = segs[i].chord;
    const v = voice(ch.tones, { lo, hi, center, prev: ctx.prevVoicing });
    ctx.prevVoicing = v;
    v.forEach((m, k) => {
      const pan = (k - (v.length - 1) / 2) * 0.28;
      note(ctx, 'pad', segs[i].b0, beats + 0.25, m, vel * (k === 0 ? 0.9 : 1), { att, rel, pan, sub: sub && k === 0, over: 0.15 });
    });
    i = j + 1;
  }
}

/* bass: 8th-note patterns as semitone offsets from the root (null = rest) */
const BASS8 = {
  drive1: [0, null, 0, 12, null, 0, 7, null],
  drive2: [0, 0, null, 0, 7, null, 0, 12],
  push: [0, null, null, 0, null, 7, null, 0],
  pulse: [0, 0, 0, 0, 0, 0, 0, 0],
};
const BASS_ACC = [1, 0.5, 0.8, 0.55, 0.9, 0.5, 0.8, 0.55];

/** bass patterns: whole = a long root; groove = root, then a lighter fifth on the 'and' of 3; half = root on 1 and 3; or an 8th-note pattern from BASS8 */
function layerBass(ctx, segs, pattern, vel = 0.7, o = {}) {
  for (const s of segs) {
    const root = bassNote(s.chord.root, ctx.prevBass);
    ctx.prevBass = root;
    const fifth = root + 7 <= 48 ? root + 7 : root - 5;
    const n = s.nb;
    const b0 = s.b0;
    if (BASS8[pattern]) {
      const pat = BASS8[pattern];
      for (let k = 0; k < n * 2; k++) {
        const off = pat[k % 8];
        if (off === null) continue;
        const m = off === 12 ? (root + 12 <= 52 ? root + 12 : root) : off === 7 ? fifth : root;
        note(ctx, 'bass', b0 + k / 2, 0.46, m, vel * BASS_ACC[k % 8], { tau: 0.26, rel: 0.05, ...o });
      }
    } else if (pattern === 'whole') {
      note(ctx, 'bass', b0, Math.max(1, n - 0.5), root, vel, { tau: 1.6, ...o });
    } else if (pattern === 'groove') {
      note(ctx, 'bass', b0, Math.min(2.5, n), root, vel, { tau: 0.9, ...o });
      if (n >= 4) note(ctx, 'bass', b0 + 2.5, 1.2, ctx.r.chance(0.5) ? fifth : root, vel * 0.62, { tau: 0.5, ...o });
    } else if (pattern === 'half') {
      note(ctx, 'bass', b0, 1.9, root, vel, { tau: 0.8, ...o });
      if (n >= 3) note(ctx, 'bass', b0 + 2, 1.9, root, vel * 0.8, { tau: 0.8, ...o });
    }
  }
}

/* arpeggio patterns over the triad ladder (indices; null = rest): 8 slots = eighths, 16 slots = sixteenths */
const ARPS = {
  roll: [0, 1, 2, 3, 2, 1, 2, 1],
  pulse: [0, 2, 1, 2, 0, 2, 1, 2],
  wave: [0, 1, 2, 3, 4, 3, 2, 1],
  bounce: [0, null, 2, 1, null, 3, 2, null],
  sparkle: [2, null, 3, null, 4, null, 3, 2],
  thumb: [0, 2, 3, 2, 1, 2, 3, 4],
  halfs: [0, null, null, null, 2, null, null, null],
  quarters: [0, null, 1, null, 2, null, 1, null],
  floaty: [2, null, null, 3, null, null, 4, null],
  offbeat: [null, 2, null, 3, null, 2, null, 4],
  sixteenths: [0, 1, 2, 1, 3, 2, 1, 2, 0, 1, 2, 3, 4, 3, 2, 1],
  run16: [0, 2, 1, 2, 3, 2, 1, 2, 0, 2, 3, 2, 4, 3, 2, 1],
};
const ARP_ACCENT = [1, 0.72, 0.86, 0.72, 0.92, 0.72, 0.86, 0.72];

function layerEP(ctx, segs, pattern, { vel = 0.6, lo = 60, hi = 82, bright = 0.5, hold = 1.1, pan = 0.25, shift = 0 } = {}) {
  const pat = typeof pattern === 'string' ? ARPS[pattern] : pattern;
  const per16 = pat.length === 16;
  const stepBeats = per16 ? 0.25 : 0.5;
  for (const s of segs) {
    const lad = notesIn(s.chord.tones.slice(0, 3), lo, hi);
    let base = lad.findIndex((m) => m >= lo + 2);
    if (base < 0) base = 0;
    const steps = Math.floor(s.nb / stepBeats);
    for (let k = 0; k < steps; k++) {
      const p = pat[k % pat.length];
      if (p === null) continue;
      const m = lad[Math.min(lad.length - 1, base + p)] + shift;
      const acc = per16 ? (k % 4 === 0 ? 1 : 0.7) : ARP_ACCENT[k % 8];
      note(ctx, 'epiano', s.b0 + k * stepBeats, Math.min(hold * 2, s.nb - k * stepBeats + 0.25), m, vel * acc, { bright, pan: (m - 70) / 40 + (k % 2 ? pan : -pan) * 0.5, hum: 4 });
    }
  }
}

/* rhythmic plucks: short syncopated "plinks" on chord tones, on the sixteenth grid (16 slots) or eighths (8 slots) */
const PLINKS = {
  a: [2, null, null, 3, null, null, 2, null, null, 3, null, null, 4, null, 3, null],
  b: [null, 2, null, 2, 3, null, 2, null, null, 2, null, 3, null, 4, null, 2],
  c: [null, 2, null, 3, null, 2, null, 4],
  d: [3, null, 2, null, null, 3, null, 2],
};
function layerPluck(ctx, segs, pattern, { vel = 0.4, lo = 64, hi = 86, pan = 0.3 } = {}) {
  const pat = PLINKS[pattern];
  const stepBeats = pat.length === 16 ? 0.25 : 0.5;
  for (const s of segs) {
    const lad = notesIn(s.chord.tones.slice(0, 3), lo, hi);
    const steps = Math.floor(s.nb / stepBeats);
    for (let k = 0; k < steps; k++) {
      const p = pat[k % pat.length];
      if (p === null) continue;
      const m = lad[Math.min(lad.length - 1, p)];
      note(ctx, 'pluck', s.b0 + k * stepBeats, 0.4, m, vel * (k % 4 === 0 ? 1 : 0.75), { tau: 0.2, ratio: 2, I0: 0.9, pan: (k % 2 ? pan : -pan) * 0.8, hum: 3, amp: 0.3 });
    }
  }
}

/** a two-bar phrase on a lead voice (mallet or bell), starting at bar `bar0` of `segs` */
function playPhrase(ctx, segs, bar0, notes, { inst = 'pluck', vel = 0.6, shift = 0, pan = 0, tau, hum = 4 } = {}) {
  const b0 = segs[bar0]?.b0;
  if (b0 === undefined) return;
  for (const n of notes) {
    const beat = b0 + n.step / 2;
    if (beat >= ctx.nb) continue;
    note(ctx, inst, beat, (n.len / 2) * 0.95, n.midi + shift, vel * n.vel, { pan: pan + (n.midi - 74) / 60, tau, hum });
  }
}

/** a chord-aware two-bar phrase starting at bar `bar0`: each note is chosen against the chord that is actually sounding at its time (bars may be short) */
function phraseAt(ctx, segs, bar0, o) {
  const first = segs[bar0];
  if (!first) return [];
  const chordAt = (step) => {
    const beat = first.b0 + step / 2;
    let s = first;
    for (let i = bar0; i < segs.length && beat >= segs[i].b0; i++) s = segs[i];
    return s.chord;
  };
  return makePhrase(ctx.r, { chordAt, ...o });
}

/* kick patterns: beats within a bar and their accents. The kick is soft: felt more than heard. */
const KICKS = {
  four: [[0, 1], [1, 0.5], [2, 0.82], [3, 0.5]],
  half: [[0, 1], [2, 0.8]],
  sync: [[0, 1], [1.5, 0.55], [2, 0.8], [3.5, 0.5]],
  one: [[0, 1]],
};
function layerKick(ctx, segs, pattern, vel = 0.5) {
  for (const s of segs) for (const [b, a] of KICKS[pattern]) if (b < s.nb) note(ctx, 'kick', s.b0 + b, 0.4, 40, vel * a);
}

/** shaker or hat on a grid ('q' quarters, 'o' off-beat eighths, '8' all eighths, '16' sixteenths) */
function layerHat(ctx, segs, grid, vel = 0.3, { hat = false, pan = 0.35 } = {}) {
  const step = grid === 'q' ? 1 : grid === '16' ? 0.25 : 0.5;
  for (const s of segs) {
    for (let k = 0; k < s.nb / step; k++) {
      const beat = k * step;
      if (grid === 'o' && Math.abs((beat % 1) - 0.5) > 1e-9) continue;
      const on = Math.abs(beat % 1) < 1e-9;
      const v = vel * (grid === '16' ? (k % 4 === 0 ? 0.9 : k % 2 ? 0.55 : 0.75) : on ? 0.7 : 1) * (0.88 + 0.24 * ctx.r.next());
      note(ctx, 'hat', s.b0 + beat, 0.2, 60, v, { tau: hat || grid === '16' ? 0.022 : 0.04, att: hat || grid === '16' ? 0.0006 : 0.006, pan: (k % 2 ? pan : -pan) * 0.7, hum: 2 });
    }
  }
}

/** a sixteenth-note roll over the last `beats` beats of a segment (a small fill into the next bar) */
function layerFill(ctx, seg, beats = 1, vel = 0.3) {
  const from = seg.b0 + seg.nb - beats;
  for (let k = 0; k < beats * 4; k++) note(ctx, 'hat', from + k * 0.25, 0.2, 60, vel * (0.5 + 0.7 * (k / (beats * 4))), { tau: 0.02, att: 0.0006, pan: k % 2 ? 0.4 : -0.4 });
}

const sl = (segs, a, b) => segs.slice(a, b);

/** a part change: a soft kick and sub boom, a rolled chord stab with a bell, and the chord's root in the bass, all on the first beat of the section */
function partHit(ctx, chord, { beat = 0, strength = 1, minor = false } = {}) {
  const v = voice(chord.tones, { lo: 55, hi: 78, center: 68, prev: null });
  note(ctx, 'kick', beat, 0.5, 40, 0.9 * strength, { amp: 0.7, tau: 0.16 });
  note(ctx, 'kick', beat, 1.5, 33, 0.7 * strength, { kf: 33, amp: 0.55, tau: 0.45 });
  v.forEach((m, k) => note(ctx, 'epiano', beat + k * 0.06, 2.5, m, (0.68 - k * 0.04) * strength, { bright: 0.62, tau: 1.3, pan: (k - 1.5) * 0.18 }));
  note(ctx, 'bell', beat + 0.25, 3, minor ? 69 : 81, 0.45 * strength, { tau: 1.0, pan: 0.2 });
  const root = bassNote(chord.root, 40);
  note(ctx, 'bass', beat, 2, root, 0.5 * strength, { tau: 0.9 });
}

/* ------------------------------------------------------------ the moods */
function arrangeSteady(ctx, segs) {
  const { r, score } = ctx;
  const bars = segs.length;
  const epA = r.pick(['roll', 'thumb', 'pulse']);
  const epB = r.pick(['wave', 'bounce', 'thumb']);
  const epC = r.pick(['pulse', 'roll', 'run16']);
  const rhy = ['hook', 'walk', 'lift', 'dotted'];
  const pl = r.shuffle(['a', 'b', 'c', 'd']);
  layerPad(ctx, segs, { vel: 0.6, att: 0.3, rel: 0.6 });
  if (ctx.opts.hitAtStart !== false) partHit(ctx, segs[0].chord);
  for (let b = 0; b < bars; b += 8) {
    const block = b / 8;
    const k = block % 4;
    const to = Math.min(bars, b + 8);
    const seg8 = sl(segs, b, to);
    const first = sl(segs, b, Math.min(to, b + 4));
    const second = sl(segs, Math.min(to, b + 4), to);
    score.cutoff.push({ t: ctx.t(b * 4), hz: k % 2 ? 1700 : 1200 }, { t: ctx.t(to * 4), hz: k % 2 ? 1200 : 1700 });
    const fills = (every = 4) => seg8.forEach((s, i) => i % every === every - 1 && layerFill(ctx, s, 1, 0.3));
    if (k === 0) {
      // drive in: pulse, bass and 8th arpeggio, plinks and hats from bar 3, the first motif on a bell
      layerKick(ctx, seg8, 'four', 0.4);
      layerBass(ctx, seg8, 'drive1', 0.62);
      layerEP(ctx, seg8, epA, { vel: 0.56, bright: 0.5 });
      layerHat(ctx, sl(segs, Math.min(to, b + 1), to), '8', 0.24);
      layerPluck(ctx, sl(segs, Math.min(to, b + 2), to), pl[0], { vel: 0.34 });
      const ph = phraseAt(ctx, segs, b + 4, { rhythm: RHYTHMS[rhy[0]], ending: 'open', lo: 69, hi: 86 });
      playPhrase(ctx, segs, b + 4, ph, { inst: 'bell', vel: 0.46 });
      fills();
    } else if (k === 1) {
      layerKick(ctx, seg8, 'four', 0.44);
      layerBass(ctx, seg8, 'drive2', 0.66);
      layerEP(ctx, seg8, epB, { vel: 0.6, bright: 0.55 });
      layerHat(ctx, seg8, '8', 0.26);
      layerHat(ctx, sl(segs, Math.min(to, b + 4), to), '16', 0.1, { hat: true });
      layerPluck(ctx, seg8, pl[1], { vel: 0.36 });
      const m1 = phraseAt(ctx, segs, b, { rhythm: RHYTHMS[r.pick(rhy)], ending: 'open', lo: 66, hi: 86 });
      const m2 = phraseAt(ctx, segs, b + 2, { rhythm: RHYTHMS[r.pick(rhy)], ending: 'closed', lo: 66, hi: 86 });
      for (let q = 0; q + 3 < to - b + 1; q += 4) {
        playPhrase(ctx, segs, b + q, m1, { vel: 0.56 });
        playPhrase(ctx, segs, b + q + 2, m2, { vel: 0.56 });
      }
      fills();
    } else if (k === 2) {
      // breath: the groove thins out for four bars, then returns with a fill
      layerBass(ctx, first, 'groove', 0.6);
      layerKick(ctx, first, 'half', 0.34);
      layerEP(ctx, first, 'floaty', { vel: 0.5, bright: 0.4 });
      layerHat(ctx, first, 'o', 0.2);
      layerEP(ctx, second, epC, { vel: 0.58, bright: 0.5 });
      layerBass(ctx, second, 'drive1', 0.64);
      layerKick(ctx, second, 'four', 0.42);
      layerHat(ctx, second, '8', 0.26);
      layerPluck(ctx, second, pl[2], { vel: 0.36 });
      const ph = phraseAt(ctx, segs, b, { rhythm: RHYTHMS.air, ending: 'open', lo: 72, hi: 88 });
      playPhrase(ctx, segs, b, ph, { inst: 'bell', vel: 0.42 });
      if (first.length) layerFill(ctx, first[first.length - 1], 2, 0.3);
    } else {
      layerBass(ctx, seg8, 'drive2', 0.7);
      layerEP(ctx, first, epA, { vel: 0.62, bright: 0.58 });
      layerEP(ctx, second, epB, { vel: 0.64, bright: 0.6 });
      layerHat(ctx, seg8, '8', 0.28);
      layerHat(ctx, seg8, '16', 0.1, { hat: true });
      layerKick(ctx, seg8, 'four', 0.46);
      layerPluck(ctx, seg8, pl[3], { vel: 0.38 });
      const m1 = phraseAt(ctx, segs, b, { rhythm: RHYTHMS[rhy[2]], ending: 'open', lo: 69, hi: 88, contour: 0.4 });
      const m2 = phraseAt(ctx, segs, b + 2, { rhythm: RHYTHMS[rhy[2]], ending: 'closed', lo: 69, hi: 88 });
      for (let q = 0; q < to - b; q += 4) {
        playPhrase(ctx, segs, b + q, m1, { inst: 'bell', vel: 0.5 });
        playPhrase(ctx, segs, b + q + 2, m2, { inst: 'pluck', vel: 0.5 });
      }
      fills();
    }
  }
}

function arrangeCurious(ctx, segs) {
  const { r, score } = ctx;
  const bars = segs.length;
  const pl = r.pick(['c', 'd']);
  layerPad(ctx, segs, { vel: 0.44, att: 0.4, rel: 0.7, lo: 50, hi: 70, center: 59 });
  if (ctx.opts.hitAtStart !== false) partHit(ctx, segs[0].chord, { strength: 0.8 });
  score.cutoff.push({ t: ctx.t(0), hz: 800 }, { t: ctx.t(bars * 2), hz: 1400 }, { t: ctx.t(bars * 4), hz: 1000 });
  layerBass(ctx, segs, 'half', 0.54);
  layerKick(ctx, sl(segs, 1, bars), 'half', 0.32);
  layerHat(ctx, sl(segs, 0, bars), 'o', 0.18);
  layerHat(ctx, sl(segs, 4, bars), 'q', 0.12, { hat: true });
  for (let b = 0; b < bars; b += 4) {
    const to = Math.min(bars, b + 4);
    const q = phraseAt(ctx, segs, b, { rhythm: RHYTHMS.question, ending: 'open', lo: 64, hi: 84, contour: 0.3 });
    const a = phraseAt(ctx, segs, b + 2, { rhythm: RHYTHMS.question, ending: 'closed', lo: 64, hi: 84 });
    const block = b / 4;
    if (block % 2 === 0) {
      playPhrase(ctx, segs, b, q, { vel: 0.54 });
      layerEP(ctx, sl(segs, b + 2, to), 'bounce', { vel: 0.44, bright: 0.4 });
      layerPluck(ctx, sl(segs, b + 2, to), pl, { vel: 0.28 });
    } else {
      playPhrase(ctx, segs, b, q, { vel: 0.54 });
      playPhrase(ctx, segs, b + 2, a, { inst: 'bell', vel: 0.44 });
      layerEP(ctx, sl(segs, b, b + 2), 'sparkle', { vel: 0.46, bright: 0.4 });
      layerBass(ctx, sl(segs, b + 2, to), 'push', 0.5);
    }
    if (to - b >= 4) layerFill(ctx, segs[to - 1], 1, 0.22);
  }
}

function arrangeResolve(ctx, segs) {
  const { r, score } = ctx;
  const final = segs[segs.length - 1];
  const body = sl(segs, 0, segs.length - 1);
  const ep = r.pick(['wave', 'thumb', 'roll']);
  if (ctx.opts.hitAtStart !== false && body.length) partHit(ctx, body[0].chord);
  layerPad(ctx, body, { vel: 0.7, att: 0.3, rel: 0.7 });
  layerBass(ctx, body, 'drive1', 0.7);
  layerEP(ctx, body, ep, { vel: 0.64, bright: 0.58 });
  layerHat(ctx, body, '8', 0.28);
  layerHat(ctx, body, '16', 0.1, { hat: true });
  layerKick(ctx, body, 'four', 0.46);
  layerPluck(ctx, body, 'a', { vel: 0.36 });
  score.cutoff.push({ t: ctx.t(0), hz: 1500 }, { t: ctx.t(final.b0), hz: 1900 });
  const m1 = phraseAt(ctx, segs, 0, { rhythm: RHYTHMS.hook, ending: 'open', lo: 69, hi: 86, contour: 0.3 });
  playPhrase(ctx, segs, 0, m1, { inst: 'bell', vel: 0.52 });
  if (body.length >= 3) {
    const m2 = phraseAt(ctx, segs, 2, { rhythm: RHYTHMS.hook, ending: 'closed', lo: 69, hi: 86 });
    playPhrase(ctx, segs, 2, m2, { inst: 'pluck', vel: 0.52 });
  }
  if (body.length) layerFill(ctx, body[body.length - 1], 1, 0.3);
  // the final chord: rolled, ringing, decaying to silence under the master fade
  const ring = final.nb;
  layerPad(ctx, [final], { vel: 0.7, att: 0.4, rel: 1.6, lo: 50, hi: 74, center: 62, sub: true });
  note(ctx, 'bass', final.b0, ring, bassNote(final.chord.root, ctx.prevBass), 0.8, { tau: 2.0, rel: 0.8 });
  note(ctx, 'kick', final.b0, 1.5, 33, 0.7, { kf: 33, amp: 0.55, tau: 0.45 });
  [62, 66, 69, 74, 76, 78].forEach((m, k) => note(ctx, 'epiano', final.b0 + k * 0.14, ring - k * 0.14, m, 0.64 - k * 0.025, { bright: 0.5, tau: 2.2, rel: 0.9, pan: (k - 2.5) * 0.12, hum: 3 }));
  note(ctx, 'bell', final.b0 + 0.5, ring, 86, 0.55, { tau: 1.3, pan: 0.2 });
  note(ctx, 'bell', final.b0 + 1.25, ring, 81, 0.38, { tau: 1.2, pan: -0.25 });
}

function arrangeWarm(ctx, segs) {
  const { r, score } = ctx;
  const bars = segs.length;
  layerPad(ctx, segs, { vel: 0.62, att: 0.4, rel: 0.7 });
  if (ctx.opts.hitAtStart !== false) partHit(ctx, segs[0].chord, { strength: 0.7 });
  layerBass(ctx, segs, 'groove', 0.62);
  layerKick(ctx, segs, 'half', 0.34);
  layerEP(ctx, segs, r.pick(['roll', 'pulse', 'thumb']), { vel: 0.54, bright: 0.45, hold: 1.1 });
  layerHat(ctx, segs, 'o', 0.2);
  layerPluck(ctx, segs, r.pick(['c', 'd']), { vel: 0.28 });
  score.cutoff.push({ t: ctx.t(0), hz: 1000 }, { t: ctx.t(bars * 2), hz: 1500 }, { t: ctx.t(bars * 4), hz: 1100 });
  for (let b = 0; b + 4 <= bars; b += 8) {
    const q = phraseAt(ctx, segs, b + 4, { rhythm: RHYTHMS.long, ending: 'closed', lo: 64, hi: 84 });
    playPhrase(ctx, segs, b + 4, q, { inst: 'bell', vel: 0.4 });
  }
}

function arrangeBusy(ctx, segs) {
  const { r, score } = ctx;
  const bars = segs.length;
  layerPad(ctx, segs, { vel: 0.46, att: 0.25, rel: 0.5 });
  if (ctx.opts.hitAtStart !== false) partHit(ctx, segs[0].chord, { strength: 0.8 });
  layerBass(ctx, segs, r.pick(['drive1', 'drive2']), 0.62);
  layerEP(ctx, segs, r.pick(['sixteenths', 'run16']), { vel: 0.5, bright: 0.5, hold: 0.7 });
  layerHat(ctx, segs, '16', 0.2, { hat: true });
  layerKick(ctx, segs, 'four', 0.46);
  layerPluck(ctx, segs, r.pick(['a', 'b']), { vel: 0.34 });
  score.cutoff.push({ t: ctx.t(0), hz: 1200 }, { t: ctx.t(bars * 4), hz: 1900 });
  for (let b = 0; b < bars; b += 4) {
    const q = phraseAt(ctx, segs, b, { rhythm: RHYTHMS.lift, ending: 'open', lo: 66, hi: 86 });
    playPhrase(ctx, segs, b, q, { vel: 0.46 });
    if (b + 3 < bars) playPhrase(ctx, segs, b + 2, phraseAt(ctx, segs, b + 2, { rhythm: RHYTHMS.lift, ending: 'closed', lo: 66, hi: 86 }), { vel: 0.46 });
    if (segs[b + 3]) layerFill(ctx, segs[b + 3], 1, 0.3);
  }
}

function arrangeCalm(ctx, segs) {
  const { r, score } = ctx;
  const bars = segs.length;
  layerPad(ctx, segs, { vel: 0.56, att: 0.8, rel: 1.0, center: 59 });
  if (ctx.opts.hitAtStart !== false) partHit(ctx, segs[0].chord, { strength: 0.5 });
  layerBass(ctx, segs, 'whole', 0.44);
  layerKick(ctx, sl(segs, 2, bars), 'one', 0.28);
  layerHat(ctx, segs, 'q', 0.12, { hat: true });
  score.cutoff.push({ t: ctx.t(0), hz: 700 }, { t: ctx.t(bars * 2), hz: 1100 }, { t: ctx.t(bars * 4), hz: 750 });
  for (let b = 0; b < bars; b++) {
    if (b % 2 === 0) layerEP(ctx, sl(segs, b, b + 1), r.pick(['floaty', 'bounce']), { vel: 0.42, bright: 0.32, hold: 1.4 });
    if (b % 4 === 3) {
      const q = phraseAt(ctx, segs, b - 1, { rhythm: RHYTHMS.sparse, ending: 'open', lo: 64, hi: 82 });
      playPhrase(ctx, segs, b - 1, q, { inst: 'bell', vel: 0.32 });
    }
  }
}

function arrangeLift(ctx, segs) {
  const { score } = ctx;
  const bars = segs.length;
  layerPad(ctx, segs, { vel: 0.6, att: 0.3, rel: 0.6 });
  if (ctx.opts.hitAtStart !== false) partHit(ctx, segs[0].chord, { strength: 0.9 });
  layerBass(ctx, segs, 'drive1', 0.66);
  score.cutoff.push({ t: ctx.t(0), hz: 1000 }, { t: ctx.t(bars * 4), hz: 2400 });
  for (let b = 0; b < bars; b++) {
    const g = b / Math.max(1, bars - 1);
    const sub = sl(segs, b, b + 1);
    layerEP(ctx, sub, g < 0.4 ? 'roll' : g < 0.75 ? 'wave' : 'run16', { vel: 0.5 + 0.18 * g, bright: 0.48 + 0.2 * g });
    layerHat(ctx, sub, g > 0.6 ? '16' : '8', 0.2 + 0.14 * g, { hat: g > 0.6 });
    layerKick(ctx, sub, 'four', 0.34 + 0.16 * g);
    if (g > 0.25) layerPluck(ctx, sub, 'c', { vel: 0.3 + 0.1 * g });
    if (b % 4 === 0) {
      const q = phraseAt(ctx, segs, b, { rhythm: RHYTHMS.hook, ending: 'open', lo: 66 + Math.round(6 * g), hi: 88, contour: 0.5 });
      playPhrase(ctx, segs, b, q, { inst: g > 0.5 ? 'bell' : 'pluck', vel: 0.46 + 0.12 * g });
    }
  }
}

/** a minor tension on a low pedal with a driving 8th-note pulse, a rising filter and shaker, that resolves to major for the last bars (at `resolveAt` seconds, else the last 28 %) */
function arrangeTense(ctx) {
  const { r, score, nb, sec } = ctx;
  const bars = Math.floor(nb / 4) + (nb % 4 ? 1 : 0);
  const R = sec.resolveAt !== undefined ? Math.max(1, Math.min(bars - 1, Math.round((sec.end - sec.resolveAt) / (4 * BEAT)))) : Math.max(2, Math.min(10, Math.round(bars * 0.28)));
  const T = bars - R;
  const minorIds = ['i', 'bVI', 'iv', 'V'];
  const tSegs = [];
  for (let b = 0; b < T; b++) tSegs.push({ b0: b * 4, nb: 4, chord: CHORDS[minorIds[Math.floor(b / 2) % 4]], bar: b });
  const rest = majorSegs(nb - T * 4, { last: ctx.isLast, startBar: 0 }).map((s) => ({ ...s, b0: s.b0 + T * 4, bar: s.bar + T }));
  const t0 = ctx.t(0);
  const resolveAt = ctx.t(T * 4);
  const D2 = 38;
  if (T > 0 && ctx.opts.hitAtStart !== false) partHit(ctx, CHORDS.i, { strength: 0.9, minor: true });
  // low pedal under the tension and the first bars of the resolution
  if (T > 0) {
    score.add('drone', t0, { f: midiToHz(D2), dur: (T + Math.min(3, R)) * 4 * BEAT, vel: 0.8, att: 1.5, rel: 3, amp: 0.07 });
    score.add('drone', t0, { f: midiToHz(D2 + 12), dur: T * 4 * BEAT, vel: 0.4, att: 2, rel: 2, amp: 0.05, pan: 0.1 });
  }
  layerPad(ctx, tSegs, { vel: 0.56, att: 0.6, rel: 0.8, lo: 50, hi: 70, center: 58 });
  score.cutoff.push({ t: t0, hz: 420 }, { t: ctx.t(T * 4 * 0.5), hz: 1000 }, { t: resolveAt - 0.01, hz: 2200 }, { t: resolveAt + 1.5, hz: 1600 }, { t: sec.end, hz: 1400 });
  // the minor pulse: 8ths on D, growing; the pedal underneath
  for (let b = 0; b < T; b++) {
    const g = b / Math.max(1, T - 1);
    const vel = 0.26 + 0.38 * g;
    for (let k = 0; k < 8; k++) {
      const oct = k === 7 && b % 2 ? 7 : k === 3 && b % 4 === 3 ? 12 : 0;
      note(ctx, 'pluck', b * 4 + k * 0.5, 0.36, 50 + oct, vel * (k === 0 ? 1 : k % 2 ? 0.55 : 0.8), { tau: 0.15, ratio: 2, I0: 0.7, amp: 0.22, pan: 0.05, hum: 2 });
    }
  }
  // restrained colour: single long e-piano notes, a heartbeat, shaker and hat building to 16ths
  for (let b = 4; b < T; b += 2) note(ctx, 'epiano', b * 4 + 2, 3, r.pick([57, 62, 65, 69]), 0.3 + 0.2 * (b / T), { bright: 0.3, tau: 2.2, pan: r.range(-0.3, 0.3), hum: 6 });
  for (let b = 0; b < T; b++) {
    const g = b / Math.max(1, T);
    const one = tSegs.slice(b, b + 1);
    layerKick(ctx, one, b < 3 ? 'one' : 'four', (b < 3 ? 0.28 : 0.3) + 0.14 * g);
    if (b < 4) layerHat(ctx, one, 'o', 0.14 + 0.08 * g);
    else if (b < T * 0.6) layerHat(ctx, one, '8', 0.16 + 0.12 * g);
    else layerHat(ctx, one, '16', 0.16 + 0.14 * g, { hat: true });
    if (b % 4 === 3) layerFill(ctx, tSegs[b], 1, 0.3);
  }
  if (T >= 6) {
    const swell = Math.min(T, 4) * 4 * BEAT;
    score.add('sweep', resolveAt - swell, { dur: swell - 0.012, f0: 400, f1: 6500, pow: 2.4, q: 1.1, vel: 0.5, amp: 0.3 });
  }
  // the resolution: the groove arrives on the downbeat, bright and major
  if (rest.length) partHit(ctx, rest[0].chord, { beat: T * 4, strength: 1 });
  layerPad(ctx, rest, { vel: 0.74, att: 0.2, rel: 0.7, lo: 50, hi: 73, center: 61 });
  layerBass(ctx, rest, 'drive1', 0.72);
  layerEP(ctx, rest, r.pick(['wave', 'thumb']), { vel: 0.62, bright: 0.58 });
  layerHat(ctx, rest, '8', 0.27);
  layerHat(ctx, rest, '16', 0.1, { hat: true });
  layerKick(ctx, rest, 'four', 0.46);
  layerPluck(ctx, rest, 'a', { vel: 0.36 });
  const m1 = phraseAt(ctx, rest, 0, { rhythm: RHYTHMS.hook, ending: 'open', lo: 69, hi: 86, contour: 0.4 });
  const m2 = phraseAt(ctx, rest, 2, { rhythm: RHYTHMS.hook, ending: 'closed', lo: 69, hi: 86 });
  for (let q = 0; q + 1 < rest.length; q += 4) {
    playPhrase(ctx, rest, q, m1, { inst: 'bell', vel: 0.5 });
    if (q + 3 < rest.length) playPhrase(ctx, rest, q + 2, m2, { inst: 'pluck', vel: 0.5 });
  }
}

/**
 * A short sparse start, the landing on the title (a hit in the sfx plan, else two beats in), then the layers join bar by bar and a riser leads out.
 */
function arrangeRise(ctx, landingAbs) {
  const { r, score, sec } = ctx;
  const L = sec.end - sec.start;
  const lt = landingAbs !== null && landingAbs > sec.start && landingAbs < sec.end ? landingAbs - sec.start : 1.0;
  const landBeats = Math.max(1, Math.min(ctx.nb - 2, Math.ceil(lt / BEAT - 0.15)));
  const post = ctx.nb - landBeats;
  const pre = landBeats * BEAT;
  const tLand = ctx.t(landBeats);
  // before the landing: a bare fifth swelling out of silence, a rising sweep and a roll of sixteenths
  score.add('pad', ctx.t(0), { f: midiToHz(50), dur: pre + 0.1, vel: 0.5, att: Math.max(0.3, pre * 0.9), rel: 0.3, pan: -0.2, sub: true });
  score.add('pad', ctx.t(0), { f: midiToHz(57), dur: pre + 0.1, vel: 0.42, att: Math.max(0.3, pre * 0.9), rel: 0.3, pan: 0.2 });
  score.cutoff.push({ t: ctx.t(0), hz: 300 }, { t: tLand, hz: 1500 });
  if (pre >= 0.6) score.add('sweep', ctx.t(0) + 0.1, { dur: pre - 0.1 - 0.012, f0: 300, f1: 5200, pow: 2.4, q: 1, vel: 0.4, amp: 0.3 });
  const rollBeats = Math.min(landBeats, 2);
  for (let k = 0; k < rollBeats * 4; k++) note(ctx, 'hat', landBeats - rollBeats + k * 0.25, 0.2, 60, 0.12 + 0.34 * (k / (rollBeats * 4)), { tau: 0.02, att: 0.0006, pan: k % 2 ? 0.4 : -0.4 });
  if (landBeats >= 4) for (let k = 0; k < 3; k++) note(ctx, 'epiano', 1 + k * 1.5, 3, [62, 69, 66][k], 0.34 + 0.05 * k, { bright: 0.3, tau: 2.2, pan: k % 2 ? 0.3 : -0.3, hum: 6 });
  // bars counted back from the end: the last is V (it leads into the next section's first chord), before it IV, vi, I; a short first bar is the tonic
  const backIds = ['V', 'IV', 'vi', 'I'];
  const segs = [];
  const front = post % 4;
  const lens = [...(front ? [front] : []), ...Array(Math.floor(post / 4)).fill(4)];
  let at = landBeats;
  lens.forEach((n, i) => {
    const fromEnd = lens.length - 1 - i;
    const id = (i === 0 && front) || lens.length === 1 ? 'I' : backIds[fromEnd % 4];
    segs.push({ b0: at, nb: n, chord: CHORDS[id], bar: i });
    at += n;
  });
  // the landing: the full chord on the beat; then the layers join one bar at a time
  partHit(ctx, CHORDS.I, { beat: landBeats, strength: 1 });
  layerPad(ctx, segs, { vel: 0.7, att: 0.15, rel: 0.6, lo: 50, hi: 73, center: 61 });
  segs.forEach((s, i) => {
    const one = [s];
    layerBass(ctx, one, i === 0 ? 'groove' : 'drive1', 0.72);
    layerKick(ctx, one, 'four', 0.42);
    if (i >= 0) layerEP(ctx, one, i === 0 ? 'roll' : r.pick(['wave', 'thumb']), { vel: 0.56 + 0.04 * i, bright: 0.56 });
    if (i >= 1) layerHat(ctx, one, '8', 0.24);
    if (i >= 1) layerPluck(ctx, one, 'c', { vel: 0.32 });
    if (i >= 2) layerHat(ctx, one, '16', 0.1, { hat: true });
  });
  if (segs.length >= 2) {
    const ph = phraseAt(ctx, segs, 1, { rhythm: RHYTHMS.hook, ending: 'open', lo: 69, hi: 86, contour: 0.4 });
    playPhrase(ctx, segs, 1, ph, { inst: 'bell', vel: 0.5 });
  }
  void L;
}

const ARRANGE = { steady: arrangeSteady, curious: arrangeCurious, resolve: arrangeResolve, warm: arrangeWarm, busy: arrangeBusy, calm: arrangeCalm, lift: arrangeLift };

/* ------------------------------------------------------------ transitions: a short riser that climaxes on the beat the scene lands */
function overlayTransitions(score, transitions, sections, duration) {
  for (const tr of transitions) {
    const at = Math.round(tr.at / BEAT) * BEAT;
    if (at <= 0 || at > duration) continue;
    const part = PART_KINDS.includes(tr.kind);
    const rb = part ? 2 : 1;
    const t0 = at - rb * BEAT;
    if (t0 < 0) continue;
    score.add('sweep', t0, { dur: rb * BEAT - 0.012, f0: part ? 500 : 700, f1: part ? 7000 : 6000, pow: 2.2, q: 1.1, vel: part ? 0.55 : 0.36, amp: 0.3 });
    for (let k = 0; k < rb * 4; k++) score.add('hat', t0 + k * 0.125, { f: 6000, dur: 0.2, vel: (part ? 0.14 : 0.1) + (part ? 0.34 : 0.26) * (k / (rb * 4)), tau: 0.02, att: 0.0006, pan: k % 2 ? 0.4 : -0.4 });
    if (!part) {
      // a step inside a part: a small accent on the beat it lands (the part changes have their hit in the section itself)
      const sec = sections.find((s) => at >= s.start && at < s.end);
      score.add('kick', at, { kf: 42, dur: 0.4, vel: 0.5, amp: 0.5, tau: 0.12 });
      score.add('bell', at, { f: midiToHz(sec?.mood === 'tense-resolve' ? 69 : 86), dur: 1, vel: 0.32, tau: 0.5, pan: 0.2 });
    }
  }
}

/* ------------------------------------------------------------ public */
/**
 * plan: [{id,start,end,mood,landing?,resolveAt?}]; opts: { seed, hits: [seconds of 'hit' cues in the sfx plan], transitions: [{at, kind, dur}], duration }
 * returns { events, cutoff, sections }
 */
export function composeMusic(plan, opts = {}) {
  const o = { seed: 7, hits: [], transitions: null, ...opts };
  const score = new Score(o.seed);
  const sections = [];
  plan.forEach((sec0, idx) => {
    const mood = moodOf(sec0.mood);
    const sec = { ...sec0, mood };
    const ctx = makeCtx(sec, idx, plan, score, o);
    const info = { id: sec.id, start: sec.start, end: sec.end, mood, asked: sec0.mood, bars: ctx.nb / 4 };
    if (ctx.nb < 2) {
      sections.push({ ...info, skipped: 'shorter than two beats' });
      return;
    }
    if (mood === 'rise') {
      const hit = o.hits.find((h) => h >= sec.start - 1e-6 && h < sec.end - 1);
      const landing = sec0.landing ?? hit ?? null;
      arrangeRise(ctx, landing);
      info.landing = landing;
    } else if (mood === 'tense-resolve') {
      arrangeTense(ctx);
    } else {
      const finalBeats = ctx.isLast ? Math.max(4, Math.min(8, 2 * Math.round((ctx.nb * 0.38) / 2))) : 0;
      const segs = majorSegs(ctx.nb, { last: ctx.isLast, finalBeats });
      ARRANGE[mood](ctx, segs);
      info.chords = segs.map((s) => s.chord.name);
    }
    sections.push(info);
  });
  const trans = o.transitions ?? plan.slice(1).map((s) => ({ at: s.start, kind: 'wipe', dur: 0.45 }));
  overlayTransitions(score, trans, sections, o.duration ?? plan[plan.length - 1].end);
  const events = score.events.sort((a, b) => a.t - b.t || a.n - b.n);
  const cutoff = score.cutoff.sort((a, b) => a.t - b.t);
  return { events, cutoff, sections };
}
