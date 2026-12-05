import { N } from './narration.js';
import { VOICE } from './voice-data.js';

/* The timing of the video and the words spoken at each moment. One source for everything that needs to agree: the renderer (what is on screen when),
   the voice-over files, the subtitles and the cue sheet, and the mux that lays a recorded voice over the picture.
   Times are seconds from the start of the video. Plain data: no DOM, so Node can import it too. */

/* The film is fast and goes point to point: every scene is as long as its one idea needs and not a beat longer (DESIGN.md section 7). */
export const DURATION = 147.5;

export const SCENES = {
  s01: { start: 0, end: 8, title: 'Title' },
  s02: { start: 8, end: 34, title: 'Architecture' },
  s03: { start: 34, end: 94.5, title: 'One candidate' },
  s04: { start: 94.5, end: 139.5, title: 'Break it' },
  s05: { start: 139.5, end: 147.5, title: 'Close' },
};

/* ------------------------------------------------------------------ one candidate, ten beats */
export const BEAT_NAMES = ['Apply', 'Pay', 'Seat', 'Card', 'Check-in', 'Sheet', 'Seal', 'Result', 'Department', 'Trace'];
export const BEAT_DUR = [5.5, 5.5, 5, 5.5, 7, 5.5, 5.5, 8, 6.5, 6.5];
export const BEAT_START = BEAT_DUR.reduce((acc, d, i) => (acc.push(i === 0 ? SCENES.s03.start : acc[i - 1] + BEAT_DUR[i - 1]), acc), []);

export const BEAT_IDS = BEAT_NAMES.map((_, i) => `b${String(i + 1).padStart(2, '0')}`);

/* ------------------------------------------------------------------ chapters (the masthead, the player, the mp4's chapter list) and how scenes meet */
/** the parts of the film as the masthead names them (the title and the close have no masthead); its saffron rule is the progress through them */
export const PARTS = [
  { t: SCENES.s02.start, label: 'How it is built' },
  { t: SCENES.s03.start, label: 'One candidate' },
  { t: SCENES.s04.start, label: 'Break it, on purpose' },
];
export const RULE_EDGES = [SCENES.s02.start, SCENES.s03.start, SCENES.s04.start, SCENES.s05.start];
export const CHAPTER_EDGES = [0, SCENES.s02.start, SCENES.s03.start, SCENES.s04.start, SCENES.s05.start, DURATION];
export const CHAPTERS = [
  { t: 0, title: 'Title' },
  { t: SCENES.s02.start, title: 'How it is built' },
  ...BEAT_START.map((t, i) => ({ t, title: `${i + 1}. ${BEAT_NAMES[i]}` })),
  { t: SCENES.s04.start, title: 'Break it, on purpose' },
  { t: SCENES.s05.start, title: 'Ten rules, all holding' },
];
/** how each scene arrives (the engine centres the change on `at`; kinds: wipe, wipeUp, wipeDown, push, rise, zoom, fade, cut): short and carrying momentum.
 *  A saffron scan line opens the architecture and the close, the journey rises in, each step pushes the last one away, and "break it" zooms in. */
export const TRANSITIONS = [
  { to: 's02', at: SCENES.s02.start, kind: 'wipe', dur: 0.45 },
  { to: 'b01', at: SCENES.s03.start, kind: 'rise', dur: 0.4 },
  ...BEAT_IDS.slice(1).map((id, i) => ({ to: id, at: BEAT_START[i + 1], kind: 'push', dur: 0.3 })),
  { to: 's04', at: SCENES.s04.start, kind: 'zoom', dur: 0.4 },
  { to: 's05', at: SCENES.s05.start, kind: 'wipe', dur: 0.45 },
];
/** the sections of the music: it follows the picture (the audio builder reads this) */
export const MUSIC_PLAN = [
  { id: 'intro', start: SCENES.s01.start, end: SCENES.s01.end, mood: 'rise' },
  { id: 'built', start: SCENES.s02.start, end: SCENES.s02.end, mood: 'curious' },
  { id: 'journey', start: SCENES.s03.start, end: SCENES.s03.end, mood: 'steady' },
  { id: 'break', start: SCENES.s04.start, end: SCENES.s04.end, mood: 'tense-resolve' },
  { id: 'close', start: SCENES.s05.start, end: DURATION, mood: 'resolve' },
];

/* ------------------------------------------------------------------ scenario 4, live
   The run was recorded once (tools/scenario-live.mjs): its terminal lines, the card counts and the worker's deaths all carry the moment they happened,
   in seconds since the command started ("capture time"). The video plays that run in real time, from the moment its first line appeared. */
