/* The recorded voice, as the picture needs it: WHEN a word is said. A line starts where its cue starts (cues.js for the short film, tour/cues.js for the tour) and
   voice-data.js (measured from the recording by tools/voice-fit.mjs) says where each word is inside the line. So a scene can land a number, a stamp or a tag on the word
   that names it instead of on a guess:

     when('S03.08', 'seal')        video time at which "seal" starts being said (the first "seal" of the line)
     when('S03.08', 'rank')        ...
     whenEnd('S03.08', 'status')   when it has been said
     when('S03.08', 'the', 1)      the second "the"
     when('S03.08', 5)             the sixth word

   Words are matched without capitals or punctuation, by their start if need be ("normalis" finds "normalised"). A word that is not in the line is an error that lists the words. */
import { CUES as SHORT } from './cues.js';
import { CUES as TOUR } from './tour/cues.js';
import { VOICE } from './voice-data.js';

const cueOf = (id) => {
  const c = SHORT.find((x) => x.id === id) ?? TOUR.find((x) => x.id === id);
  if (!c) throw new Error(`voice: no line "${id}"`);
  return c;
};
const norm = (w) => String(w).toLowerCase().replace(/[^a-z0-9]/g, '');

function wordOf(id, word, nth = 0) {
  const v = VOICE[id];
  if (!v) throw new Error(`voice: the recording has no line "${id}"`);
  if (typeof word === 'number') {
    if (!v.words[word]) throw new Error(`voice: line "${id}" has ${v.words.length} words, not ${word + 1}`);
    return v.words[word];
  }
  const key = norm(word);
  let hits = v.words.filter((w) => norm(w[0]) === key);
  if (!hits.length) hits = v.words.filter((w) => norm(w[0]).startsWith(key));
  if (!hits[nth]) throw new Error(`voice: line "${id}" has no word "${word}"${nth ? ` number ${nth + 1}` : ''} (it says: ${v.words.map((w) => w[0]).join(' ')})`);
  return hits[nth];
}

/** video time at which the line's clip starts */
export const lineStart = (id) => cueOf(id).at;
/** video time at which the line has been said */
export const lineEnd = (id) => cueOf(id).at + VOICE[id].len;
/** how long the line takes, in seconds */
export const lineLength = (id) => VOICE[id].len;
export const when = (id, word, nth = 0) => +(cueOf(id).at + wordOf(id, word, nth)[1]).toFixed(3);
export const whenEnd = (id, word, nth = 0) => +(cueOf(id).at + wordOf(id, word, nth)[2]).toFixed(3);
