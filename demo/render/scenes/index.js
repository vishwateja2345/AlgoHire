/* The scene list. Each module exports build(tl); a scene knows its own place in time (cues.js). `?only=s03,s04` builds just those, for working on one scene. */
import { build as s01 } from './s01.js';
import { build as s02 } from './s02.js';
import { build as s03 } from './s03.js';
import { build as s04 } from './s04.js';
import { build as s05 } from './s05.js';

const SCENES = { s01, s02, s03, s04, s05 };

export async function build(tl, { only } = {}) {
  for (const [id, fn] of Object.entries(SCENES)) {
    if (only && !only.includes(id)) continue;
    await fn(tl);
  }
}