export const S4 = {
  /** video time at which capture time `c0` is shown */
  v0: SCENES.s04.start + 5.0,
  c0: 2.4,
  /** the wait for the platform-wide checks was 15 s of silence: it is played eight times faster (and labelled) */
  waitFrom: 33.5,
  waitTo: 48.9,
  waitSpeed: 8,
  /** when the card worker's container died (Docker's events), in capture time */
  kills: [10.1, 18.9, 22.8],
  /** when the release started and finished */
  release: 8.3,
  finish: 32.3,
};
/** capture time (s) -> video time (s) */
export const capToVideo = (c) => {
  if (c <= S4.waitFrom) return S4.v0 + (c - S4.c0);
  const afterWait = S4.v0 + (S4.waitFrom - S4.c0) + (S4.waitTo - S4.waitFrom) / S4.waitSpeed;
  if (c <= S4.waitTo) return S4.v0 + (S4.waitFrom - S4.c0) + (c - S4.waitFrom) / S4.waitSpeed;
  return afterWait + (c - S4.waitTo);
};

/* ------------------------------------------------------------------ the voice-over
   The words of every cue are in narration.js (one paragraph of the pasteable script each). Each cue is one clip of speech, generated on its own (or cut out of one long recording by tools/voice-fit.mjs) so that it lands on its picture.
   `at` is where the clip starts; `slot` is the longest it may run before it collides with the next picture. Written for a brisk 2.6 to 2.8 words a second;
   every line fits its slot down to about 2.3 words a second. Numbers are spelled out, names have a phonetic form in `say`.
   Lines start 0.3 s into their picture and end before it does: the film is fast and nothing waits for the voice. */
const cue = (id, at, slot) => ({ id, at: +at.toFixed(2), slot, text: N[id] });
/** the start of a line such that its word `w` (text or position) starts (`edge` 's') or ends ('e') exactly at video time `t`: the voice lands on the picture's moment */
const lands = (id, w, t, edge = 's') => {
  const words = VOICE[id].words;
  const k = typeof w === 'number' ? w : words.findIndex((x) => x[0].toLowerCase().replace(/[^a-z0-9]/g, '') === w);
  if (k < 0) throw new Error(`cues: line ${id} has no word "${w}"`);
  return +(t - words[k][edge === 's' ? 1 : 2]).toFixed(2);
};
const b = (i, offset = 0.3) => +(BEAT_START[i] + offset).toFixed(2);
const S2 = SCENES.s02.start;
const S4S = SCENES.s04.start;
export const CUES = [
  cue('S01', 0.4, 7.8),

  cue('S02.1', S2 + 0.3, 4.3),
  cue('S02.2', S2 + 4.9, 4.6),
  cue('S02.3', S2 + 9.8, 5.2),
  cue('S02.4', S2 + 15.3, 3.9),
  cue('S02.5', S2 + 19.5, 5.9),

  cue('S03.01', b(0), 4.9),
  cue('S03.02', b(1), 4.9),
  cue('S03.03', b(2), 4.4),
  cue('S03.04', b(3), 4.9),
  cue('S03.05', b(4), 6.6),
  cue('S03.06', b(5), 5.2),
  cue('S03.07', b(6), 4.9),
  cue('S03.08', b(7, 0.4), 7.3),
  cue('S03.09', b(8), 6.0),
  cue('S03.10', b(9), 5.9),

  cue('S04.1', S4S + 0.3, 6.4),
  cue('S04.k1', lands('S04.k1', 'one', capToVideo(S4.kills[0]), 'e'), 3.6),
  cue('S04.k2', lands('S04.k2', 'two', capToVideo(S4.kills[1]), 'e'), 3.2),
  cue('S04.k3', lands('S04.k3', 'three', capToVideo(S4.kills[2]), 'e'), 3.6),
  cue('S04.run', +(capToVideo(S4.kills[2]) + 3.0).toFixed(2), 4.4),
  cue('S04.done', lands('S04.done', 'accounted', capToVideo(S4.finish)), 4.6),
  cue('S04.inv', +(capToVideo(S4.finish) + 4.5).toFixed(2), 4.8),

  cue('S05', SCENES.s05.start + 0.4, 6.2),
];


/** the words of one cue as they should be sent to the voice generator */
export const spoken = (cue) => (cue.say ?? cue.text).replaceAll('ParikshaHub', 'Pareeksha Hub');
