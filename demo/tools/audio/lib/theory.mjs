/* Harmony for the music: one key (D major) so that the pitched sound effects always agree with the bed.
   Chords are built from pitch classes; voicings are chosen by small voice-leading searches; motifs are drawn from the major pentatonic
   and anchored on chord tones at the strong beats, so whatever the seed picks is consonant. */
import { midiToHz } from './dsp.mjs';

export const KEY = { name: 'D major', tonic: 2, hz: midiToHz(62) };
export const pc = (n) => ((n % 12) + 12) % 12;
export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (m) => `${NOTE_NAMES[pc(m)]}${Math.floor(m / 12) - 1}`;

const T = KEY.tonic;
const PENTA_PCS = [0, 2, 4, 7, 9].map((x) => pc(T + x));
const MAJOR_PCS = [0, 2, 4, 5, 7, 9, 11].map((x) => pc(T + x));
export const inKey = (m) => MAJOR_PCS.includes(pc(m));

/* chord(rootOffset from the tonic, 'maj' | 'min', extra semitone offsets above the root) */
const chord = (id, off, quality, extra = [], name) => {
  const root = pc(T + off);
  const third = quality === 'maj' ? 4 : 3;
  return { id, name: name ?? id, root, quality, tones: [root, pc(root + third), pc(root + 7), ...extra.map((e) => pc(root + e))], extra };
};

export const CHORDS = {
  I: chord('I', 0, 'maj', [2], 'D(add9)'),
  Imaj7: chord('Imaj7', 0, 'maj', [11], 'Dmaj7'),
  ii: chord('ii', 2, 'min', [10], 'Em7'),
  iii: chord('iii', 4, 'min', [10], 'F#m7'),
  IV: chord('IV', 5, 'maj', [2], 'G(add9)'),
  IVmaj7: chord('IVmaj7', 5, 'maj', [11], 'Gmaj7'),
  V: chord('V', 7, 'maj', [2], 'A(add9)'),
  V7: chord('V7', 7, 'maj', [10], 'A7'),
  vi: chord('vi', 9, 'min', [10], 'Bm7'),
  // the parallel minor, for tension
  i: chord('i', 0, 'min', [2], 'Dm(add9)'),
  bVI: chord('bVI', 8, 'maj', [11], 'Bbmaj7'),
  iv: chord('iv', 5, 'min', [10], 'Gm7'),
  bVII: chord('bVII', 10, 'maj', [2], 'C(add9)'),
};

/** MIDI notes in [lo, hi] whose pitch class is in the set, ascending */
export function notesIn(pcs, lo, hi) {
  const out = [];
  for (let m = lo; m <= hi; m++) if (pcs.includes(pc(m))) out.push(m);
  return out;
}
export const pentaNotes = (lo, hi) => notesIn(PENTA_PCS, lo, hi);
export const scaleNotes = (lo, hi) => notesIn(MAJOR_PCS, lo, hi);

/** a close, smooth voicing of `tones` (pitch classes) inside [lo, hi], moving as little as possible from `prev` (an array of MIDI notes) */
export function voice(tones, { lo = 50, hi = 74, prev = null, center = 62, minGap = 3 } = {}) {
  const cand = tones.map((p) => notesIn([p], lo, hi));
  let best = null;
  let bestCost = Infinity;
  const pick = new Array(tones.length);
  const rec = (k) => {
    if (k === tones.length) {
      const notes = pick.slice().sort((a, b) => a - b);
      for (let i = 1; i < notes.length; i++) if (notes[i] - notes[i - 1] < (notes[i - 1] >= 60 ? minGap - 1 : minGap)) return;
      if (notes[notes.length - 1] - notes[0] > 17) return;
      let cost = 0;
      if (prev) {
        const m = Math.min(prev.length, notes.length);
        for (let i = 0; i < m; i++) cost += Math.abs(notes[notes.length - 1 - i] - prev[prev.length - 1 - i]);
      }
      const mean = notes.reduce((s, x) => s + x, 0) / notes.length;
      cost += 0.6 * Math.abs(mean - center);
      if (pc(notes[0]) !== tones[0]) cost += 2.5; // prefer the root at the bottom
      if (cost < bestCost - 1e-9) {
        bestCost = cost;
        best = notes;
      }
      return;
    }
    for (const n of cand[k]) {
      pick[k] = n;
      rec(k + 1);
    }
  };
  rec(0);
  if (!best) best = cand.map((c) => c[0] ?? lo).sort((a, b) => a - b);
  return best;
}

