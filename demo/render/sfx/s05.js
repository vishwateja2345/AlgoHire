/* Sound for scene 5 (the close) and, as `AT`, the schedule the scene plays to: absolute video times, each on the word of the recorded voice that names it (render/voice.js; S05 is
   "Multiple rules, multiple failure scenarios, one command. Nothing lost, nothing counted twice."), so the picture and the sound follow the voice. The scene (scenes/s05.js) imports
   `AT` from here; the audio builder reads `sfx`.
   Ten bells as the rules are marked on "rules"; a count for the 22, landing on "scenarios"; the 22 scenarios run to a row of blips on "one command"; a riser and a stamp for VERIFIED;
   a push into the end card on "Nothing", which lands on a thud; a tick for each figure of the recap, a pop for each zero on "lost" and "twice"; and the name signs it off a beat after
   the voice has finished: the emblem lifts and the name rises into the room it leaves, on one chime. */
import { lineEnd, when, whenEnd } from '../voice.js';
import { SCENES } from '../cues.js';

const ID = 'S05';
const r3 = (t) => Math.round(t * 1000) / 1000;
const nothing = when(ID, 'nothing');

export const AT = {
  /** the title block starts as the scan line crosses the scene (the first frame to arrive on is already moving) */
  head: r3(SCENES.s05.start - 0.15),
  /** ten marks, one every 0.07 s: the cascade begins as "rules" is said */
  marks: r3(when(ID, 'rules') - 0.05),
  markEvery: 0.07,
  /** the 22 comes in as "multiple" is said, counts up through "failure scenarios" and lands as "scenarios" ends; its label comes in on the word */
  figure: r3(when(ID, 'multiple', 1)),
  scenarios: [r3(when(ID, 'failure') - 0.04), r3(whenEnd(ID, 'scenarios') - 0.14)],
  scenariosWord: r3(when(ID, 'scenarios') - 0.02),
  /** the 1 lands on "one" and its label on "command"; the 22 scenarios run while that is said */
  one: r3(when(ID, 'one') - 0.04),
  command: r3(when(ID, 'command')),
  runs: [r3(when(ID, 'one') + 0.02), r3(whenEnd(ID, 'command') + 0.06)],
  /** VERIFIED the moment they have all run */
  verdict: r3(whenEnd(ID, 'command') + 0.14),
  /** the end card arrives as "Nothing" is said */
  push: [r3(nothing + 0.1), r3(nothing + 0.45)],
  seal: r3(nothing + 0.24),
  /** "Nothing lost." on "lost", "Nothing counted twice." as the second "nothing" is said */
  tag: [r3(when(ID, 'lost') - 0.04), r3(when(ID, 'nothing', 1) - 0.04)],
  /** the six figures of the recap: four that count as the card arrives, then "0 gaps" on "lost" and "0 duplicates" on "twice" */
  recap: [0, 1, 2, 3].map((i) => r3(nothing + 0.26 + i * 0.06)).concat([r3(when(ID, 'lost')), r3(when(ID, 'twice'))]),
  recapCount: 0.7,
  /** the emblem lifts and the name signs the card off just after the voice has finished: the last thing that lands */
  sign: r3(lineEnd(ID) + 0.3),
  /** the name rises into the room the emblem has left */
  name: r3(lineEnd(ID) + 0.42),
};
/** the end card is complete from here to the end of the film (the wordmark rises in 0.42 s) */
export const DONE = r3(AT.name + 0.42);

export const sfx = [
  ...Array.from({ length: 10 }, (_, i) => ({ t: r3(AT.marks + i * AT.markEvery + 0.04), kind: 'ding', gain: r3(0.45 + i * 0.04), pan: 0.15 })),

  { t: AT.scenarios[0], kind: 'count', gain: 0.5 },
  { t: AT.scenarios[1], kind: 'pop', gain: 0.4, pan: 0.3 },
  { t: r3(AT.one + 0.04), kind: 'pop', gain: 0.5 },
  ...[0, 4, 8, 12, 16, 21].map((i) => ({ t: r3(AT.runs[0] + (i / 21) * (AT.runs[1] - AT.runs[0]) + 0.05), kind: 'blip', gain: 0.4, pan: r3(0.25 + (i / 21) * 0.4) })),

  { t: AT.verdict, kind: 'riser', dur: 0.4, gain: 0.5 },
  { t: AT.verdict, kind: 'stamp', gain: 0.9 },

  { t: AT.push[0], kind: 'whoosh', dir: 'rl', gain: 0.4 },
  { t: r3(AT.seal + 0.08), kind: 'thud', gain: 0.45 },
  ...AT.recap.slice(0, 4).map((t, i) => ({ t: r3(t + 0.06), kind: 'tick', gain: 0.35, pan: r3(-0.6 + i * 0.2) })),
  { t: r3(AT.recap[4] + 0.06), kind: 'pop', gain: 0.55, pan: 0.2 },
  { t: r3(AT.recap[5] + 0.06), kind: 'pop', gain: 0.6, pan: 0.5 },

  { t: AT.sign, kind: 'whoosh', dir: 'up', gain: 0.3 },
  { t: r3(AT.name + 0.1), kind: 'thud', gain: 0.4 },
  { t: r3(AT.name + 0.1), kind: 'chime', gain: 0.8 },
];
