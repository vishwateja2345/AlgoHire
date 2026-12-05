/* Beat 4, Card: the moments of the picture, placed on the words of the recording (voice.js), and the sound that goes with them.
   `K` holds absolute video times: scenes/beats/b04.js draws each moment and the cues below land on the same frames. */
import { BEAT_START } from '../cues.js';
import { when, whenEnd } from '../voice.js';

const T = BEAT_START[3];
const L = 'S03.04'; // "Replacement cards go first. A replaced card stops verifying instantly."

/** the footage is edited. cand-card (the QR code) plays at SPEED times until the cut, placed so that its real click on "Show QR code" (recorded second A_CLICK) falls just before "A replaced card";
 *  verify-card then plays at x1 (the click is the point), placed so that its real click on "Check this card" (B_CLICK) falls inside "verifying" and the real result (B_RESULT) just before "instantly" */
export const SPEED = 1.5;
export const A_CLICK = 2.134;
export const B_CLICK = 5.32;
export const B_RESULT = 5.457;
const CLICK1 = when(L, 'A') - 0.4;
const CUT = when(L, 'stops') - 0.05;
const CLICK2 = when(L, 'verifying') + 0.37;
export const FA = A_CLICK - (CLICK1 - T + 0.2) * SPEED;
export const FB = B_CLICK - (CLICK2 - CUT);

export const K = {
  count0: T + 0.2, // 1,514 and 414 count up ...
  count1: when(L, 'first'), // ... and are counted as "first" begins
  rep: when(L, 'Replacement'), // the replacement card enters the priority lane
  go: when(L, 'go') - 0.1, // it overtakes the bulk cards ...
  gate: when(L, 'first') + 0.05, // ... and is first through the gate
  click1: CLICK1, // the real click on "Show QR code"
  qr: when(L, 'replaced') - 0.1, // the QR code is outlined
  qrEnd: CUT - 0.1,
  swap: when(L, 'replaced'), // the numbers make way for the replaced card and the current card
  cut: CUT, // the public page that checks a card
  invalid: when(L, 'stops'), // the replaced card reads INVALID
  click2: CLICK2, // the real click on "Check this card"
  result: CLICK2 + (B_RESULT - B_CLICK), // the real banner is on screen
  valid: when(L, 'instantly'), // the current card reads VALID
  callout2: whenEnd(L, 'instantly') - 0.2, // the real banner is outlined
};

export const sfx = [
  { t: K.count0 + 0.05, kind: 'count', gain: 0.45, pan: 0.5 },
  { t: K.go, kind: 'whoosh', dir: 'lr', gain: 0.6 },
  { t: K.gate, kind: 'ding', gain: 0.55, pan: 0.3 },
  { t: K.click1, kind: 'click', gain: 0.7, pan: -0.4 },
  { t: K.invalid, kind: 'deny', gain: 0.7, pan: 0.4 },
  { t: K.invalid, kind: 'stamp', gain: 0.8, pan: 0.4 },
  { t: K.click2, kind: 'click', gain: 0.7, pan: -0.4 },
  { t: K.valid, kind: 'stamp', gain: 0.9, pan: 0.4 },
  { t: K.valid + 0.08, kind: 'ding', gain: 0.5, pan: 0.4 },
];
