/* Sound for scene 1 (the title) and, as `AT`, the schedule the scene plays to: absolute video times, each on the word of the recorded voice that names it (render/voice.js; S01 is
   "Pareeksha Hub, built for examinations at scale. How it's built, one candidate's journey, then we break it."), so the picture and the sound follow the voice. The scene
   (scenes/s01.js) imports `AT` from here; the audio builder reads `sfx`.
   The title lands on a hit as the name is said; a scan line reads the answer sheet from "built" to "scale", with a sweep and a tick every other row; the three parts of the film are
   three bells, left to right, each on its key word ("built", "journey", "break"). */
import { when, whenEnd } from '../voice.js';

const ID = 'S01';
const r3 = (t) => Math.round(t * 1000) / 1000;

export const AT = {
  /** entrances start just before the first frame, so that frame is already moving */
  seal: -0.1,
  kicker: -0.06,
  title: -0.1,
  /** what the platform is: its name for itself comes in on "Hub", its scope (an examination, from application to result) on "examinations" */
  lede: [r3(when(ID, 'hub')), r3(when(ID, 'examinations'))],
  /** the scan line reads the sheet, top to bottom, from "built for" until the last row lands as "scale" ends */
  scan: [r3(when(ID, 'built')), r3(whenEnd(ID, 'scale') + 0.05)],
  /** the row of three answers arrives as "How" is said, ready for "built" */
  strip: r3(when(ID, 'how') - 0.08),
  /** and each is marked on its key word: "built", "journey", "break" */
  parts: [when(ID, 'built', 1), when(ID, 'journey'), when(ID, 'break')].map((t) => r3(t + 0.03)),
};

/** where the scan line is, as a fraction of its sweep, as it crosses each of the sheet's 15 rows (same ease and geometry as scenes/s01.js) */
const U = [0.064, 0.154, 0.224, 0.286, 0.343, 0.397, 0.449, 0.5, 0.551, 0.603, 0.657, 0.714, 0.776, 0.846, 0.936];
const rowAt = (r) => r3(AT.scan[0] + U[r] * (AT.scan[1] - AT.scan[0]) + 0.06);

export const sfx = [
  { t: r3(when(ID, 'pareeksha') - 0.03), kind: 'riser', dur: 0.28, gain: 0.45 },
  { t: r3(when(ID, 'pareeksha') - 0.03), kind: 'hit', gain: 0.7 },

  { t: AT.scan[0], kind: 'whoosh', dir: 'down', gain: 0.35, pan: 0.5 },
  ...[2, 4, 6, 8, 10, 12, 14].map((r, i) => ({ t: rowAt(r), kind: 'tick', gain: 0.35, pan: i % 2 ? 0.7 : 0.45 })),

  { t: r3(AT.parts[0] + 0.05), kind: 'ding', gain: 0.8, pan: -0.4 },
  { t: r3(AT.parts[1] + 0.05), kind: 'ding', gain: 0.8, pan: 0 },
  { t: r3(AT.parts[2] + 0.05), kind: 'ding', gain: 0.9, pan: 0.4 },
];
