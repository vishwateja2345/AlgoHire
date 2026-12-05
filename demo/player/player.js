/* The player for the two ParikshaHub demo films. Plain JavaScript, no dependencies, nothing fetched except the films themselves.
   tools/make-player.mjs builds it into index.html together with the data (#data): the chapters, the narration lines and the caption pages of both films.

   Parts: helpers · state · films and panels · the clock (tick) · media · controls · keyboard · start. */
(() => {
  'use strict';

  const DATA = JSON.parse(document.getElementById('data').textContent);
  const FILMS = DATA.films;
  const IDS = DATA.order;
  const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
  const MOTION = !matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ------------------------------------------------------------------ helpers */
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const pad2 = (n) => String(n).padStart(2, '0');
  /** 95 -> "1:35" (and "1:01:35" past an hour) */
  const fmt = (t) => {
    t = Math.max(0, Math.floor(t + 1e-6));
    const hh = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60), ss = t % 60;
    return hh ? `${hh}:${pad2(mm)}:${pad2(ss)}` : `${mm}:${pad2(ss)}`;
  };
  /** element builder: h('button', { class: 'x', onclick: fn, text: 'Hi' }, child, ...) */
  const h = (tag, props, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    el.append(...kids.flat().filter(Boolean));
    return el;
  };
  /** index of the last item whose `key` is at or before t (-1 if none): the lists are sorted by time */
  const lastAt = (list, t, key = 't') => {
    let lo = 0, hi = list.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][key] <= t + 1e-6) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  };
  /** localStorage that never throws (private windows, file: restrictions) */
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(`ph-player/${key}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(`ph-player/${key}`, JSON.stringify(value)); } catch { /* not remembered */ } },
    del(key) { try { localStorage.removeItem(`ph-player/${key}`); } catch { /* nothing to forget */ } },
  };
  /** every element with an id, by its camel-cased id: ui.bPlay is #b-play */
  const ui = {};
  for (const el of $$('[id]')) ui[el.id.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = el;
  const video = ui.video;
  const player = ui.player;

  /* ------------------------------------------------------------------ state */
  const prefs = { cc: true, vol: 1, muted: false, contrast: null, ...store.get('prefs', {}) };
  const savePrefs = () => store.set('prefs', prefs);
  const S = {
    film: null,
    media: 'loading', // loading | ready | missing | broken
    duration: 0,
    vt: 0, // the position when there is no film to play: chapters, transcript and captions still follow it
    pending: null, // a position to go to once the film's length is known
    quietUntil: 0, // no chapter flash before this time (loading and resuming move the position)
    segs: [], geo: [], rows: [], lines: [], pages: [],
    ci: -1, ri: -1, si: -1, cue: -1, page: -1, sec: -1,
    rate: 1, cc: prefs.cc !== false, drag: null, raf: 0, savedAt: 0, panel: 'chapters',
    scrolledAt: { chapters: 0, transcript: 0 },
  };

  const isPlaying = () => S.media === 'ready' && !video.paused && !video.ended;
  const now = () => (S.media === 'ready' ? video.currentTime : S.media === 'loading' ? S.pending ?? 0 : S.vt);
  const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);

  /* ------------------------------------------------------------------ notices (on the film and for screen readers) */
  let osdTimer = 0;
  function osd(text, ms = 1100) {
    ui.osd.textContent = text;
    ui.osd.classList.add('show');
    ui.live.textContent = text;
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => ui.osd.classList.remove('show'), ms);
  }
  /** a button's name, which is also its tooltip with the key that does the same */
  function name(button, text, key) {
    button.setAttribute('aria-label', text);
    button.title = key ? `${text} (${key})` : text;
  }
  let flashTimer = 0;
  /** the chapter's name in the corner of the film for two seconds */
  function flash(seg) {
    if (!seg || performance.now() < S.quietUntil) return;
    ui.flashK.textContent = seg.kicker || '';
    ui.flashT.textContent = seg.title;
    ui.flash.classList.add('show');
    ui.live.textContent = seg.title;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => ui.flash.classList.remove('show'), 2000);
  }

  /* ------------------------------------------------------------------ one film: the page's head, the scrub bar, the three panels */
  function setFilm(id, at) {
    const film = FILMS[id] || FILMS[IDS[0]];
    if (S.film) { savePos(); video.pause(); }
    film.pages = film.cues.flatMap((c) => c.pages);
    Object.assign(S, { film, media: 'loading', duration: film.duration, vt: 0, pending: at ?? null, ci: -1, ri: -1, si: -1, cue: -1, page: -1, sec: -1, pages: film.pages, quietUntil: performance.now() + 900 });
    document.title = `${film.title} · ParikshaHub demo films`;
    hideCards();
    renderHead();
    renderChapters();
    renderTranscript();
    renderScrub();
    setMedia('loading');
    video.src = `${film.file}#t=0.001`; // the fragment makes Safari draw the first frame
    tick(true);
  }

  function renderHead() {
    const f = S.film;
    ui.filmKicker.textContent = `Film ${IDS.indexOf(f.id) + 1} of ${IDS.length} · ${fmt(f.duration)}`;
    ui.filmTitle.textContent = f.title;
    ui.filmLede.textContent = f.lede;
    for (const [a, file] of [[ui.dlVideo, f.file], [ui.dlVtt, f.vtt]]) {
      a.href = file;
      a.setAttribute('download', file);
      a.removeAttribute('aria-disabled');
      a.removeAttribute('title');
    }
    ui.tDur.textContent = fmt(f.duration);
    ui.nChapters.textContent = f.outline.length;
    ui.nTranscript.textContent = f.cues.length;
    const wordCount = f.cues.reduce((n, c) => n + c.text.split(/\s+/).length, 0);
    ui.trMeta.textContent = f.cues.length ? `${f.cues.length} lines · ${wordCount} words` : '';
    for (const el of $$('[data-for]')) el.hidden = el.dataset.for !== f.id;
    for (const id of IDS) {
      const tab = document.getElementById(`tab-${id}`);
      tab.setAttribute('aria-selected', String(id === f.id));
      tab.tabIndex = id === f.id ? 0 : -1;
    }
    ui.film.setAttribute('aria-labelledby', `tab-${f.id}`);
  }

  /** the scrub bar: one segment per chapter, as wide as the chapter is long (clipped to the real length of the file) */
  function renderScrub() {
    const d = S.duration || 1;
    const list = S.film.chapters.filter((c) => c.t < d);
    if (!list.length) list.push({ t: 0, title: S.film.title, kicker: '' });
    ui.segs.textContent = '';
    S.segs = list.map((c, i) => {
      const end = i + 1 < list.length ? list[i + 1].t : d;
      const el = h('i', { class: 'seg' }, h('b'));
      el.style.flexGrow = Math.max(0.001, end - c.t);
      ui.segs.append(el);
      return { el, t: c.t, end, title: c.title, kicker: c.kicker };
    });
    S.ci = -1;
    measure();
    ui.scrub.setAttribute('aria-valuemax', String(Math.round(d)));
    ui.tDur.textContent = fmt(S.duration);
  }
  function measure() {
    S.geo = S.segs.map((s) => ({ left: s.el.offsetLeft, width: s.el.offsetWidth }));
    S.boxW = ui.segs.offsetWidth;
  }
  const relayout = () => { measure(); tick(true); };

  /** the chapters: the film's outline, with its steps (the ten steps of the journey, or the pages of a desk) as sub-items */
  function renderChapters() {
    ui.chList.textContent = '';
    S.rows = S.film.outline.map((row) => {
      const rec = { t: row.t, end: row.end, steps: [] };
      const li = h('li');
      rec.el = rowButton(row, 'chrow');
      li.append(rec.el);
      if (row.steps && row.steps.length) {
        const ol = h('ol', { class: 'steps', 'aria-label': `${row.title}: steps` });
        for (const s of row.steps) {
          const el = rowButton(s, 'chrow step');
          el.dataset.n = s.n;
          ol.append(h('li', {}, el));
          rec.steps.push({ el, t: s.t, end: s.end });
        }
        li.append(ol);
        rec.ol = ol;
      }
      ui.chList.append(li);
      return rec;
    });
  }
  /** a click on a chapter or a line goes there and plays; a mouse click lets go of the button, so that Space then pauses (a keyboard user keeps the focus) */
  function jump(e, panel, t) {
    S.scrolledAt[panel] = 0;
    seek(t, { play: true });
    if (e.detail) e.currentTarget.blur();
  }
  function rowButton(row, cls) {
    return h('button', { type: 'button', class: cls, onclick: (e) => jump(e, 'chapters', row.t) },
      h('span', { class: 'tt', text: row.title }),
      h('time', { text: fmt(row.t) }),
      row.note && h('span', { class: 'note', text: row.note }),
      h('i', { class: 'bar2' }));
  }

  /** the transcript: every narration line with its time; a click goes there */
  function renderTranscript() {
    const { cues, chapters } = S.film;
    ui.trList.textContent = '';
    S.lines = cues.map((c, i) => {
      const label = i === 0 || cues[i - 1].ch !== c.ch ? chapters[c.ch]?.title : null;
      const el = h('button', { type: 'button', class: 'line', onclick: (e) => jump(e, 'transcript', c.at) },
        h('time', { text: fmt(c.at) }),
        h('span', { class: 'tx' }, label && h('small', { text: label }), h('span', { text: c.text })));
      ui.trList.append(h('li', {}, el));
      return el;
    });
    ui.trEmpty.hidden = cues.length > 0;
    ui.copyTr.hidden = cues.length === 0;
  }
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const box = h('textarea', { readonly: true, 'aria-hidden': 'true' });
      box.value = text;
      box.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.append(box);
      box.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { /* blocked */ }
      box.remove();
      return ok;
    }
  }
  /** "Copy transcript" says "Copied" for a moment */
  let copiedTimer = 0;
  ui.copyTr.addEventListener('click', async () => {
    const text = `${S.film.title}: transcript\n\n${S.film.cues.map((c) => `${fmt(c.at)}  ${c.text}`).join('\n')}\n`;
    ui.copyTrT.textContent = (await copyText(text)) ? 'Copied' : 'Select and copy by hand';
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { ui.copyTrT.textContent = 'Copy transcript'; }, 1800);
  });

  /* ------------------------------------------------------------------ the clock: everything that follows the position */
  function tick(force) {
    const film = S.film;
    if (!film) return;
    const t = now();
    const d = S.duration;
    const sec = Math.floor(t);
    if (force || sec !== S.sec) {
      S.sec = sec;
      ui.tNow.textContent = fmt(t);
      ui.scrub.setAttribute('aria-valuenow', String(sec));
      ui.scrub.setAttribute('aria-valuetext', `${fmt(t)} of ${fmt(d)}${S.segs[S.ci] ? `, ${S.segs[S.ci].title}` : ''}`);
    }
    ui.ruleFill.style.transform = `scaleX(${d > 0 ? clamp(t / d, 0, 1) : 0})`;

    const ci = Math.max(0, lastAt(S.segs, t));
    if (ci !== S.ci) enterChapter(ci);
    const seg = S.segs[ci];
    const f = seg ? clamp((t - seg.t) / Math.max(0.001, seg.end - seg.t), 0, 1) : 0;
    if (seg) seg.el.style.setProperty('--f', f);
    const g = S.geo[ci];
    if (g) ui.thumb.style.transform = `translateX(${g.left + f * g.width}px)`;

    paintOutline(t, force);
    paintTranscript(t, force);
    paintCaptions(t);
  }

  function enterChapter(ci) {
    const first = S.ci === -1;
    S.ci = ci;
    S.segs.forEach((s, i) => s.el.style.setProperty('--f', i < ci ? 1 : 0));
    const seg = S.segs[ci];
    ui.chapName.textContent = seg ? seg.title : '';
    if (!first) flash(seg);
  }

  /** the chapter list: the current chapter and step light up, finished steps fill in, a line grows along the current one */
  function paintOutline(t, force) {
    const rows = S.rows;
    if (!rows.length) return;
    const ri = lastAt(rows, t);
    const row = rows[ri];
    const si = row ? lastAt(row.steps, t) : -1;
    if (force || ri !== S.ri || si !== S.si) {
      const settled = S.ri !== -1;
      S.ri = ri;
      S.si = si;
      rows.forEach((r, i) => {
        const here = i === ri;
        const stepped = here && si >= 0;
        r.el.classList.toggle('cur', here && !stepped);
        r.el.classList.toggle('in', stepped);
        if (here && !stepped) r.el.setAttribute('aria-current', 'true'); else r.el.removeAttribute('aria-current');
        r.steps.forEach((s, j) => {
          s.el.classList.toggle('cur', stepped && j === si);
          s.el.classList.toggle('done', i < ri || (here && j < si));
          if (stepped && j === si) s.el.setAttribute('aria-current', 'step'); else s.el.removeAttribute('aria-current');
        });
        if (r.ol) r.ol.style.setProperty('--j', i < ri ? 1 : 0);
      });
      const cur = si >= 0 ? row.steps[si].el : row?.el;
      if (cur && (settled || force)) follow('chapters', cur);
    }
    if (row) {
      row.el.style.setProperty('--f', clamp((t - row.t) / Math.max(0.001, row.end - row.t), 0, 1));
      if (si >= 0) {
        const sub = row.steps[si];
        const sf = clamp((t - sub.t) / Math.max(0.001, sub.end - sub.t), 0, 1);
        sub.el.style.setProperty('--f', sf);
        row.ol.style.setProperty('--j', row.steps.length > 1 ? clamp((si + sf) / (row.steps.length - 1), 0, 1) : 1);
      }
    }
  }

  /** the transcript: the line being spoken is highlighted, spoken ones are dimmed */
  function paintTranscript(t, force) {
    const cues = S.film.cues;
    let i = lastAt(cues, t, 'at');
    if (i >= 0 && t >= cues[i].end) i = -1; // between lines nothing is being said
    if (!force && i === S.cue) return;
    S.cue = i;
    S.lines.forEach((el, k) => {
      el.classList.toggle('now', k === i);
      el.classList.toggle('past', k !== i && cues[k].end <= t);
      if (k === i) el.setAttribute('aria-current', 'true'); else el.removeAttribute('aria-current');
    });
    if (i >= 0) follow('transcript', S.lines[i]);
  }

  /** the captions are drawn over the film (so that they are there in full screen too) from the same pages as the .vtt file */
  function paintCaptions(t) {
    const pages = S.pages;
    let i = lastAt(pages, t, 'at');
    if (i >= 0 && t >= pages[i].end) i = -1;
    if (i === S.page) return;
    S.page = i;
    ui.ccText.textContent = i >= 0 ? pages[i].text : '';
    ui.cc.classList.toggle('on', i >= 0 && S.cc);
  }

  /** keeps the current row in view inside its panel, unless the reader has scrolled it by hand in the last few seconds */
  function follow(panel, el) {
    const box = panel === 'chapters' ? ui.chScroll : ui.trScroll;
    if (S.panel !== panel || !box.clientHeight || performance.now() - S.scrolledAt[panel] < 4000) return;
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const top = r.top - b.top + box.scrollTop;
    if (r.top < b.top + 8 || r.bottom > b.bottom - 8) box.scrollTo({ top: Math.max(0, top - box.clientHeight * 0.3), behavior: MOTION ? 'smooth' : 'auto' });
  }
  for (const [name, box] of [['chapters', ui.chScroll], ['transcript', ui.trScroll]]) {
    for (const ev of ['wheel', 'touchmove', 'pointerdown']) box.addEventListener(ev, () => { S.scrolledAt[name] = performance.now(); }, { passive: true });
  }

  /** a frame-by-frame loop while the film plays or the scrub bar is dragged; otherwise the media events are enough */
  function loop() {
    if (S.raf) return;
    const frame = () => {
      S.raf = 0;
      tick();
      if (isPlaying() || S.drag) S.raf = requestAnimationFrame(frame);
    };
    S.raf = requestAnimationFrame(frame);
  }

  /* ------------------------------------------------------------------ position: seek, remember, share */
  function seek(t, { play = false } = {}) {
    const max = Math.max(0, S.duration - (S.media === 'ready' ? 0.05 : 0));
    t = clamp(Number.isFinite(t) ? t : 0, 0, max);
    if (S.media === 'ready') video.currentTime = t;
    else if (S.media === 'loading') S.pending = t;
    else S.vt = t;
    hideCards();
    if (play && S.media === 'ready') video.play().catch(() => {});
    tick(true);
    savePosSoon();
  }
  const skip = (secs) => {
    seek(now() + secs);
    osd(`${secs > 0 ? '+' : '−'}${Math.abs(secs)} s`);
  };
  const stepChapter = (dir) => {
    const segs = S.segs;
    const t = now();
    const ci = Math.max(0, lastAt(segs, t));
    if (dir < 0) seek(t - segs[ci].t > 2 || ci === 0 ? segs[ci].t : segs[ci - 1].t);
    else if (ci + 1 < segs.length) seek(segs[ci + 1].t);
    else osd('Last chapter');
  };

  /** the place in each film is remembered (in this browser only) and offered again when it is opened next */
  function savePos() {
    if (!S.film || S.media !== 'ready') return;
    const t = video.currentTime;
    if (t < 4 || t > S.duration - 4 || video.ended) store.del(`pos/${S.film.id}`);
    else store.set(`pos/${S.film.id}`, { t: Math.round(t * 10) / 10 });
  }
  let saveTimer = 0;
  function savePosSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { savePos(); writeHash(); }, 500);
  }
  /** the address always says which film and where: #tour&t=95 (not where it ended: that link would open on the last frame) */
  function writeHash() {
    if (!S.film) return;
    const t = S.media === 'ready' && (video.ended || now() > S.duration - 3) ? 0 : Math.floor(now());
    const hash = `#${S.film.id}${t >= 2 ? `&t=${t}` : ''}`;
    if (location.hash === hash) return;
    try { history.replaceState(null, '', hash); } catch { /* sandboxed */ }
  }
  /** t=95, t=95s, t=1:35 and t=1m35s all mean the same place */
  function parseTime(v) {
    const clock = /^(?:(\d+):)?(\d+):(\d{1,2})$/.exec(v);
    if (clock) return +(clock[1] || 0) * 3600 + +clock[2] * 60 + +clock[3];
    const units = /^(?:(\d+)m)?(\d+(?:\.\d+)?)s?$/.exec(v);
    return units ? +(units[1] || 0) * 60 + +units[2] : undefined;
  }
  function parseHash() {
    const out = {};
    for (const part of location.hash.replace(/^#/, '').split('&')) {
      const [k, v] = part.split('=');
      if (v === undefined && FILMS[k]) out.film = k;
      else if (k === 't') out.t = parseTime(v);
      else if (k === 'film' && FILMS[v]) out.film = v;
    }
    return out;
  }

  /* ------------------------------------------------------------------ the film: loading, errors, play state */
  /** the portal's answer-sheet backdrop (web/src/ui/graphics.tsx OmrField): timing marks and rows of bubbles, drawn when there is no film to show */
  function omrField() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    let marks = '';
    let bubbles = '';
    for (let i = 0; i < 30; i++) marks += `M612 ${(14 + i * 16.6).toFixed(1)}h18v7h-18z`;
    for (const b of [1, 2]) {
      for (let r = 0; r < 15; r++) {
        for (let c = 0; c < 4; c++) bubbles += `<circle class="b${(r * 7 + b * 3 + (r % 3) * 5) % 4 === c ? ' on' : ''}" cx="${66 + b * 190 + c * 34}" cy="${34 + r * 33}" r="10"/>`;
      }
    }
    svg.setAttribute('class', 'omr');
    svg.setAttribute('viewBox', '0 0 640 520');
    svg.setAttribute('preserveAspectRatio', 'xMaxYMid slice');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = `<path class="m" d="${marks}"/>${bubbles}`;
    return svg;
  }
  function setMedia(m) {
    S.media = m;
    for (const k of ['loading', 'ready', 'missing', 'broken']) player.classList.toggle(`is-${k}`, m === k);
    const off = m !== 'ready';
    for (const b of [ui.bPlay, ui.bMute, ui.bSpeed, ui.bFs, ui.vol]) b.disabled = off;
    if (m === 'missing' || m === 'broken') {
      if (!ui.missing.querySelector('.omr')) ui.missing.prepend(omrField());
      const file = S.film.file;
      ui.missMsg.replaceChildren(...(m === 'missing' ? [h('code', { text: file }), ' is not here yet: put the rendered film next to this page.'] : [`The browser could not play ${file}.`]));
      ui.missSub.textContent = m === 'missing'
        ? 'The chapters, the transcript and the notes still work: pick a chapter to see its captions here.'
        : 'Try the download link, or another browser. The chapters, the transcript and the notes still work.';
      if (m === 'missing') {
        ui.dlVideo.setAttribute('aria-disabled', 'true');
        ui.dlVideo.title = `${file} is not here yet`;
      }
    }
    syncPlay();
  }
  function onMeta() {
    if (!S.film || !video.currentSrc.includes(S.film.file)) return;
    S.duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : S.film.duration;
    video.defaultPlaybackRate = S.rate;
    video.playbackRate = S.rate;
    setMedia('ready');
    renderScrub();
    let at = S.pending;
    let resumed = false;
    if (at == null) {
      const saved = store.get(`pos/${S.film.id}`, null);
      if (saved && saved.t > 4 && saved.t < S.duration - 4) { at = saved.t; resumed = true; }
    }
    S.pending = null;
    S.quietUntil = performance.now() + 900;
    if (at != null && at > 0.5) video.currentTime = clamp(at, 0, S.duration - 0.05);
    if (resumed) osd(`Resumed at ${fmt(at)}. Press 0 to start over.`, 4500);
    tick(true);
  }
  function onError() {
    if (!S.film || !video.getAttribute('src') || !video.getAttribute('src').startsWith(S.film.file)) return;
    const code = video.error && video.error.code;
    if (code === 1) return; // aborted because another film was chosen
    S.vt = S.pending ?? 0;
    S.pending = null;
    setMedia(code === 3 ? 'broken' : 'missing');
    tick(true);
  }
  function syncPlay() {
    const ended = S.media === 'ready' && video.ended;
    const playing = isPlaying();
    player.classList.toggle('is-playing', playing);
    player.classList.toggle('is-paused', !playing);
    player.classList.toggle('is-ended', ended);
    const label = playing ? 'Pause' : ended ? 'Replay' : 'Play';
    name(ui.bPlay, label, 'k');
    ui.bPlay.querySelector('use').setAttribute('href', playing ? '#i-pause' : ended ? '#i-replay' : '#i-play');
    if (playing) loop();
    wake();
  }
  function toggle() {
    if (S.media === 'missing' || S.media === 'broken') { osd('No film to play yet'); return; }
    if (S.media !== 'ready') return;
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
  }
  const hideCards = () => player.classList.remove('is-ended');
  function showEnd() {
    const i = IDS.indexOf(S.film.id);
    const next = FILMS[IDS[(i + 1) % IDS.length]];
    ui.endTitle.textContent = `That was the ${S.film.title.toLowerCase()}.`;
    ui.endNext.textContent = IDS.length > 1 ? `Watch the ${next.title.toLowerCase()}` : '';
    ui.endNext.hidden = IDS.length < 2;
    ui.endNext.dataset.film = next.id;
  }

  video.addEventListener('loadedmetadata', onMeta);
  video.addEventListener('error', onError);
  video.addEventListener('play', () => { hideCards(); syncPlay(); });
  video.addEventListener('pause', () => { syncPlay(); savePos(); writeHash(); });
  video.addEventListener('ended', () => { showEnd(); syncPlay(); store.del(`pos/${S.film.id}`); tick(true); });
  video.addEventListener('seeked', () => { tick(true); savePosSoon(); });
  video.addEventListener('timeupdate', () => {
    if (!S.raf) tick();
    if (isPlaying() && performance.now() - S.savedAt > 4000) { S.savedAt = performance.now(); savePos(); writeHash(); }
  });
  video.addEventListener('volumechange', () => {
    syncVolume();
    prefs.vol = video.volume;
    prefs.muted = video.muted;
    savePrefs();
  });
  video.addEventListener('ratechange', () => {
    S.rate = video.playbackRate;
    renderSpeed();
  });

  /* ------------------------------------------------------------------ controls */
  ui.bPlay.addEventListener('click', toggle);
  ui.bBack.addEventListener('click', () => skip(-5));
  ui.bFwd.addEventListener('click', () => skip(5));
  ui.stage.addEventListener('click', (e) => {
    if (!e.target.closest('button, a')) toggle();
  });
  ui.stage.addEventListener('dblclick', (e) => {
    if (!e.target.closest('button, a') && S.media === 'ready') toggleFs();
  });
  ui.endReplay.addEventListener('click', () => seek(0, { play: true }));
  ui.endNext.addEventListener('click', () => { location.hash = ui.endNext.dataset.film; });

  /* captions */
  function setCaptions(on, quiet) {
    S.cc = on;
    prefs.cc = on;
    savePrefs();
    ui.bCc.setAttribute('aria-pressed', String(on));
    name(ui.bCc, `Captions ${on ? 'on' : 'off'}`, 'c');
    S.page = -2;
    paintCaptions(now());
    if (!quiet) osd(`Captions ${on ? 'on' : 'off'}`);
  }
  ui.bCc.addEventListener('click', () => setCaptions(!S.cc));

  /* speed */
  ui.speedPop.append(...SPEEDS.map((v) => h('button', { type: 'button', role: 'radio', 'data-v': v, onclick: () => { setSpeed(v); closeSpeed(true); } }, `${v}×`)));
  function renderSpeed() {
    ui.bSpeed.textContent = `${S.rate}×`;
    for (const b of $$('button', ui.speedPop)) b.setAttribute('aria-checked', String(+b.dataset.v === S.rate));
  }
  function setSpeed(v) {
    S.rate = v;
    video.defaultPlaybackRate = v;
    video.playbackRate = v;
    renderSpeed();
    osd(`Speed ${v}×`);
  }
  const nudgeSpeed = (dir) => setSpeed(SPEEDS[clamp(SPEEDS.indexOf(S.rate) + dir, 0, SPEEDS.length - 1)]);
  function openSpeed() {
    ui.speedPop.hidden = false;
    ui.bSpeed.setAttribute('aria-expanded', 'true');
    (ui.speedPop.querySelector('[aria-checked="true"]') || ui.speedPop.querySelector('button')).focus();
  }
  function closeSpeed(refocus) {
    if (ui.speedPop.hidden) return;
    ui.speedPop.hidden = true;
    ui.bSpeed.setAttribute('aria-expanded', 'false');
    if (refocus) ui.bSpeed.focus();
  }
  ui.bSpeed.addEventListener('click', () => (ui.speedPop.hidden ? openSpeed() : closeSpeed(true)));
  ui.speedPop.addEventListener('keydown', (e) => {
    const items = $$('button', ui.speedPop);
    const i = items.indexOf(document.activeElement);
    const move = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
    if (move) { e.preventDefault(); items[(i + move + items.length) % items.length].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSpeed(true); }
    else if (e.key === 'Tab') closeSpeed(false);
  });
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.speed')) closeSpeed(false); });

  /* volume */
  function syncVolume() {
    const v = video.muted ? 0 : video.volume;
    ui.vol.value = String(v);
    ui.bMute.querySelector('use').setAttribute('href', v === 0 ? '#i-mute' : '#i-vol');
    name(ui.bMute, v === 0 ? 'Unmute' : 'Mute', 'm');
  }
  const setVolume = (v) => {
    video.volume = clamp(Math.round(v * 20) / 20, 0, 1);
    video.muted = video.volume === 0;
    osd(`Volume ${Math.round(video.volume * 100)}%`);
  };
  const toggleMute = () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.5;
    osd(video.muted ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
  };
  ui.bMute.addEventListener('click', toggleMute);
  ui.vol.addEventListener('input', () => { video.volume = +ui.vol.value; video.muted = video.volume === 0; });

  /* full screen: the player (film and controls) goes full screen, so the captions and the controls come with it */
  function toggleFs() {
    if (isFs()) return void (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    if (player.requestFullscreen) player.requestFullscreen().catch(() => {});
    else if (player.webkitRequestFullscreen) player.webkitRequestFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone: the system player
  }
  function onFs() {
    const on = player === (document.fullscreenElement || document.webkitFullscreenElement);
    player.classList.toggle('is-fs', on);
    ui.bFs.querySelector('use').setAttribute('href', on ? '#i-fs-exit' : '#i-fs');
    name(ui.bFs, on ? 'Exit full screen' : 'Full screen', 'f');
    wake();
    requestAnimationFrame(relayout);
  }
  document.addEventListener('fullscreenchange', onFs);
  document.addEventListener('webkitfullscreenchange', onFs);
  ui.bFs.addEventListener('click', toggleFs);
  if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled || video.webkitEnterFullscreen)) ui.bFs.hidden = true;

  /** in full screen the controls go away after a moment of stillness (and come back with the pointer or any key) */
  let idle = 0;
  function wake() {
    player.classList.remove('hide-ui');
    clearTimeout(idle);
    if (isFs() && isPlaying() && ui.speedPop.hidden) idle = setTimeout(() => player.classList.add('hide-ui'), 2600);
  }
  for (const ev of ['pointermove', 'pointerdown', 'keydown']) player.addEventListener(ev, wake);

  /* the scrub bar: click, drag and hover (chapter name and time in a tip) */
  function timeAtX(clientX) {
    const x = clamp(clientX - ui.segs.getBoundingClientRect().left, 0, S.boxW);
    let i = S.geo.findIndex((g) => x <= g.left + g.width + 1.5);
    if (i < 0) i = S.geo.length - 1;
    const g = S.geo[i];
    const s = S.segs[i];
    return { t: s.t + clamp((x - g.left) / Math.max(1, g.width), 0, 1) * (s.end - s.t), x, seg: s };
  }
  function showTip(e) {
    const { t, x, seg } = timeAtX(e.clientX);
    ui.tipT.textContent = seg.title;
    ui.tipTime.textContent = fmt(t);
    ui.tip.hidden = false;
    ui.tip.style.transform = `translateX(${clamp(x - ui.tip.offsetWidth / 2, 0, Math.max(0, ui.scrub.offsetWidth - ui.tip.offsetWidth))}px)`;
  }
  ui.scrub.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    S.drag = { was: isPlaying() };
    try { ui.scrub.setPointerCapture(e.pointerId); } catch { /* the pointer has already gone */ }
    ui.scrub.classList.add('drag');
    if (S.drag.was) video.pause();
    seek(timeAtX(e.clientX).t);
    showTip(e);
    loop();
  });
  ui.scrub.addEventListener('pointermove', (e) => {
    showTip(e);
    if (S.drag) seek(timeAtX(e.clientX).t);
  });
  const endDrag = () => {
    if (!S.drag) return;
    const was = S.drag.was;
    S.drag = null;
    ui.scrub.classList.remove('drag');
    ui.tip.hidden = true;
    if (was && S.media === 'ready') video.play().catch(() => {});
  };
  ui.scrub.addEventListener('pointerup', endDrag);
  ui.scrub.addEventListener('pointercancel', endDrag);
  ui.scrub.addEventListener('pointerleave', () => { if (!S.drag) ui.tip.hidden = true; });
  ui.scrub.addEventListener('keydown', (e) => {
    if (e.key === 'Home') { e.preventDefault(); seek(0); }
    else if (e.key === 'End') { e.preventDefault(); seek(S.duration); }
  });
  new ResizeObserver(relayout).observe(ui.segs);

  /* the film's tabs and the panels' tabs (arrow keys move between tabs; the films' tabs are chosen with Enter or Space) */
  for (const id of IDS) {
    ui.ftabs.append(h('button', { class: 'ftab', id: `tab-${id}`, role: 'tab', type: 'button', 'aria-controls': 'film', onclick: () => { if (S.film.id !== id) location.hash = id; } },
      FILMS[id].tab, h('span', { class: 'count', text: fmt(FILMS[id].duration) })));
  }
  function tabKeys(list, { auto }) {
    list.addEventListener('keydown', (e) => {
      const tabs = $$('[role=tab]', list);
      const i = tabs.indexOf(document.activeElement);
      const j = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
      if (i < 0 || j === undefined) return;
      e.preventDefault();
      tabs[j].focus();
      if (auto) tabs[j].click();
    });
  }
  tabKeys(ui.ftabs, { auto: false });
  tabKeys(ui.ptabs, { auto: true });
  const PANELS = ['chapters', 'transcript', 'about'];
  function selectPanel(name) {
    S.panel = name;
    for (const p of PANELS) {
      const on = p === name;
      const tab = document.getElementById(`t-${p}`);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      document.getElementById(`p-${p}`).hidden = !on;
    }
    S.scrolledAt[name] = 0;
    requestAnimationFrame(() => { S.ri = S.cue = -2; tick(true); });
  }
  for (const p of PANELS) document.getElementById(`t-${p}`).addEventListener('click', () => selectPanel(p));

  /* downloads */
  for (const a of [ui.dlVideo, ui.dlVtt]) a.addEventListener('click', (e) => { if (a.getAttribute('aria-disabled') === 'true') e.preventDefault(); });

  /* shortcuts list, high contrast */
  const openKeys = () => (ui.keys.showModal ? ui.keys.showModal() : ui.keys.setAttribute('open', ''));
  ui.bKeys.addEventListener('click', openKeys);
  ui.keysClose.addEventListener('click', () => ui.keys.close());
  ui.keys.addEventListener('click', (e) => { if (e.target === ui.keys) ui.keys.close(); });
  const contrast = matchMedia('(prefers-contrast: more)');
  function setContrast(on) {
    document.documentElement.dataset.contrast = on ? 'high' : 'normal';
    ui.bContrast.setAttribute('aria-pressed', String(on));
  }
  ui.bContrast.addEventListener('click', () => {
    prefs.contrast = ui.bContrast.getAttribute('aria-pressed') !== 'true';
    savePrefs();
    setContrast(prefs.contrast);
  });
  contrast.addEventListener?.('change', (e) => { if (prefs.contrast == null) setContrast(e.matches); });

  /* ------------------------------------------------------------------ keyboard */
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || ui.keys.open) return;
    const el = e.target;
    const key = e.key;
    const control = el.closest('button, a, input, summary, [role=tab]');
    // Space and Enter belong to the button, link or tab that has focus
    if ((key === ' ' || key === 'Enter') && control) return;
    const arrow = key.startsWith('Arrow');
    if (arrow && el.closest('[role=tablist], [role=radiogroup], input[type=range]')) return; // arrows move through those
    if (arrow && (key === 'ArrowUp' || key === 'ArrowDown') && el.closest('.pscroll')) return; // and scroll a panel that has focus
    const lower = key.length === 1 ? key.toLowerCase() : key;
    const act = {
      ' ': toggle, k: toggle,
      j: () => skip(-10), l: () => skip(10),
      ArrowLeft: () => skip(-5), ArrowRight: () => skip(5),
      ArrowUp: () => setVolume((video.muted ? 0 : video.volume) + 0.1), ArrowDown: () => setVolume((video.muted ? 0 : video.volume) - 0.1),
      m: toggleMute, c: () => setCaptions(!S.cc), f: toggleFs,
      '[': () => stepChapter(-1), ']': () => stepChapter(1),
      '<': () => nudgeSpeed(-1), '>': () => nudgeSpeed(1),
      '?': openKeys,
    }[lower];
    if (act) {
      e.preventDefault();
      act();
    } else if (/^[0-9]$/.test(key) && !e.shiftKey) {
      e.preventDefault();
      seek((S.duration * +key) / 10);
      osd(`${+key * 10}%`);
    }
  });

  /* ------------------------------------------------------------------ start */
  function apply(first) {
    const want = parseHash();
    const id = want.film || (first ? IDS[0] : S.film.id);
    if (!S.film || id !== S.film.id) setFilm(id, want.t);
    else if (want.t !== undefined) seek(want.t);
    if (first) writeHash();
  }
  addEventListener('hashchange', () => apply(false));
  addEventListener('pagehide', () => { savePos(); writeHash(); });

  setCaptions(S.cc, true);
  video.volume = clamp(+prefs.vol, 0, 1);
  video.muted = !!prefs.muted;
  syncVolume();
  renderSpeed();
  setContrast(prefs.contrast ?? contrast.matches);
  apply(true);
})();
