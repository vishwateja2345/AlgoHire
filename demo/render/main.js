import { Timeline } from './engine.js';
import { build } from './scenes/index.js';

const stage = document.getElementById('stage');
const tl = new Timeline(stage);
const params = new URLSearchParams(location.search);

window.__ready = (async () => {
  const fonts = ['400 24px "Noto Sans Variable"', '500 24px "Noto Sans Variable"', '600 24px "Noto Sans Variable"', '700 64px "Noto Sans Variable"', '800 40px "Noto Sans Variable"'];
  await Promise.all(fonts.map((f) => document.fonts.load(f)));
  await document.fonts.ready;
  await build(tl, { only: params.get('only')?.split(',') });
  window.__duration = tl.duration;
  if (params.has('t')) await tl.seek(Number(params.get('t')));
  return tl.duration;
})();

/** seek to video time t (seconds) and resolve when every image of that frame is decoded */
window.__seek = async (t) => {
  await window.__ready;
  await tl.seek(t);
};
