/* The scene list of the 3-minute film. Each module exports build(tl) and creates the scene (or scenes) it owns; this file only says which modules exist, in time order,
   and how scenes meet (cues.js). Modules are loaded one at a time, so one that is unfinished or broken cannot stop another from rendering.
   `?only=s02,b03` builds just those (the journey's header is added for any beat); `?only=./my-experiment.js` loads an experiment next to this file. */
import { BEAT_IDS, PARTS, RULE_EDGES, TRANSITIONS } from '../cues.js';

const ORDER = ['s01', 's02', ...BEAT_IDS, 'chrome', 's04', 's05'];
const FILE = (id) => (BEAT_IDS.includes(id) ? `./beats/${id}.js` : `./${id}.js`);

export async function build(tl, { only } = {}) {
  tl.film = { name: 'short', edges: RULE_EDGES, parts: PARTS };
  const want = new Set(only ?? ORDER);
  if ([...want].some((id) => BEAT_IDS.includes(id))) want.add('chrome');
  for (const id of ORDER) if (want.has(id)) await (await import(FILE(id))).build(tl);
  for (const id of want) if (id.endsWith('.js')) await (await import(id)).build(tl);
  for (const tr of TRANSITIONS) tl.transition(tr.to, tr);
}
