/* b06 · Sheet: the moments of the picture, each on the word of the recording that names it (voice.js), and the sound that goes with them. Absolute video times; scenes/beats/b06.js draws the
   same moments. The voice says "Scanning hubs upload sheets. Interrupted uploads resume. Duplicates are ignored." The hubs light up on "hubs", their sheets arrive on "upload sheets" (the count
   ends with the word), the desk's table of hubs is on screen as "Interrupted" starts, the rules land on "resume" and "Duplicates", and nothing is held for review when it is all said. Data only (no DOM). */
import { when, whenEnd } from '../voice.js';

const ID = 'S03.06';

/** seconds of the recorded clip (scanning-desk): the summary is still, then the pointer reaches the tab "Hubs and uploads" (`approach`, a moment before the click), clicks at `click`, the table is there at
 *  `table` and does nothing for half a second (the edit goes on at `still`, when its rows are about to scroll), and its rows have scrolled to their last place at `settled` */
export const FOOT = { summary: 1.75, approach: 4.2, click: 4.37, table: 4.69, still: 5.2, settled: 6.853 };

export const K = {
  first: when(ID, 'scanning'), // the first hub lights, and a sweep crosses all thirty by the end of "hubs"
  hubs: whenEnd(ID, 'hubs'), // 30 hubs
  upload: when(ID, 'upload'), // their sheets arrive, one hub after another...
  sheets: whenEnd(ID, 'sheets'), // ...and the last one lands: 1,462
  interrupted: when(ID, 'interrupted'), // the table of hubs is on the desk's screen
  resume: when(ID, 'resume'), // first rule: it resumes where it stopped
  duplicates: when(ID, 'duplicates'), // the column of sheets sent again is outlined
  ignored: when(ID, 'ignored'), // second rule: the duplicate is ignored
  done: whenEnd(ID, 'ignored'), // nothing is held for review
};
K.table = K.interrupted; // the desk's table opens just as the second sentence starts
K.click = K.table - (FOOT.table - FOOT.click); // the click on "Hubs and uploads" falls in the pause between the sentences
K.cut = K.click - (FOOT.click - FOOT.approach); // the clip goes from the still summary to the pointer at the tab
K.settled = K.table + (FOOT.settled - FOOT.still); // the table has stopped scrolling: the column of sheets sent again is where the ring expects it, as "Duplicates" is said
K.sweep = K.hubs - K.first; // length of the sweep over the hubs
K.step = (K.sheets - K.upload) / 29.4; // the hubs' sheets, one after another, the last as "sheets" ends

export const sfx = [
  { t: K.first, kind: 'whoosh', dir: 'lr', gain: 0.35 },
  { t: K.upload, kind: 'count', gain: 0.55, pan: -0.4 },
  { t: K.upload + 0.46, kind: 'count', gain: 0.5, pan: -0.4 },
  { t: K.click, kind: 'click', gain: 0.6, pan: 0.3 },
  { t: K.resume, kind: 'pop', gain: 0.55, pan: 0.2 },
  { t: K.ignored, kind: 'pop', gain: 0.55, pan: 0.2 },
  { t: K.done, kind: 'ding', gain: 0.55, pan: -0.3 },
];
