# ParikshaHub walkthrough video

A 2 minute 56 second film (1920 × 1080, 30 frames a second) that follows the four things the brief asks of the walkthrough, in plain language: the architecture, one candidate from application to published result, scenario 4 run with a worker killed, and the invariants holding. It is silent until a voice is laid over it. The words to record, the clip files and the tool that places them are in this folder.

| | |
|---|---|
| `out/ParikshaHub-demo-3min.mp4` | the picture (made by `render/render.mjs`; media is not committed) |
| `voiceover/voiceover.txt` | the narration in order, with the ElevenLabs settings |
| `voiceover/clips/*.txt` | one file per clip, so each can be generated on its own and lands on its picture |
| `voiceover/cue-sheet.md` | for every clip: where it starts, the longest it may run, what is on screen |
| `voiceover/ParikshaHub-demo.srt` | subtitles |
| `mux.mjs` | puts the recorded clips (and music, if you want it) under the picture |
| `tools/scratch-vo.mjs` | a stand-in voice (macOS `say`) to hear the pacing before the real recording exists |

## What is on screen

| Time | Part | What you see |
|---|---|---|
| 0:00 | Title | ParikshaHub and the three parts to come |
| 0:09 | **Architecture** | thirteen services behind one front door, a database each, the message bus between them, one real announcement (Application submitted) reaching its three receivers, and three cards: saved together, seen it already, retry then set aside |
| 0:39 | **One candidate** | ten beats: apply, pay, seat, card, check-in, sheet, seal, result, department, trace. Real screens on the left; on the right who did the work, what was announced and who was told, in the product's own words |
| 1:51 | **Break it** | scenario 4: the admit cards for the whole exam are issued while the card worker is killed three times. A run log, the count of cards issued with the three kills marked, and the Admit card desk, all on one clock |
| 2:47 | Invariants | the ten rules on the exam that was just run, ten of ten holding, and the one command that runs everything |

The film uses no service, queue or function names, in the picture or in the words. The technical names are in [docs/events.md](../docs/events.md), and the control room shows them when **Show technical names** is switched on.

## What is real, what is staged, what is sped up

**Real.** Every screen is the running platform, recorded frame by frame, with the cursor and clicks of the recording. One exam, one candidate (Asha Rao, roll SG26000001), end to end: the application and fee exist from the demo seed; the exam-day steps were driven through the platform's own interfaces (centre attendance, the scanning hub's resumable upload, the answer key, scoring, normalisation, a staged result revision). The result page opens by itself when the exam clock reaches the announced minute. The helpdesk timeline and the trace are read from the platform, not drawn.

Scenario 4 is a real run recorded once, on one clock: each line of the run log is a plain-language rendering of one line the scenario printed (or of Docker reporting the card worker's container die and start again), shown at the moment it happened. The chart is drawn from the card counts the platform reported every 250 ms, and the three kill markers are the moments the container died. All 80 platform checks ran for real; only the 15 seconds of silence before the last one is played five times faster.

**Staged, and said so.**
- The tablet's camera is a short clip of the candidate's real admit card, played as the browser's fake camera. The desk's own QR reader decodes it, so the scan, the verdict and the check-in are real; a person holding a card is not.
- The exam clock was moved (the rehearsal clock): to 13:52 IST on 3 February 2027 for the check-in, then to 18 seconds before the announced minute of 10 February 2027, 10:00 IST, so the seal opens on camera.
- The answer sheets were generated with realistic answers (the Shift 2 paper made harder, so normalisation has something to do) and uploaded by the scanning hub simulator.
- The exam has 1,514 applicants and 30 centres. The title says the platform was designed for nine lakh candidates; no full-scale run is claimed anywhere.

**Sped up.** Some footage runs 1.1 to 1.7 times faster to fit a beat; nothing is cut inside a result or a verdict.

## Adding the voice

1. In ElevenLabs, generate each file in `voiceover/clips/` as its own clip (settings are at the top of `voiceover/voiceover.txt`). Save the audio as `audio/<clip id>.mp3`, for example `audio/S01.mp3`, `audio/S03.04.mp3`.
2. `node mux.mjs` places every clip at its start, speeds a long one up by at most 8 percent, normalises the loudness to -16 LUFS, writes the subtitles from the real clip lengths and carries them as a soft track. The picture is not re-encoded.
   - `node mux.mjs --music bed.mp3` adds a music bed that ducks under the voice.
   - `node mux.mjs --single voiceover.mp3 --at 0.8` places one long recording instead of clips.
   - A clip that runs into the next picture is reported; regenerate it a little faster.
3. To hear the pacing first: `node tools/scratch-vo.mjs` writes a stand-in voice to `audio-scratch/`, and `node mux.mjs --audio audio-scratch --out out/scratch.mp4` puts it under the picture. It is a placeholder, not the deliverable.

## Making it again

The platform moves forward with the exam clock, so the shots are taken in order on a fresh stack. This needs Docker, ffmpeg, and Playwright with Chromium (`npx playwright install chromium`).

```sh
docker compose -p phdemo up -d --build                       # fresh, seeded
node demo/tools/shoot.mjs cand-application cand-fee cand-card verify-card alloc-determinism cards-desk
node demo/tools/prepare.mjs arrivals                          # exam clock to 13:52 IST on exam day, 12 candidates checked in
node demo/tools/shoot.mjs checkin-desk
node demo/tools/prepare.mjs conduct                           # the rest of the exam, sheets, key, scoring, normalisation, a staged result
node demo/tools/shoot.mjs scanning-desk results-desk-sealed cand-dash-sealed
node demo/tools/prepare.mjs countdown 18 && node demo/tools/shoot.mjs cand-result-live
node demo/tools/shoot.mjs dept-selection helpdesk-timeline control-trace control-integrity
node demo/tools/scenario-live.mjs 7                           # scenario 4, with everything recorded on one clock
node demo/render/render.mjs --out demo/out/ParikshaHub-demo-3min.mp4
node demo/tools/make-script-files.mjs                         # voiceover/ files from render/cues.js
```

`render/cues.js` is the one place that holds the timing and the words; the picture, the clip files, the cue sheet and the mux all read it. Footage lives in `work/footage/` (not committed); `node tools/contact.mjs <shot>` writes a contact sheet of any shot, and `node render/render.mjs --stills 12,40.5 --dir work/stills` writes single frames for review.
