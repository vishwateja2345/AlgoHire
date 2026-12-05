/* b10 · Trace: the sound of following one request. Times are absolute (seconds of the film) and come from the recorded voice (voice.js), so that sound and picture land
   on the word that names them; K is shared with the scene. Data only (no DOM).
   "One timeline for the candidate. Every request can be followed across all services." */
import { BEAT_START } from '../cues.js';
import { when } from '../voice.js';

const L = 'S03.10';
const T0 = BEAT_START[9]; // 88
/* the real trace (work/footage/trace.json): when each of its five steps starts, in ms; the first step of each of its four services; its total */
export const TRACE = { steps: [0, 3, 5, 6, 6], services: [0, 5, 6, 6], total: 13 };
export const K = {
  t0: T0,
  count8: when(L, 'timeline') - 0.7, // 8 events count up and land on "timeline"
  mark: when(L, 'candidate'), // the candidate's latest event is marked: this is the whole timeline up to now
  swap: when(L, 'every') - 0.15, // between the two sentences: from the timeline to the request
  note: when(L, 'request'), // "request": the real sentence of the trace is marked
  sweep0: when(L, 'followed'), // "followed": the request is followed from its first step...
};
/* ...and the sweep is paced so that the fourth service (at 6 ms) is reached on "services"; it runs on to the last step: 13 ms, 5 steps, 4 services */
K.sweep1 = K.sweep0 + ((when(L, 'services') - K.sweep0) * TRACE.total) / TRACE.services[3];
/* the recordings: the helpdesk timeline from FROM.timeline (its page scrolls until 8.4 s, played x2) and the control room from FROM.trace (the trace opens) */
export const FROM = { timeline: 5.9, trace: 4.5 };
export const SPEED = 2;

/** the video time at which the followed request reaches `ms` */
export const at = (ms) => K.sweep0 + ((K.sweep1 - K.sweep0) * ms) / TRACE.total;

export const sfx = [
  { t: K.count8, kind: 'count', gain: 0.5, pan: 0.3 },
  { t: K.mark, kind: 'pop', gain: 0.6, pan: -0.2 },
  { t: K.swap - 0.05, kind: 'whoosh', dir: 'rl', gain: 0.45 },
  { t: K.sweep0, kind: 'count', gain: 0.45, pan: 0.1 },
  /* a tick for each step of the request as it is followed */
  ...[...new Set(TRACE.steps)].filter((ms) => ms > 0).map((ms, i) => ({ t: at(ms), kind: 'tick', gain: 0.55 + i * 0.1, pan: 0.2 })),
  { t: at(TRACE.services[3]), kind: 'ding', gain: 0.7, pan: 0.2 }, // 5 steps across 4 services
  { t: K.sweep1, kind: 'ding', gain: 0.9 }, // the whole request: 13 ms
];
