/* Beat 2, Pay: the moments of the picture, placed on the words of the recording (voice.js), and the sound that goes with them.
   `K` holds absolute video times: scenes/beats/b02.js draws each moment and the cues below land on the same frames. */
import { BEAT_START } from '../cues.js';
import { when, whenEnd } from '../voice.js';

const T = BEAT_START[1];
const L = 'S03.02'; // "He pays. A repeated bank callback still means one charge."

/** the footage (cand-fee) plays at SPEED times. Its page scrolls to the receipt from recorded second SCROLL0 for SCROLL_LEN recorded seconds;
 *  the receipt is on screen as "charge" is said, so that is where the scroll is placed (and FROM, the recorded second shown at the beat's start, follows from it) */
export const SCROLL0 = 4.23;
export const SCROLL_LEN = 6.54 - 4.23;
export const SPEED = 1.5;
const RECEIPT = whenEnd(L, 'charge') - 0.12;
const SCROLL = RECEIPT - SCROLL_LEN / SPEED;
export const FROM = SCROLL0 - (SCROLL - T + 0.2) * SPEED;

export const K = {
  amount0: T, // the fee counts up ("He pays") ...
  amount1: whenEnd(L, 'pays') + 0.1, // ... and is ₹500 when it has been said
  paid: when(L, 'pays') - 0.1, // "Payment received" is outlined in the footage
  paidEnd: when(L, 'repeated') - 0.05,
  row1: when(L, 'pays'), // the bank's confirmation arrives ...
  rec: whenEnd(L, 'pays') + 0.03, // ... and is recorded
  row2: when(L, 'repeated'), // the same confirmation arrives again ("A repeated")
  ref: when(L, 'repeated') + 0.02, // the payment reference is outlined in the footage
  refEnd: SCROLL - 0.05,
  same0: when(L, 'bank'), // the first reference lights up ...
  same1: when(L, 'callback'), // ... a bar joins it to the second, which lights up as "callback" begins: the same reference
  dup: when(L, 'still'), // marked: seen already, ignored
  books: when(L, 'means'), // the books keep one line
  tick: when(L, 'charge'), // the bubble fills: one charge
  scroll: SCROLL, // the real page scrolls to the receipt
  total: RECEIPT, // the receipt is on screen; the exam's payments count up
};

export const sfx = [
  { t: K.amount0 + 0.05, kind: 'count', gain: 0.45, pan: 0.3 },
  { t: K.row1, kind: 'blip', gain: 0.55, pan: -0.2 },
  { t: K.row2, kind: 'blip', gain: 0.55, pan: -0.2 },
  { t: K.dup, kind: 'deny', gain: 0.6, pan: 0.2 },
  { t: K.tick, kind: 'lock', gain: 0.8 },
  { t: K.tick + 0.08, kind: 'ding', gain: 0.5 },
  { t: K.total, kind: 'count', gain: 0.4, pan: 0.3 },
];
