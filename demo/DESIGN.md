# The film's design language: the portal, at film scale

This is the brief for everything that appears on screen or is heard in the film. Read it fully before you build anything. The films are the short film (`render/scenes/`: the walkthrough the take-home brief asks for, at most three minutes, kept to about two and a half because the film is fast) and the long product tour (`render/tour/`: every sign-in page and every desk, also fast). Both use the same engine, kit, look and sound.

**The film must look like it belongs to the product it shows.** ParikshaHub is a state recruitment board's portal: hill-blue and saffron, Noto Sans, white cards on hairlines, uppercase tags, navy table headers, a saffron rule under every page title, and an answer-sheet backdrop on the home page. The film is built from those same parts (`web/src/styles/tokens.css`, `components.css`, `shell.css`, `web/src/ui/graphics.*`), scaled up for a screen at 1920 x 1080. When a frame of the film sits next to a frame of the portal they look like one family. If a frame could be from any SaaS explainer, it is wrong. If it could not be from this portal, it is wrong too.

## 1. The bar

- A viewer should be able to pause on **any** frame and find it designed: one idea, a clear focal point, aligned to the grid, nothing floating.
- The **real product** is the hero. It is large, it is zoomed to the part that matters, and the thing that matters is marked. Never show a whole page at a size where its text cannot be read.
- **Fast, point to point, no time wasted** (the user's own words; section 7 has the rules). Every second has motion that means something (an entrance, a camera move, a number counting, a verdict landing), and nothing is still for more than about 1 s.
- Numbers are shown, big, and they are real (section 13 lists the ones you may use and where they come from).
- **Unique, not templated.** Every scene has its own idea and its own composition (a diagram, a split screen, a ledger, a console, a countdown). Do not make ten scenes from one layout, and do not centre everything.

## 2. What it is not (the "AI slop" list)

No gradients (the one exception is the portal's own fade mask on the answer-sheet backdrop, already in `.omr`). No glow, no neon, no blurred or coloured shadows (the only shadow is the portal's soft navy one under a window or a card). No glassmorphism, no frosted panels, no 3-D tilted screens. No emoji, no stock icons, no sparkles or confetti. No sci-fi HUD, circuit boards, hexagons, particles for their own sake, glowing lines joining glowing nodes. No identical card grids. No cream "paper" backgrounds, no serif display type, no rubber stamps, no hand-drawn look: the portal has none of them. No bouncy easing. No text smaller than 24 px (the footage is the only small text, and it is zoomed). No filler copy: if a line does not tell the viewer something, delete it. No drop shadows on text. No rainbow colour: the palette below is all there is.

**No backend names, ever.** The viewer is a person who runs examinations, not an engineer. Never show or say a service name (`admitcards`, `scoring`), a queue or event name (`q.lookup.timeline`, `card.issued`), a technology (RabbitMQ, Postgres, Redis, Docker), a function, a route, a port, `localhost`, a trace id, an exam id. Use the product's own words (`web/src/lib/labels.ts` has them): "Admit card issued", "Candidate history for lookup", "Seat allocation". Say "message bus", "background work", "the audit trail". A test in the repository scans the rendered text for this (section 11).

## 3. The grammar: the parts you build with

Each of these exists in the portal; the kit (`render/kit.js`) and `style.css` have it at film scale. Use them, in the way the portal does.

| part | in the portal | in the film |
|---|---|---|
| **Masthead** | white header: emblem, "ParikshaHub", the board's name | a persistent strip on every scene (`chrome` on): the same, with the part of the film at the right and the film's progress as its saffron rule. The engine draws it; it stays put while beats push. |
| **Page head** | small saffron-barred kicker, bold navy title, a 56 x 4 saffron rule | `kit.head(S, {...})`: the opening of almost every scene |
| **Hero** | navy-900 with white title, a saffron kicker and the faint answer-sheet field | scene tone `ink`; `kit.omrField(...)`; used for the title, the close and "break it" |
| **Cards, stat tiles** | white, 1 px line, 4 px radius, tiny shadow | `kit.card`, `kit.stat({ card: true })`, class `.f-card`, `.f-stat` |
| **Tables, key/value lists** | navy header row in capitals, zebra rows; blue-50 labels | `kit.table`, `kit.kv` |
| **Timelines** | events on a thin rule; one saffron marker for "now"; a problem in red | `kit.timeline` |
| **Tags** | small uppercase, tinted (`done`, `now`, `warn`, `bad`) | `kit.tag(text, cls)` |
| **Status banners** | green "valid", red "invalid", big and plain | `kit.stamp(...)` (alias `status`): the verdict landing: VALID, SEALED, SELECTED. A short settle, no tilt, no bounce. |
| **Line-art tiles** | 8 two-tone 64 x 64 illustrations: apply, fee, hall, keys, result, sheet, verify, help | `kit.art(kind, px)`, `kit.artTile(kind, px, tone)` |
| **Focus ring** | a 3 px saffron outline | `kit.callout`: the outline and its label on the footage |
| **Answer bubbles** | the emblem: a sheet of bubbles, some filled saffron | `kit.bubble`: the film's tick mark (a rule that holds is a bubble filled in) |
| **Console** | monospace on the deepest navy | `.f-term`, `--mono`; the break-it scene |
| **Page change** | a new page replaces the old | short, carrying momentum (0.3 to 0.45 s): a saffron scan line (`wipe`) opens the architecture and the close, the journey `rise`s in, each step `push`es the last one away, "break it" `zoom`s in. The engine does them (`cues.js` TRANSITIONS); you do not draw transitions. |

Scene tones (`tl.scene(id, start, end, { tone })`): `'paper'` (the portal's page, `#f3f6fb`), `'white'`, `'ink'` (the hero navy `#0d2144`), `'deep'` (the footer navy `#081326`). `chrome: false` removes the masthead (the title and the close do this).

## 4. Palette (the portal's tokens; flat colour only)

| token | value | use |
|---|---|---|
| `--bg` / `--paper` | `#f3f6fb` / `#ffffff` | page / cards and windows |
| `--bg-strip`, `--blue-50`, `--blue-100` | `#e7ecf4`, `#f0f5fd`, `#e1ebfb` | strips, bands, calm fills |
| `--line` / `--line-2` | `#d3dae7` / `#e6ebf3` | hairlines |
| `--navy-950` / `-900` / `-800` / `-700` | `#081326` / `#0d2144` / `#13306a` / `#1a418a` | deep scenes / hero and titles / table headers, "done" / links |
| `--ink`, `--ink-2`, `--ink-3` | `#16203a`, `#44506b`, `#5e6b85` | text |
| `--sun-500` (`-400`, `-600`, `-700`, `-100`) | `#f2a21a` (`#ffb83d`, `#d98300`, `#b86d00`, `#ffefcf`) | the one accent: kicker bars, the rule, the callout ring, the tracker's "now" |
| `--green-700` / `-100`; `--green-on-navy` | `#17683b` / `#dcf1e3`; `#5fd3a0` | a rule held, valid, delivered |
| `--red-700` / `-100`; `--red-on-navy` | `#a5222b` / `#fbe3e5`; `#ff7a82` | a fault, a kill, invalid |
| `--maroon-700`, `--amber-800` | `#7f1b2b`, `#7a5300` | rare: art, a warning |
| `--on-navy`, `--on-navy-2`, `--on-navy-3` | `#fff`, `#d6e1f8`, `#9fb1d6` | text on navy |

`kit.C` has the same values for scripts. Footage keeps its own colours (it is the product).

## 5. Type

- **Noto Sans Variable** for everything the film writes: titles 800 (`.h1`, tight tracking, line-height 1.04, 84 to 130 px), sub-heads 700, labels and kickers 700 in capitals with 0.1 to 0.12em tracking (`.lab`, `.kicker`, 24 to 26 px), body 400 or 500 at 34 to 40 px (`.body`), callout labels 700 at 30 px. Big numerals are 800, tabular (`.num`, 96 to 260 px).
- **Noto Sans Mono** (`.mono`, `var(--mono)`) for roll numbers, e-mail addresses and the break-it console only.
- No serif. (The portal sets its printed documents in serif; those are in the footage.)
- **Minimum 24 px** for anything you write. Numerals are tabular (set globally).
- Left-aligned by default. A headline is at most two lines. A caption is at most two lines of at most about 45 characters.
- Type must never touch an edge: keep to the safe area (section 6).

## 6. Layout

Canvas 1920 x 1080, 30 fps. The masthead is the top 76 px (its saffron progress rule is the bottom 4). Safe areas (exported by `kit.js`):

- `SAFE = { x: 96, y: 196, w: 1728, h: 828 }` for the journey scenes (`b01` to `b10`): the masthead and the journey's band (the candidate, a ten-step tracker, drawn by `scenes/chrome.js`) take the top 196 px.
- `SAFE_FULL = { x: 96, y: 108, w: 1728, h: 916 }` for scenes that have a masthead only (`s02`, `s04`, the tour's chapters).
- Scenes with `chrome: false` own the whole canvas inside a 96 px margin.

A 12-column grid: columns 96 px wide, gutter 24 px, margin 96 px. Composition: pick one focal point, give it scale, and let the rest recede. Scale contrast is the main tool: a 200 px numeral next to a 26 px label. Use asymmetry. Overlap a window with a block of colour. Do not box everything in a card: a hairline rule and space are usually enough, and the portal itself is airy around a few strong elements.

## 7. Pace and motion

### Pace: the film is fast and goes point to point

This is a direct instruction from the user: *"a fast-paced, transitional video that goes fast, point to point, no time wasted."* Treat it as a hard requirement, equal to the look.

- **Open on the point.** A scene's focal content is on screen and moving within 0.3 s of its start. Nothing opens on an empty background, a loading state or a title that "settles".
- **Quick entrances.** 0.25 to 0.4 s (`S.rise(el, t, 0.4)`; the engine's defaults are already this fast), stagger 40 to 60 ms, counters 0.8 to 1.2 s. Nothing fades in slower than 0.4 s. A verdict lands in a flash.
- **The voice leads, the picture agrees.** Lines start 0.3 s into their scene (`cues.js`) and end before it does. The picture's key moment lands on the key word. A scene never waits for its line to end.
- **No dead time.** After the last meaningful change a scene holds at most 0.8 s, then the engine cuts away (the last 0.2 s is covered by the transition). Never sit on a finished state. No frame where only the cursor moves for more than 1 s.
- **Footage is edited, not played.** Cut waiting, loading, typing and slow pointer travel: play it at x1.5 to x3 (put the speed in the window tag: "Real screen · x2") and jump to the part that matters (`from`). Play at x1 only where the action is the point (a scan, a click that changes the page). Never speed up text the viewer has to read.
- **One idea per scene.** If a second idea needs more than 2 s, it is its own scene.
- **Transitions are short and carry momentum** (0.3 to 0.45 s, in `cues.js`): the engine does them, and the next scene's content is already arriving as the old one leaves. Design the first 0.4 s of every scene to be a good frame to arrive on.
- **Check it.** After the last round of a scene, render `--range` stills across it (nine frames) and ask of every frame: is something meaningful moving, or is this waiting?

### Motion

- **Easings** (`EASE` in `engine.js`): entrances `out`; camera and wipes `inOut`; counters `out`; a verdict landing is a 14 % scale-down with `out`. Nothing bounces. Never `linear` for movement.
- **Durations**: small things 0.25 to 0.4 s, large things 0.4 to 0.6 s. Stagger siblings by 40 to 60 ms. Overlap: the next thing starts before the last has finished.
- **On the beat of the narration.** `render/cues.js` has the start time and slot of every narrated line (`CUES`): the picture does its main action when the line says it, and the line begins 0.3 s into the scene.
- **The camera** (`pane.camera`) is always moving a little: a slow push-in (1.00 to 1.06 over the scene) and a deliberate move to what matters. Move in 0.6 to 0.9 s with `inOut`.
- **Transitions belong to the engine** (`tl.transition`, set in `cues.js`): a scene's own layers (`S.wrap`, `S.root`, `S.bg`) are the engine's. Start your content at your scene's start time (the scene is revealed over the 0.2 s before it); a scene stays on screen 0.2 s after its end while the next one arrives. Do not fade your own content out at the end.
- **Determinism.** Everything is a pure function of the video time `t`. No CSS transitions or animations, no `requestAnimationFrame`, no `Date`, no `Math.random` (use `rand(seed)` from `engine.js`), no network at render time beyond the footage. A frame rendered by any worker in any order must be identical.
- **Weight.** A frame must stay cheap: no more than about 400 animated elements, no `filter: blur` on large areas, at most one 3000 px dim shadow (`callout dim`) at a time.

## 8. Footage

- Footage is real: recorded frame by frame from the running platform at 2560 x 1440 (a 1280 x 720 page at 2x), with a visible pointer and clicks. `work/footage/<shot>/shot.json` lists its frames, duration and **marks** (named element rectangles in source pixels, with the time they were taken). `loadShot(name)` gives you the shot; `shot.mark('name').rect` is a rectangle.
- **Zoom to the point.** A window shows about 1.3 to 2x of the page, aimed at the relevant region (`pane.view(rect, air)` frames a rectangle; `pane.cover()` fills the pane without bars; `pane.camera(t, view, ease)` animates). The UI text in the window should read at 22 px or more on a 1080p screen.
- **Mark what matters** with `kit.callout`: a saffron outline and a short plain label (3 to 5 words) on the element, following it as the camera moves. A mark is where the element was *when it was recorded*: check on a still that the page has not scrolled since.
- **Windows** are `kit.frameWindow` (a navy title bar with the page's plain name and a "Real screen" tag) or `kit.tabletFrame`. Title bars say who is looking and what they are looking at ("Candidate portal · Admit card", "Controller · Allocation desk"), never a URL.
- **Be honest on screen.** The exam-day camera feed is a recorded clip of the real admit card played as a fake camera: the beat that shows it carries the tag "Camera feed: a clip of the real card". Fast-forwarded footage is labelled "x1.5" or similar in the window's tag. Staged things are not presented as live.
- Footage plays at 1x unless you say otherwise (`pane.play(shot, { at, from, until, speed })`); never freeze on a frame for more than about 1.5 s; the pointer keeps moving.

## 9. Diagrams and illustration

Flat vector, the portal's way: **boxes are cards** (white, hairline, 8 px radius, a navy-800 title); **connectors are 3 px navy lines** with small saffron "packets" travelling along them; the one thing that matters is outlined in saffron; failure is red, success green; labels are in plain words. Draw with divs and inline SVG (`s()` in `engine.js`); animate strokes with `S.draw`. For people, rooms and documents use the portal's line-art tiles (`kit.art`). Other things you may draw: rows of answer bubbles, envelopes and flaps, a padlock, a tray ("set aside"), a row of tokens (a queue), a countdown ring (the portal's `Ring`: navy track, saffron or green arc), a document with a folded corner, a ledger line. No icon fonts, no clip-art, no gradients.

## 10. Copy

Plain, concrete, short. The viewer is an examination controller or a government reviewer who is smart and busy. Say what the thing guarantees ("A repeated bank callback still means one charge"), not what technology does it. Numbers carry units ("1,514 seats", "₹500", "6,000 cards in 24 s"). Western commas, as the product shows them ("1,514", "1,605"). Roll numbers, names and the exam name are as the product shows them. Sentence case for titles; capitals only for kickers, labels and tags.

## 11. The engine and how to work

Commands (from the repository root; stills are cheap, full renders are not: **render only stills and short ranges, never the whole film**; the machine is short of memory, so run one browser at a time):

```sh
# stills of your scene at chosen times, at half size, tiled into one picture you can view
node demo/render/render.mjs --only s02 --stills 10,12,14,18,24,30 --scale 0.5 --dir demo/work/stills/s02 --sheet demo/work/stills/s02/sheet.png --cols 3 --tile 640
# nine evenly spaced stills between two times (to check an animation's timing: look for jumps and overlaps)
node demo/render/render.mjs --only b03 --range 52,53,9 --scale 0.5 --dir demo/work/stills/b03 --sheet demo/work/stills/b03/motion.png
# full size, for reading small text
node demo/render/render.mjs --only s04 --stills 140 --dir demo/work/stills/s04
# an experiment next to the scenes
node demo/render/render.mjs --only ./my-experiment.js --stills 10,12.5,18,31
```

`render/scenes/beats/b03.js` and `s02.js` are working compositions that use most of the kit: read one. Then **look at the pictures** (the `view` tool). Check: legibility at 1920 x 1080, nothing outside the safe area, nothing overlapping that should not, nothing clipped, empty areas that feel accidental, the focal point, the number of things moving at once, the hold at the end. Fix and render again. Plan for several rounds: the first render of a scene is never the last. Compare a still with a real portal screen (any footage frame): it should look like the same family.

A scene module `scenes/<id>.js` (or `scenes/beats/bNN.js`) exports `async function build(tl)` and creates its scene with `tl.scene(id, start, end, { tone, chrome? })`, using the times in `render/cues.js` (`SCENES`, `BEAT_START`, `BEAT_DUR`, `CUES`). It appends content to `S.root`. It may import `engine.js`, `kit.js`, `art.js`, `cues.js` and the SFX file it owns. Do not edit `engine.js`, `kit.js`, `art.js`, `style.css`, `cues.js`, `index.js`, `chrome.js`, `main.js` or `render.mjs`: if you need something from them, put a helper in your own file and say so in your report (or add scene-specific styles with a `<style>` element your module appends to `document.head` once). Footage is read-only.

The rendered text is checked for backend names by `demo/tools/check-text.mjs` (run it on your scene: `node demo/tools/check-text.mjs --only s02`). It must report 0.

Useful engine calls: `S.key(el, prop, t, value, ease)` (props `x y s sx sy r o blur reveal revealY dash w h`), `S.fade/rise/slide/pop/out/draw`, `S.fn((t) => ...)` for anything computed per frame, `pane.play/camera/view/cover/project`, `loadShot`, `rand`, `words`, `num`. Kit: `head`, `stamp`, `bubble`, `omrField`, `card`, `tag`, `table`, `kv`, `timeline`, `stat`, `counter`, `typeIn`, `revealWords`, `pill`, `art`, `artTile`, `frameWindow`, `tabletFrame`, `callout`, `emblem`, `C`, `SAFE`, `SAFE_FULL`.

## 12. Sound

Sound is part of the design. The film has a music bed and sound effects; both are synthesised (nothing is sampled), deterministic, and built by `demo/tools/audio/` from data the scenes provide.

**Sound effects.** Every scene that has a meaningful moment (a number landing, a verdict, a kill) adds cues in its own data file: `render/sfx/<scene>.js` (the tour: `render/tour/sfx/<scene>.js`) exporting

```js
export const sfx = [{ t: 12.4, kind: 'tick', gain: 0.8, pan: 0 }, ...];   // t is absolute video time in seconds; gain 0..1 (default 1); pan -1..1 (default 0)
```

Cue only what the viewer should hear: a handful per beat, not one per element. Put the sound at the frame the picture lands, not before. The kinds (a sound cue with any other kind is rejected):

| kind | what it is | when to use |
|---|---|---|
| `tick` | a tiny soft tick (30 ms) | a number stepping, a list item appearing |
| `count` | a quick roll of ten ticks rising over 0.5 s | a counter running up (cue at its start) |
| `click` | a soft mouse click | a click on the footage |
| `key` | a soft keystroke | typing |
| `pop` | a soft pop (80 ms) | a label or tag appearing |
| `blip` | a tiny pitched data blip | a packet or message arriving |
| `whoosh` | a 0.45 s air sweep; `dir: 'lr' \| 'rl' \| 'up' \| 'down'` | a slide, a camera move, a hand-off |
| `paper` | a paper slide (0.35 s) | a sheet or document moving |
| `thud` | a soft low impact (0.45 s) | something heavy landing |
| `stamp` | a firm, dull thunk with a paper rustle (0.4 s) | `kit.stamp` landing (cue at its `t`) |
| `lock` | a latch click (0.25 s) | sealing, locking |
| `seal` | a seal opening: a crack and a soft shimmer (1 s) | the result seal breaking |
| `scan` | a two-tone scanner beep (0.2 s) | a QR code read |
| `ding` | one soft bell (0.9 s) | one check-mark |
| `chime` | a gentle rising two-note (1.4 s) | a whole thing succeeding |
| `deny` | a short low buzz (0.3 s) | a refusal, a rejected card |
| `kill` | a low drop and a noise burst (0.7 s) | the worker being killed |
| `restart` | a small rising blip (0.35 s) | the worker coming back |
| `riser` | a rising swell (1 to 3 s, `dur` seconds, default 1.5): **t is its climax** | leading into a verdict, a reveal, a scene |
| `hit` | a big impact with a low boom (1.2 s) | a title landing, a part of the film opening |

The engine's transitions and the scene boundaries are cued for you in `render/sfx/transitions.js`.

**Music.** 120 BPM in 4/4 (a beat is 0.5 s; every scene boundary and beat start falls on a half-second, so on a beat), with sections that follow the picture (`MUSIC_PLAN` in `cues.js`): confident, forward-moving and brisk (a clear pulse, rhythmic plucks and shakers at 8ths and 16ths, a short riser into every transition and a hit on the beat it lands), hopeful; a documentary bed with drive, not a trailer; no vocals; nothing that sounds like a known tune. The music leaves room for a voice (a dip around 1 to 4 kHz) and is ducked under the narration by `mux.mjs`.

## 13. Facts you may show (all true, all from the demo exam; do not invent numbers)

Exam: Combined Recruitment Examination 2026, run by the Saptagiri State Recruitment Board. The demo exam has **1,514 applicants**, **30 centres**, **1,605 seats** in three shifts (91 free), shifts on 3 and 4 February 2027 (Shift 1 09:30 to 12:30, Shift 2 14:30 to 17:30, Shift 3 09:30 to 12:30).

The candidate: Asha Rao, roll number **SG26000001**, OBC, ground-floor seating, Tirupati Engineering College 1 (centre C-001), Shift 2, seat 1. Fee **₹500** paid (receipt shown in the portal). Admit card version 1, QR verified "VALID".

Payments: **13** payments received, **2** fees waived, **₹6,500** charged and net, 0 refunds. (The 1,514 applicants were seeded; only 13 paid through the bank simulator: never imply all paid.) Admit cards: **1,514** issued, the cards desk shows "took 4 s" and "414 cards a second on average" (use the desk's own figure, never another). Allocation: 1,514 seated, everyone holds exactly one seat; recomputing the run gives identical digests.

Exam day: **1,462** present and **52** absent; **30** scan hubs; **1,462** sheets received, **1,462** read, 0 held for review, 0 unreadable. Answer key version 1 is final (150 questions a shift, three shifts). All 1,462 sheets scored, normalised across shifts. Check-in at centre C-001, Shift 2: 18 seats, 12 already present when Asha arrives at 13:52, marked present at 13:52 (13 of 18).

Result: revision 1 published at **10:00 IST on Wed 10 Feb 2027**. Asha: raw 115.00 of 150, normalised **125.59**, **rank 27 of 1,462**, 98.1 percentile, **Selected** for Revenue: Field Inspector (cut-off rank 167, 107.26 marks; 18.33 marks above it). Department "Revenue": 7 selected for its posts (7 of 7 vacancies in 2 posts: Field Inspector 6, Senior Clerk 1); notification delivered once and acknowledged. Messages: 1,462 candidates reached (100%); ₹276.91 billed (SMS ₹263.16, WhatsApp ₹13.75).

Platform: 26 of 26 components running; integrity checks: **10 rules, 80 checks across 13 services, all holding**. 13 services, each with its own database; 46 event types and 30 queues (do not show their names); retries after 1 s, 5 s, 20 s, 60 s and 5 min, set aside after 8 tries; replacement admit cards are made ahead of the bulk release.

Scenario 4 (recorded live, the real run): 6,000 candidates seated, admit cards for all of them, the worker killed three times (at 0, 2,800 and 4,000 cards done), 6,000 of 6,000 issued in 24 s including three restarts (250 cards a second), no gaps and no duplicates, then all 80 platform checks hold. Tests: 596 unit, 58 property and 822 integration tests pass; **22 scenarios**, all passing; **one command** runs them.

**The film is general, not niche: it never states how many candidates the platform is built for (no "nine lakh", no "9,00,000", no capacity or scale claim of any kind), on screen or in words.** It describes a recruitment exam platform, and shows this demo exam's own numbers as they are. No full-scale run was done, and none is implied. The measured figures are partial and `docs/operations.md` says how each was measured.

## 14. Who owns what

Each scene has one owner. Shared files (`engine.js`, `kit.js`, `art.js`, `style.css`, `cues.js`, `index.js`, `chrome.js`, `main.js`, `render.mjs`, `DESIGN.md`, everything in `work/footage`) are read-only to scene owners. Footage can only be added by the shoot owners. Sound files (`render/sfx/<scene>.js`) belong to the scene that writes them.
