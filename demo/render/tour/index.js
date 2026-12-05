/* The tour's scene list: one browser run builds the scenes the script lists (see kinds.js, special/*.js). */
import { PARTS, RULE_EDGES, SEGMENTS, TRANSITIONS } from './cues.js';
import { buildCard, buildFootage } from './kinds.js';

/** `?only=controller,candidate-signin` builds just those chapters / scenes (transitions only apply between scenes that are both built) */
export async function build(tl, { only } = {}) {
  tl.film = { name: 'tour', edges: RULE_EDGES, parts: PARTS };
  const want = only ? new Set(only) : null;
  for (const seg of SEGMENTS) {
    if (want && !want.has(seg.chapter) && !want.has(seg.sceneId)) continue;
    if (seg.kind === 'card') await buildCard(tl, seg);
    else if (seg.kind === 'desk' || seg.kind === 'signin') await buildFootage(tl, seg);
    else await (await import(`./special/${seg.kind}.js`)).build(tl, seg);
  }
  for (const tr of TRANSITIONS) tl.transition(tr.to, tr);
}
