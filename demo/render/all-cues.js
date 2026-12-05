/* THE film: the walkthrough (render/cues.js) and the tour (render/tour/cues.js) one after the other, as one timeline, so that one mix, one set of chapters and one set of subtitles
   serve both. The tour starts where the walkthrough ends. Plain data, like the two files it joins (mux.mjs --film all reads it). */
import * as walkthrough from './cues.js';
import * as tour from './tour/cues.js';

const OFFSET = walkthrough.DURATION;
const shift = (t) => +(t + OFFSET).toFixed(3);

export const DURATION = +(OFFSET + tour.DURATION).toFixed(3);
export const CUES = [...walkthrough.CUES, ...tour.CUES.map((c) => ({ ...c, at: shift(c.at) }))];
export const CHAPTERS = [...walkthrough.CHAPTERS, ...tour.CHAPTERS.map((c) => ({ ...c, t: shift(c.t) }))];
export const spoken = walkthrough.spoken;
/** where the tour begins in the film, in seconds */
export const TOUR_STARTS = OFFSET;
