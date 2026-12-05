/* b09 · Department: the sound of a notification arriving. Times are absolute (seconds of the film) and come from the recorded voice (voice.js), so that sound and
   picture land on the word that names them; K is shared with the scene. Data only (no DOM).
   "The department gets a signed notification, delivered once, acknowledged, with numbered revisions." */
import { BEAT_START } from '../cues.js';
import { lineEnd, when, whenEnd } from '../voice.js';

const L = 'S03.09';
const T0 = BEAT_START[8]; // 81.5
/* the recording (dept-selection): the cursor waits on Deliveries from 10.79 s, clicks at 11.118 s, and the page of deliveries answers at 11.195 s */
export const REC = { flip: 11.195, click: 11.118, type: 3.35, typed: 5.18 };
export const K = {
  t0: T0,
  count: when(L, 'gets') - 0.8, // 7 of 7 counts up on the notification and lands on "gets"
  dept: when(L, 'department'), // "department": Revenue, whom the notification is for
  signed: when(L, 'signed'), // "signed": the signature lands
  note: when(L, 'notification'), // "notification": the page shows it (the red banner)
  t1: when(L, 'delivered'), // "delivered": the page of deliveries answers; first tick
  once: when(L, 'once'), // "once": 1 attempt
  t2: when(L, 'acknowledged'), // "acknowledged": second tick
  t3: when(L, 'numbered'), // "numbered": third tick, the revision on the list
  rev: when(L, 'revisions'), // "revisions": a correction gets a new number
  end: lineEnd(L),
};
K.click = K.t1 - (REC.flip - REC.click); // the click on Deliveries, just before the page answers
K.cutC = whenEnd(L, 'acknowledged') + 0.1; // the real screen goes back to the list, where the revision is
K.typed = K.cutC + (REC.typed - REC.type) / 1.5; // the filter has typed the candidate's roll number (played x1.5)
export const SPEED_C = 1.5;

export const sfx = [
  { t: T0 - 0.1, kind: 'paper', gain: 0.6, pan: 0.3 },
  { t: K.count, kind: 'count', gain: 0.5, pan: 0.3 },
  { t: K.dept, kind: 'pop', gain: 0.4, pan: 0.3 },
  { t: K.signed, kind: 'stamp', gain: 0.8, pan: 0.3 },
  { t: K.note, kind: 'blip', gain: 0.5, pan: -0.2 },
  { t: K.click, kind: 'click', gain: 0.5, pan: -0.2 },
  { t: K.t1, kind: 'ding', gain: 0.7, pan: 0.3 },
  { t: K.t2, kind: 'ding', gain: 0.8, pan: 0.3 },
  { t: K.t3, kind: 'ding', gain: 0.9, pan: 0.3 },
];
