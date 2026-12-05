/* b07 · Seal: the moments of the picture, each on the word of the recording that names it (voice.js), and the sound that goes with them. Absolute video times; scenes/beats/b07.js draws the same
   moments. The voice says "Marks are normalised across shifts, then sealed until the announced minute." The count of marks is complete on "Marks", the three shifts slide into one from "normalised"
   to "shifts", the padlock closes on "sealed", "until" is written, the real desk shows the minute on "announced" and the minute itself, 10:00, lands on "minute". Data only (no DOM). */
import { when, whenEnd } from '../voice.js';

const ID = 'S03.07';

/** seconds of the recorded clip (results-desk-sealed): the publication gate at rest, then the page scrolls back to its top (`status`, at rest from `top`), and a rest frame to return to (`again`) */
export const FOOT = { gate: 4.6, status: 8.67, top: 9.8, again: 9.85 };

export const K = {
  marks: when(ID, 'marks'), // 1,462 sheets scored
  slide: when(ID, 'normalised'), // the three shifts start to slide together (and the desk's gate is outlined)
  shifts: when(ID, 'shifts'), // ...and are one curve as "shifts" is said
  lock: when(ID, 'sealed'), // the padlock closes
  until: when(ID, 'until'),
  announced: when(ID, 'announced'), // the desk's own line: it goes live at 10:00 IST
  minute: when(ID, 'minute'), // 10:00 IST
  after: whenEnd(ID, 'minute'), // nothing is live until then
};
K.aligned = K.slide + 1.25; // the shifts are one curve
K.cut = K.announced - (FOOT.top - FOOT.status) - 0.05; // the desk's page scrolls back to its top: at rest as "announced" is said
K.live = K.after + 0.05; // "No result is live"
K.loop = K.live + 0.4; // the clip goes back to a rest frame before the pointer opens another tab, behind a cut to a close view of the panel

export const sfx = [
  { t: K.marks - 0.55, kind: 'count', gain: 0.5, pan: -0.4 },
  { t: K.slide, kind: 'whoosh', dir: 'lr', gain: 0.45 },
  { t: K.lock, kind: 'riser', dur: 1.0, gain: 0.6 },
  { t: K.lock, kind: 'lock', gain: 0.8, pan: 0.3 },
  { t: K.lock + 0.02, kind: 'thud', gain: 0.45 },
  { t: K.lock + 0.07, kind: 'stamp', gain: 0.55, pan: 0.3 },
  { t: K.minute, kind: 'tick', gain: 0.65, pan: 0.3 },
];
