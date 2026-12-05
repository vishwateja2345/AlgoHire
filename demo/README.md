# ParikshaHub demo films

Two films, one script, one recorded voice. Everything here is made from the running platform: real screens, real numbers, no mock-ups.

| File in `out/` (made here, not committed) | What it is |
|---|---|
| `ParikshaHub-demo-3min-voiced.mp4` | **The 3-minute walkthrough the brief asks for** (2 min 27 s): how it is built, one candidate from application to published result, scenario 4 run live with a worker killed, the invariants holding |
| `ParikshaHub-tour-voiced.mp4` | **The full tour** (about 4 min 40 s): every sign-in page and every role's desk, with the real numbers on screen |
| `ParikshaHub-demo-3min.mp4`, `ParikshaHub-tour.mp4` | the same pictures with no sound |
| `ParikshaHub-demo.srt`, `ParikshaHub-tour.srt` | subtitles, timed from the real clips |
| `player/index.html` | an interactive page for both films: chapters, transcript, captions, keyboard shortcuts (see [player/README.md](player/README.md)) |

1920 × 1080, 30 frames a second, H.264 with AAC sound at -16 LUFS, chapters and a subtitle track in the file. The voice is a recording (ElevenLabs); the music and the sound effects are synthesised by [tools/audio/](tools/audio/) from the same timing data as the picture ([SOUND.md](SOUND.md)).

## What is on screen

**The walkthrough** is the brief's four parts, in plain language (no service, queue or function names anywhere on screen; `node tools/check-text.mjs` checks every piece of text the film renders):

| Time | Part | What you see |
|---|---|---|
| 0:00 | Title | the platform, the Board, and the three parts to come |
| 0:08 | **How it is built** | one front door, thirteen services with a database each, the shared announcements between them, one real announcement reaching its receivers, and three cards: saved together, seen already, retried then set aside |
| 0:34 | **One candidate** | ten beats: apply, pay, seat, card, check-in, sheet, seal, result, department, trace. Real screens, and beside them who did the work and what was announced |
| 1:34 | **Break it, on purpose** | scenario 4: the admit cards for a whole exam are issued while the card worker is killed three times; the run log, the cards issued second by second with the kills marked, the Admit card desk, then the platform checks running live |
| 2:19 | Ten rules, all holding | the rules on the exam that was just run, and the one command that runs everything |

**The tour** visits the public front door (home, notices, help, result lookup, admit card verification, registration, the sign-in page) and then, for each of the eleven desks, shows the real sign-in (choose the demo account, confirm, the desk opens) and the pages that matter: candidate, finance, controller, exam centre, scanning operations, sheet reviewer, subject expert, results officer, recruiting department, helpdesk and platform admin. Then the exam in numbers, and the end card.

## What is real, what is staged, what is sped up

**Real.** Every screen is the running platform, recorded frame by frame with the cursor and clicks of the recording. One exam, one candidate (Asha Rao, roll SG26000001): the application and fee exist from the demo seed; the exam-day steps were driven through the platform's own interfaces (centre attendance, the scanning hub's resumable upload, the answer key, scoring, normalisation, a staged result). The result page opens by itself when the exam clock reaches the announced minute. The tour is read-only: nothing is published, approved, refunded or changed on camera; the only thing submitted is signing in.

