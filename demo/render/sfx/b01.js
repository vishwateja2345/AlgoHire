/* Beat 1, Apply: the moments of the picture, placed on the words of the recording (voice.js), and the sound that goes with them.
   `K` holds absolute video times: scenes/beats/b01.js draws each moment and the cues below land on the same frames. Nothing here is a guess about the voice. */
import { BEAT_START } from '../cues.js';
import { when, whenEnd } from '../voice.js';

const T = BEAT_START[0];
const L = 'S03.01'; // "A candidate applies. The application and its announcement are saved together."

/** the footage (cand-application) plays at SPEED times; its page starts to scroll at recorded second SCROLL0, which is shown SCROLL_AT seconds into the beat */
export const SCROLL0 = 3.58;
export const SCROLL_AT = 3.2;
export const SPEED = 1.5;

export const K = {
  count0: T + 0.1, // 1,514 starts to count ...
  count1: whenEnd(L, 'applies'), // ... and has counted when "applies" has been said
  callout: when(L, 'applies') - 0.2, // the roll number is outlined (the ring is closed on the word)
  calloutEnd: when(L, 'The') - 0.2,
  app: when(L, 'application'), // the application card appears
  slot: when(L, 'and'), // an outline draws round the place where its announcement will land
  ann: when(L, 'announcement'), // the announcement card appears
  join: when(L, 'are'), // the bracket starts to draw
  flip: when(L, 'saved'), // both cards are marked saved, in the same frame
  tick: when(L, 'together'), // the bubble fills
  scroll: T + SCROLL_AT, // the real page scrolls on to what happens next
};

export const sfx = [
  { t: K.count0 + 0.05, kind: 'count', gain: 0.45, pan: 0.4 },
  { t: when(L, 'applies'), kind: 'pop', gain: 0.45, pan: -0.3 },
  { t: K.app, kind: 'pop', gain: 0.8, pan: 0.3 },
  { t: K.ann, kind: 'pop', gain: 0.8, pan: 0.3 },
  { t: K.flip, kind: 'blip', gain: 0.55, pan: 0.3 },
  { t: K.tick, kind: 'lock', gain: 0.85, pan: 0.3 },
  { t: K.tick + 0.08, kind: 'ding', gain: 0.55, pan: 0.3 },
];
