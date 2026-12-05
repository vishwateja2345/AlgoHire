/* b08 · Result: the sound of the minute. Times are absolute (seconds of the film) and come from the recorded voice (voice.js), so that sound and picture land on the
   word that names them; K is shared with the scene. Data only (no DOM).
   "At the announced minute, the seal opens for everyone at once. The candidate sees their rank and selection status." */
import { BEAT_START } from '../cues.js';
import { when } from '../voice.js';

const L = 'S03.08';
const T0 = BEAT_START[7]; // 73.5
export const K = {
  t0: T0,
  ann: when(L, 'announced'), // "announced": the minute being counted to is named
  zero: when(L, 'opens'), // "the seal opens": the ring closes, the seal opens, 1,462 bubbles fill in one frame, the page publishes
  pub: when(L, 'for'), // "for everyone": the report is on screen, published at 10:00 IST
  one: when(L, 'everyone'), // "everyone": 1,462 results, live for everyone at once
  count: when(L, 'candidate'), // "The candidate": the rank starts counting up from the zero
  rank: when(L, 'rank'), // "rank": the count lands on 27
  sel: when(L, 'selection'), // "selection": SELECTED
  cutoff: when(L, 'status'), // "status": the reason: cut-off rank 167, 140 places inside
};

export const sfx = [
  /* the last second, then the swell that ends on zero */
  { t: K.zero - 1, kind: 'tick', gain: 0.6, pan: -0.3 },
  { t: K.zero, kind: 'riser', dur: 1.6, gain: 0.7 },
  /* zero: the seal breaks, everyone's result opens in the same frame; the report's figures count in */
  { t: K.zero, kind: 'seal', gain: 1 },
  { t: K.zero + 0.5, kind: 'count', gain: 0.35, pan: 0.2 },
  /* the rank, the verdict, the reason */
  { t: K.count, kind: 'count', gain: 0.6, pan: -0.25 },
  { t: K.rank, kind: 'hit', gain: 0.55 },
  { t: K.sel, kind: 'stamp', gain: 1 },
  { t: K.sel + 0.05, kind: 'chime', gain: 0.6 },
  { t: K.cutoff, kind: 'count', gain: 0.45, pan: -0.1 },
];
