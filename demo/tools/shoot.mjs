/* Records named shots:  node shoot.mjs <shot> [<shot> ...]    (no names: list them)
   Needs the stack running (BASE_URL, default http://localhost:8080) in the state each shot expects. */
import { openStudio } from './recorder.mjs';
import { BASE } from './lib.mjs';
import { shots as pre } from './shots/pre-exam.mjs';
import { shots as day } from './shots/exam-day.mjs';
import { shots as tourA } from './shots/tour-a.mjs';
import { shots as tourB } from './shots/tour-b.mjs';
import { shots as tourC } from './shots/tour-c.mjs';

const ALL = { ...pre, ...day, ...tourA, ...tourB, ...tourC };
const names = process.argv.slice(2);
if (!names.length) {
  console.log(Object.keys(ALL).join('\n'));
  process.exit(0);
}
const studio = await openStudio();
studio.base = BASE;
try {
  for (const n of names === 'all' ? Object.keys(ALL) : names) {
    if (!ALL[n]) throw new Error(`no shot "${n}"`);
    console.log(`shot ${n}`);
    await ALL[n](studio);
  }
} finally {
  await studio.close();
}