Scenario 4 is a real run recorded once, on one clock: each line of the run log is a plain-language rendering of one line the scenario printed (or of Docker reporting the card worker's container die and start again), shown at the moment it happened. The chart is drawn from the card counts the platform reported every 250 ms, and the three kill markers are the moments the container died. All 80 platform checks ran for real; only the quiet seconds before the last one are shown faster, and the footage says so on its tag.

**Staged, and said so.**
- The check-in tablet's camera is a short clip of the candidate's real admit card, played as the browser's fake camera. The desk's own QR reader decodes it, so the scan, the verdict and the check-in are real; a person holding a card is not. The film labels it "Camera feed: a clip of the real card".
- The exam clock was moved (the platform's rehearsal clock): to 13:52 IST on 3 February 2027 for the check-in, then to seconds before the announced minute of 10 February 2027, 10:00 IST, so the seal opens on camera.
- The answer sheets were generated with realistic answers (the Shift 2 paper made harder, so normalisation has something to do) and uploaded by the scanning hub simulator.
- The demo exam has 1,514 applicants and 30 centres. **The films make no claim about how many candidates the platform is built for**, and no full-scale run is shown or implied. The measured capacity figures are in [docs/operations.md](../docs/operations.md) and [docs/loadtest.md](../docs/loadtest.md), with how each was measured.
- The department page's "Valid" verdict in the tour is the portal's own worked example of checking a signed notification (the portal does not hold the department's secret); the tour says so on screen. The registration form in the tour is filled with fictional values and not submitted.

**Sped up.** Some footage runs faster to fit a beat (the window's tag then reads "Real screen · x1.5"); nothing is sped up that the viewer has to read, and nothing is cut inside a result or a verdict.

## The words

The narration is one list of lines, [render/narration.js](render/narration.js): the single source for the pictures, the cues, the subtitles and the script files. The voice you hear is the recording of those lines.

| File | |
|---|---|
| `voiceover/script.txt` | the whole narration of both films, one paragraph per screen, in order: paste it into a voice tool in one go |
| `voiceover/SCRIPT.md`, `voiceover-tour/SCRIPT.md` | the same with the time, the slot and what is on screen at each line |
| `voiceover/clips/`, `voiceover-tour/clips/` | one text file per line, to generate a line on its own |
| `render/voice-data.js` | the recording, measured: the length of every line and the time each word starts and ends |

**Changing a word.** Edit `render/narration.js` (or paste an edited script back with `node tools/apply-script.mjs voiceover/script.txt`), regenerate the files (`node tools/make-script-files.mjs` and `--film tour`), record the new line, and cut it in (below). A line that no longer fits its screen is reported with how much too long it is.

**Fitting a recording.** `node tools/voice-fit.mjs --in <recording.mp3> --align <words.json>` cuts a single long recording into one clip per line (`audio/<id>.wav`, git-ignored), finds the lines by aligning the recognised words with the script's words, and writes `render/voice-data.js`. `<words.json>` comes from `tools/asr-words.py` (speech recognition with `faster-whisper`: `python3 -m venv work/asr/venv && work/asr/venv/bin/pip install faster-whisper numpy`, then `work/asr/venv/bin/python tools/asr-words.py <recording.mp3> work/voice/words.json`). Without `--align` it cuts at the pauses. The pictures follow the voice: a number, a stamp or a tag lands on the word that names it (`render/voice.js` for the walkthrough, `word:` times and `sync` in [render/tour/SCHEMA.md](render/tour/SCHEMA.md) for the tour; `node tools/voice-words.mjs <id>` prints every word's time).

## Making it again

The platform moves forward with the exam clock, so the shots are taken in order on a fresh stack. This needs Docker, ffmpeg, and Playwright with Chromium (`npx playwright install chromium`). Footage and renders go to `work/` and `out/` (git-ignored); one machine renders one film at a time.

```sh
docker compose -p phdemo up -d --build                        # fresh, seeded
node demo/tools/shoot.mjs cand-application cand-fee cand-card verify-card alloc-determinism cards-desk
node demo/tools/prepare.mjs arrivals                          # exam clock to 13:52 IST on exam day, 12 candidates checked in
node demo/tools/shoot.mjs checkin-desk
node demo/tools/prepare.mjs conduct                           # the rest of the exam: sheets, key, scoring, normalisation, a staged result
node demo/tools/shoot.mjs scanning-desk results-desk-sealed cand-dash-sealed
node demo/tools/prepare.mjs countdown 18 && node demo/tools/shoot.mjs cand-result-live
node demo/tools/shoot.mjs dept-selection helpdesk-timeline control-trace control-integrity
node demo/tools/scenario-live.mjs 7                           # scenario 4, with everything recorded on one clock
node demo/tools/shoot.mjs $(node demo/tools/shoot.mjs | grep '^t-')   # the tour's footage (read-only, against the finished exam)
```

Then the pictures, the sound and the mix (each film is separate; `--film tour` for the tour):

```sh
node demo/render/render.mjs --out demo/out/ParikshaHub-demo-3min.mp4            # about 5 to 7 minutes
node demo/render/render.mjs --film tour --out demo/out/ParikshaHub-tour.mp4
node demo/tools/audio/build.mjs --film short && node demo/tools/audio/build.mjs --film tour
node demo/mux.mjs && node demo/mux.mjs --film tour                              # voice + music + effects, subtitles, chapters
node demo/tools/make-player.mjs                                                 # the player page, in out/player/
```

Quality gates while making it: `node tools/check-text.mjs [--film tour]` (no backend name in any text), `node tools/pace-check.mjs [--film tour]` (no stretch of a second or more where nothing moves), `node tools/tour-stills.mjs <chapter>` and `node render/render.mjs --stills 12,40.5 --dir work/stills` (single frames for review), `node tools/shot-catalog.mjs` (every recorded shot with its marks), `node tools/contact.mjs <shot>` (a contact sheet of one shot).

## Where things are

| Path | |
|---|---|
| [DESIGN.md](DESIGN.md) | the look (the portal's own tokens), the pace rules, the facts the films may quote |
| [SOUND.md](SOUND.md) | the music and effects, how they are built and checked, how the mix is made |
| `render/` | the engine (a frame is a pure function of time), the design kit, the scenes (`scenes/`), the sound cues (`sfx/`), the tour (`tour/`: its pages are data in `tour/script/`), the timing and the words (`cues.js`, `narration.js`) |
| `tools/` | recording (`shoot`, `prepare`, `scenario-live`, `recorder`, `shots/`), the voice (`voice-fit`, `voice-words`, `asr-words.py`, `apply-script`, `make-script-files`), checks, `audio/` (music and effects), `make-player` |
| `mux.mjs` | lays the voice, the music and the effects under a finished picture |
| `player/` | sources of the interactive player |
| `work/`, `out/`, `audio/` | footage, stills and stems; the films; the recorded lines (all git-ignored) |
