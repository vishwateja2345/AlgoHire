# The tour: how a chapter is written

The product tour is data. Each chapter is one file in `script/` (`export const chapter = { id, part, role?, segments: [...] }`); `cues.js` turns the chapters into the timeline, the narration cues, the chapters of the MP4, the music plan and the transitions; `kinds.js` builds each segment into a scene; `sfx/auto.js` derives the sound from the same data and from what the footage really did (clicks, typing, marks). Nothing else needs editing to add a page.

## A chapter

```js
export const chapter = {
  id: 'controller',                 // unique; also the scene-id prefix
  part: 'Controller of Examinations', // the masthead's label while the chapter is on, and its MP4 chapter title
  role: { name: 'Controller of Examinations', job: 'Runs the exam: centres, seats and admit cards.', email: 'controller@ssrb.demo', art: 'hall', tone: 'sun' },
  segments: [ ...scenes in order... ],
};
```
`role.art` is one of the portal's line-art tiles (`apply fee hall keys result sheet verify help`), `role.tone` its tint (`blue sun maroon green`). Chapters are listed, in order, in `script/index.js`. A chapter whose `segments` is empty is skipped.

## A segment (one scene; about 4 to 8 seconds: the tour is fast)

**The words are final**: the user recorded them. Never change `narration.js` to suit a picture; fit the picture to the words.

**Landing on the words.** The recording is measured: every word of every line has a time (`node demo/tools/voice-words.mjs controller.alloc`). Anywhere a page takes a time (`at` of a callout, a fact, a step or a bullet; `t` of a camera move or of an `sfx` cue) you may write the word instead of a number of seconds: `'word:merit'` (when "merit" starts), `'word:the:1'` (the second "the"), `'word:3'` (the fourth word), `'end:status'` (when "status" has been said). A fact that counts up lands as the narrator names it: `{ value: 1514, label: 'candidates seated', at: 'word:seats' }`. For footage, `sync: { mark: 'verdict', word: 'identical' }` works out `from` so that the moment `verdict` was recorded (see `node demo/tools/shot-catalog.mjs t-` for the marks) lands on the word "identical": the recorded click, the number appearing or the stamp is then on the spoken word. Use `speed` (1 to 3) to fit the footage between the words; the first frame holds if a moment was recorded too early to wait for its word. Prefer `sync` and `word:` to any hand-worked number: they stay right if the voice or the layout changes.

Common: `id` (unique in the chapter; it is also the last part of the narration id `<chapter>.<id>` in `../../narration.js`, so the page's words are already written and recorded), `kind`, `dur` (seconds; **optional**: a page is as long as its recorded line needs, the line plus 0.3 s in and 0.3 s of air, rounded up to a half second; give `dur` only to make a page longer when its footage or its numbers need the time), `sayAt` (where the line starts, default 0.3 s), `sfx: [{ t, kind, gain }]` (extra sound cues, `t` from the segment's start).

- **`kind: 'card'`**: the chapter's title card (navy, the role's name big, the job line, the demo e-mail, the answer sheet filling in, the role's tile). 2 s. Narration at most four words ("The Controller of Examinations.").
- **`kind: 'signin'`** and **`kind: 'desk'`**: the real footage. Fields:
  - `shot`: a footage name (`work/footage/<shot>/shot.json`); `from`: second of the footage to start at; `speed`: playback speed (1 to 3; the window's tag then reads "Real screen · x2" by itself). **Edit the footage, do not play it**: skip waiting, typing and slow pointer travel with `from` and `speed`, but never speed up text the viewer has to read.
  - `layout`: `'split'` (window left, panel right; the default), `'flip'` (panel left), `'wide'` (a wide window and a strip of stat tiles under it), `'tablet'` (portrait footage on a tablet; chosen automatically when the footage is portrait).
  - `kicker` (small saffron line: "Controller · Seats"), `window` (the title bar: the plain name of the page), `title` (the headline: at most about 30 characters, two lines at most).
  - `camera`: `[{ t: 0, view: 'cover' }, { t: 2.1, view: 'mark:seated', air: 1.9, dur: 0.8 }, { t: 'mark:verdict', view: {x,y,w,h}, lead: 0.4 }]`. `t` is seconds from the segment's start, or `'mark:<name>'` (the moment that mark was recorded, minus `lead`). `view` is `'cover'` (fill the window), `'all'` (the whole page), `'mark:<name>'`, a rectangle `{x,y,w,h}` in source pixels (2560 x 1440), or `{cx,cy,z}`. The camera also drifts in slowly all the time by itself.
  - `callouts`: `[{ mark: 'seated', label: 'Everyone seated', hold: 2.5, tone: 'saffron'|'green'|'red'|'navy', side: 'top'|'bottom', align: 'left'|'right', dim: false, lead: 0.3, at }]`: a saffron outline with a 3 to 5 word label that appears when the mark was recorded. `mark` must exist in the shot's `shot.json`; a mark is valid only at its recorded time (check on a still).
  - `facts`: `[{ value: 1514, label: 'candidates seated', prefix: '₹', suffix: ' s', decimals: 2, tone: 'good'|'bad', at }]`: stat tiles that count up one after another (0.35 s apart; at most three beside a window, up to four in a `wide` strip). **Every number must be real**: from the footage on screen or `DESIGN.md` section 13.
  - `steps` (sign-in flows): `[{ label: 'Choose the desk', mark: 'role-button' }, { label: 'Confirm', mark: 'dialog' }, { label: 'The desk opens', at: 6 }]`: numbered bubbles that fill when the footage does that step.
  - `bullets`: `['plain sentence', ...]`: short ticks when there are no numbers.
- **`kind: 'numbers'`**: a page of stat tiles (`tiles: [{ value, label, prefix, suffix, tone }]`, `cols`, `tone: 'paper'|'ink'`, `kicker`, `title`).
- **`kind: 'open'`** and **`kind: 'close'`**: the cold open and the end card (already written).

## The rules (read `../../DESIGN.md`, sections 1 to 7 and 10)

- **Fast and point to point.** A page is on screen for 4 to 8 seconds. Open on the point. Every second has something moving; run `node demo/tools/pace-check.mjs --film tour --only <chapter>` and fix every stretch it flags. The recorded line is brisk (about 2.9 words a second) and ends before the scene does: when it has been said, the next callout, count or camera move should already be arriving.
- **Plain words.** No service, queue, function, route, port, trace or exam id; no technology names. Use the product's own words (`web/src/lib/labels.ts`, the page's own headings). `node demo/tools/check-text.mjs --film tour --only <chapter>` must report 0.
- **Real numbers only.** Do not invent, round or imply (the 1,514 applicants were seeded; only 13 paid through the bank simulator). The words are general (no counts); the screen is where the numbers are, so show them. Never state or imply how many candidates the platform is built for.
- **Each page says one thing**: what this desk does, in a sentence, and the one number that proves it. Not a list of buttons.
- Look at stills (`node demo/render/render.mjs --film tour --only <chapter> --stills 1,3,5 --scale 0.5 --dir demo/work/stills/tour-<chapter> --sheet demo/work/stills/tour-<chapter>/sheet.png --cols 3 --tile 640`) and iterate.
