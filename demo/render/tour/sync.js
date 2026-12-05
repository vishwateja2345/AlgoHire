/* Where things land on a page of the tour, in terms of the narration. Plain arithmetic (no DOM, no files), so the picture (kinds.js) and its sound (sfx/auto.js) always agree.

   A time on a page is a number of seconds from the page's start, or a word of the page's own recorded line:
     'word:merit'     the moment "merit" starts being said      'word:the:1'  the second "the"      'word:3'  the fourth word
     'end:status'     the moment "status" has been said
   It works wherever a page takes a time: `at` of a callout, a fact, a step or a bullet, `t` of a camera move, `t` of an `sfx` cue.

   A page of footage can be set to the voice instead of to a stopwatch:
     sync: { mark: 'verdict', word: 'identical' }
   starts the footage at the second that makes the moment `verdict` was recorded land on the word "identical" (`from` is then worked out). The footage cannot start before
   its first frame: if the moment was recorded too early to land on the word, the first frame holds until it can (the page says so in the console when that is over a second). */
import { VOICE } from '../voice-data.js';

const SAY = 0.3; // where a page's line starts when the page does not say (cues.js)
const norm = (w) => String(w).toLowerCase().replace(/[^a-z0-9]/g, '');

/** seconds from the start of the page at which the narrator says the word a time names */
export function wordTime(seg, spec) {
  const id = `${seg.chapter}.${seg.id}`;
  const line = VOICE[id];
  if (!line) throw new Error(`tour ${seg.sceneId}: "${spec}" needs the recorded line ${id}`);
  const m = /^(?:(word|end):)?([^:]+)(?::(\d+))?$/.exec(spec);
  if (!m) throw new Error(`tour ${seg.sceneId}: "${spec}" is not a time (a number of seconds, 'word:x', 'word:x:2' or 'end:x')`);
  const [, kind = 'word', w, nth = '0'] = m;
  let hit;
  if (/^\d+$/.test(w)) hit = line.words[Number(w)];
  else {
    const key = norm(w);
    let hits = line.words.filter((x) => norm(x[0]) === key);
    if (!hits.length) hits = line.words.filter((x) => norm(x[0]).startsWith(key));
    hit = hits[Number(nth)];
  }
  if (!hit) throw new Error(`tour ${seg.sceneId}: the line "${id}" has no word "${w}" (it says: ${line.words.map((x) => x[0]).join(' ')})`);
  return +((seg.sayAt ?? SAY) + (kind === 'end' ? hit[2] : hit[1])).toFixed(3);
}

/** seconds from the start of the page for a time (a number, or a word); `fallback` when the page gives none */
export const rel = (seg, spec, fallback) => (spec === undefined ? fallback : typeof spec === 'number' ? spec : wordTime(seg, spec));

/** the second of the footage a page starts at: its `from`, or what `sync` works out from the marks of the footage (`markSeconds(name)`: when that mark was recorded, in seconds) */
export function footageFrom(seg, markSeconds) {
  if (!seg.sync) return seg.from ?? 0;
  const s = Array.isArray(seg.sync) ? seg.sync[0] : seg.sync;
  const recorded = markSeconds(s.mark);
  if (recorded === undefined) throw new Error(`tour ${seg.sceneId}: sync names the mark "${s.mark}", which the footage "${seg.shot}" does not have`);
  return +(recorded - wordTime(seg, s.word) * (seg.speed ?? 1)).toFixed(3);
}