/** a bass note for a root pitch class, near `prev`, inside [35, 47] (B1 to B2) */
export function bassNote(rootPc, prev = 40, lo = 35, hi = 47) {
  let best = lo;
  let bd = Infinity;
  for (const n of notesIn([rootPc], lo, hi)) {
    const d = Math.abs(n - prev);
    if (d < bd) {
      bd = d;
      best = n;
    }
  }
  return best;
}

/** the chord tones as MIDI notes in a window, ascending (an arpeggio ladder) */
export const ladder = (chordObj, lo, hi) => notesIn(chordObj.tones, lo, hi);

/* ------------------------------------------------------------ motifs */
/** rhythms for a two-bar phrase, as [start, length] in eighth notes (16 slots) */
export const RHYTHMS = {
  hook: [[0, 3], [3, 1], [4, 2], [6, 2], [8, 3], [11, 1], [12, 4]],
  walk: [[0, 2], [2, 2], [4, 3], [7, 1], [8, 2], [10, 2], [12, 4]],
  long: [[0, 4], [4, 2], [6, 2], [8, 4], [12, 2], [14, 2]],
  sparse: [[0, 6], [8, 6]],
  lift: [[1, 2], [3, 2], [5, 3], [9, 2], [11, 2], [13, 3]],
  dotted: [[0, 1], [2, 2], [4, 4], [8, 1], [10, 2], [12, 4]],
  question: [[0, 2], [3, 1], [4, 4], [10, 2], [12, 4]],
  air: [[2, 2], [6, 2], [10, 2], [14, 2]],
};

/**
 * A two-bar phrase: notes on a pentatonic ladder; strong beats (1 and 3) land on chord tones of the chord sounding at that moment (chordAt(step), step in eighths).
 * ending 'open' stops on the 9th or the 5th, 'closed' on the root or the third.
 */
export function makePhrase(r, { rhythm, chordAt, chords, lo = 64, hi = 83, start = null, ending = 'closed', contour = 0, leap = 0.12 }) {
  const at = chordAt ?? ((s) => chords[s >= 8 ? 1 : 0]);
  const ladderAll = pentaNotes(lo, hi);
  let prev = start ?? r.pick(notesIn(at(0).tones, lo + 2, lo + 10));
  const notes = [];
  const rhy = rhythm;
  rhy.forEach(([s, len], idx) => {
    const ch = at(s);
    const strong = s % 8 === 0 || s % 8 === 4;
    const last = idx === rhy.length - 1;
    let allow;
    if (last) {
      const wanted = ending === 'open' ? [pc(ch.root + 2), pc(ch.root + 7)] : [ch.root, ch.tones[1]];
      allow = ladderAll.filter((m) => wanted.includes(pc(m)));
      if (!allow.length) allow = ladderAll.filter((m) => ch.tones.includes(pc(m)));
    } else if (strong) {
      allow = ladderAll.filter((m) => ch.tones.includes(pc(m)));
    } else {
      allow = ladderAll;
    }
    const weights = allow.map((m) => {
      const d = Math.abs(m - prev);
      if (d === 0) return idx > 1 && notes[idx - 1]?.midi === notes[idx - 2]?.midi ? 0.02 : 0.35;
      let w = 1 / (1 + Math.pow(d, 1.7));
      if (d > 7) w *= leap;
      if (contour > 0 && m > prev) w *= 1 + contour;
      if (contour < 0 && m < prev) w *= 1 - contour;
      return w;
    });
    const m = allow[r.weighted(weights)];
    notes.push({ step: s, len, midi: m, vel: strong ? 0.9 : 0.72 });
    prev = m;
  });
  return notes;
}
