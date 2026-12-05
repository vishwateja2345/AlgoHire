/* Beat 3, Seat: the moments of the picture, placed on the words of the recording (voice.js), and the sound that goes with them.
   `K` holds absolute video times: scenes/beats/b03.js draws each moment and the cues below land on the same frames. */
import { BEAT_START } from '../cues.js';
import { when, whenEnd } from '../voice.js';

const T = BEAT_START[2];
const L = 'S03.03'; // "Seat allocation is repeatable. Recompute it and the results match."

/** the footage (alloc-determinism) plays at SPEED times, placed so that its real click on "Recompute and compare" (recorded second CLICK2) lands on the word "Recompute"
 *  (its click on the "Runs and determinism" tab, CLICK1, then falls on "repeatable": the recording says them at the same pace as the pointer moves) */
export const SPEED = 2;
export const CLICK1 = 4.06; // recorded: the "Runs and determinism" tab
export const CLICK2 = 6.03; // recorded: "Recompute and compare"
export const RESULT = 6.2; // recorded: the real result is on screen
export const FROM = CLICK2 - (when(L, 'Recompute') - T + 0.2) * SPEED;
const foot = (rec) => +(T - 0.2 + (rec - FROM) / SPEED).toFixed(3); // the video time at which a recorded second is shown

export const K = {
  count0: T + 0.2, // the saved run's seats count up as the scene arrives ...
  count1: whenEnd(L, 'allocation'), // ... and are counted when "Seat allocation" has been said
  seated: when(L, 'Seat') - 0.1, // "One seat each" is outlined in the footage
  seatedEnd: when(L, 'repeatable') - 0.05,
  click1: foot(CLICK1), // the real click on the "Runs and determinism" tab
  click2: foot(CLICK2), // the real click on "Recompute and compare"
  fill: foot(RESULT), // the real result arrives
  rcount0: foot(CLICK2) + 0.05, // the recomputed run's seats count up ...
  rcount1: when(L, 'results'), // ... and are counted as "results" is said
  same: when(L, 'results') - 0.1, // the real verdict is outlined; the fingerprints light up in pairs
  stamp: when(L, 'match'), // IDENTICAL
  note: whenEnd(L, 'match'),
};

export const sfx = [
  { t: K.count0 + 0.05, kind: 'count', gain: 0.4, pan: -0.5 },
  { t: K.click1, kind: 'click', gain: 0.7, pan: -0.2 },
  { t: K.click2, kind: 'click', gain: 0.7, pan: -0.2 },
  { t: K.rcount0, kind: 'count', gain: 0.45, pan: 0.5 },
  { t: K.stamp, kind: 'stamp', gain: 0.9 },
  { t: K.stamp + 0.08, kind: 'ding', gain: 0.5 },
];
