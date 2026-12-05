# The player

One page that presents the two demo films: the 3-minute walkthrough and the full product tour. Plain HTML, CSS and JavaScript; no framework, no CDN, no web fonts from anywhere, nothing fetched but the two films. It looks like the portal (white masthead over the navy navigation bar, hairline cards, uppercase tags, the saffron rule) and works from a folder on disk (`file://`) or from any static server.

## Make it and open it

```sh
node demo/tools/make-player.mjs                 # writes demo/out/player/ (git-ignored)
# put the rendered films next to the page, with these names:
#   demo/out/player/walkthrough.mp4   demo/out/player/tour.mp4
open demo/out/player/index.html
```

Run the first command again whenever `render/narration.js`, `render/cues.js` or `render/tour/cues.js` change (the tour's script is still growing); the page is rebuilt from them and nothing else needs touching. Until a film is there, the stage says `walkthrough.mp4 is not here yet: put the rendered film next to this page.` and the chapters, transcript and notes keep working: a click on a chapter or a line moves a position that does not play, and its captions appear on the card.

Options: `--out <dir>` (another folder), `--no-minify` (CSS and JS as written), `--cues <file>` and `--tour-cues <file>` (other cue modules, for trying a longer tour).

## What it writes

| file | what |
|---|---|
| `index.html` | the page: inline CSS and JS, the chapters, narration lines and caption pages of both films as JSON. About 59 KB without the data. |
| `walkthrough.vtt`, `tour.vtt` | WebVTT captions made from `CUES`: a line is shown from its `at` for as long as its words need at 2.5 words a second, never past the next line or its slot. A long line becomes consecutive pages of at most two lines. |
| `chapters.json` | both films' chapters: `{ t, end, title, group? }`. |
| `fonts/NotoSans-var.woff2` | copied from `render/fonts` when it is there; without it the page uses system fonts. |

The words are `cue.text` (they live in `render/narration.js`); the voice's spelling "Pareeksha Hub" is written ParikshaHub, as in the subtitles. The walkthrough's numbered chapters ("1. Apply" ... "10. Trace") are grouped as the ten steps of one candidate's journey; a tour chapter that has several pages lists them (their `title`) as steps.

## The page

- **Films**: two tabs, remembered in the address (`#tour&t=95`; `t` may also be `1:35` or `1m35s`). The place in each film is remembered in this browser (`localStorage`: `ph-player/pos/<film>`, `ph-player/prefs`) and offered again.
- **Controls** under the film: play, 5 s back and forward, time, a scrub bar with a segment for every chapter and a tip with its name and time, captions, speed (0.75 to 2), volume, full screen. The captions are drawn over the film, so they are there in full screen too; in full screen the controls go away when the pointer rests.
- **Keys** (`?` lists them): Space or K play and pause, J and L 10 s, arrows 5 s and volume, M, C, F, 0 to 9 jump to 0 to 90 %, [ and ] previous and next chapter, < and > speed.
- **Panels**: chapters (the current one lit, the steps filling in), transcript (the line being spoken lit, a click goes there, "Copy transcript"), and what is real and what is not.
- **Accessible**: keyboard first, saffron focus rings, a high-contrast theme (the button, or `prefers-contrast: more`), `prefers-reduced-motion` respected, tabs and the scrub bar with their ARIA roles.

## Sources

`template.html` (markup, icons, the notes), `player.css`, `player.js` (about 800 lines in sections: helpers, state, films and panels, the clock, media, controls, keyboard). `tools/make-player.mjs` squeezes the CSS and JS into the page (comments and white space only) and writes the data.
