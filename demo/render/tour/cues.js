/* The tour's timeline, narration and chapters, derived from the script (render/tour/script/*.js). Plain data: no DOM, so Node can import it too
   (the voice-over files, the subtitles, the mux, the audio builder and the player all read it). Times are seconds from the start of the film.
   Every segment's duration is a multiple of 0.5 s so that every scene change lands on a beat of the music (120 BPM). */
import { SCRIPT } from './script/index.js';
import { N } from '../narration.js';
import { VOICE } from '../voice-data.js';
import { TIMING } from './timing.js';

const half = (s) => Math.ceil(s * 2 - 1e-9) / 2;
/** how long a page needs for its line: the recorded line, 0.3 s in, and 0.3 s of air after it (the page's own `dur` is the least it may be: footage and numbers need their time too) */
const voiceNeed = (ch, seg) => {
  const v = VOICE[`${ch.id}.${seg.id}`];
  return v && seg.say === undefined ? (seg.sayAt ?? 0.3) + v.len + 0.3 : 0;
};

/** every scene of the tour in order: { chapter, id, sceneId, kind, start, end, ...the segment } */
export const SEGMENTS = [];
let cursor = 0;
const DESKS = SCRIPT.filter((c) => c.role && (c.segments ?? []).length);
for (const ch of SCRIPT) {
  const segs = ch.segments ?? [];
  segs.forEach((seg, i) => {
    const baseDur = half(Math.max(seg.dur ?? 0, voiceNeed(ch, seg)) || 4);
    const dur = TIMING[`${ch.id}-${seg.id}`] ?? baseDur;
    SEGMENTS.push({ ...seg, dur, baseDur, chapter: ch.id, part: ch.part, role: ch.role, desk: DESKS.indexOf(ch) + 1, desks: DESKS.length, first: i === 0, sceneId: `${ch.id}-${seg.id}`, start: cursor, end: cursor + dur });
    cursor += dur;
  });
}
export const DURATION = cursor;

/** the chapters that have scenes: { id, part, start, end } */
export const CHAPTER_LIST = SCRIPT.filter((c) => SEGMENTS.some((s) => s.chapter === c.id)).map((c) => {
  const own = SEGMENTS.filter((s) => s.chapter === c.id);
  return { id: c.id, part: c.part, role: c.role, start: own[0].start, end: own.at(-1).end };
});

/** the masthead's label for each chapter and the segments of its saffron progress rule */
export const PARTS = CHAPTER_LIST.map((c) => ({ t: c.start, label: c.part }));
export const RULE_EDGES = [...CHAPTER_LIST.map((c) => c.start), DURATION];
export const CHAPTER_EDGES = RULE_EDGES;

/** chapters for the mp4, the player and the cue sheet */
export const CHAPTERS = CHAPTER_LIST.map((c) => ({ t: c.start, title: c.part }));

/** how each scene arrives (the film is fast: 0.3 to 0.45 s): a new chapter wipes, rises or zooms in (in turn, so the film does not repeat itself), the next page of a chapter pushes the last one away */
const CHAPTER_ENTRY = [
  { kind: 'wipe', dur: 0.45 },
  { kind: 'rise', dur: 0.4 },
  { kind: 'zoom', dur: 0.4 },
];
const chapterIndex = new Map(CHAPTER_LIST.map((c, i) => [c.id, i]));
export const TRANSITIONS = SEGMENTS.slice(1).map((s) => ({ to: s.sceneId, at: s.start, ...(s.first ? CHAPTER_ENTRY[chapterIndex.get(s.chapter) % CHAPTER_ENTRY.length] : { kind: 'push', dur: 0.3 }) }));

/** when things arrive within a page of the tour, in seconds from its start: the same numbers drive the picture (kinds.js) and its sound (sfx/auto.js) */
export const AT = {
  fact: (i) => 0.7 + i * 0.35,
  bullet: (i) => 0.8 + i * 0.45,
  step: (i) => 0.8 + i * 1.2,
};

/** the music follows the chapters (the audio builder reads this) */
const MOOD = { open: 'rise', front: 'curious', candidate: 'warm', centre: 'steady', controller: 'steady', finance: 'steady', scanning: 'busy', reviewer: 'calm', keys: 'steady', results: 'busy', helpdesk: 'warm', dept: 'steady', admin: 'busy', numbers: 'lift', close: 'resolve' };
export const MUSIC_PLAN = (() => {
  const out = [];
  for (const c of CHAPTER_LIST) {
    const mood = MOOD[c.id] ?? 'steady';
    const last = out.at(-1);
    if (last && last.mood === mood && c.end - last.start <= 90) last.end = c.end;
    else out.push({ id: c.id, start: c.start, end: c.end, mood });
  }
  return out;
})();

/** the voice-over: one clip per narrated segment, its words in ../narration.js under `<chapter>.<segment>`; `at` is where the clip starts and `slot` the longest it may run before the picture moves on */
const textOf = (s) => s.say ?? N[`${s.chapter}.${s.id}`];
export const CUES = SEGMENTS.filter((s) => textOf(s)).map((s) => {
  const at = +(s.start + (s.sayAt ?? 0.3)).toFixed(2);
  return { id: `${s.chapter}.${s.id}`, at, slot: +(s.end - at - 0.2).toFixed(2), text: textOf(s), scene: s.sceneId };
});
export const spoken = (cue) => (cue.say ?? cue.text).replaceAll('ParikshaHub', 'Pareeksha Hub');
