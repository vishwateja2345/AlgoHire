# The sound of the films

Both films, the short walkthrough (`short`) and the long tour (`tour`), have a music bed and sound effects. All of it is synthesised by `demo/tools/audio/` in plain Node (no samples, no libraries, nothing borrowed or resembling a known tune), from data the scenes already provide. The same inputs always give the same bytes.

## Read this first: nobody has listened to it

The author of this sound is software that cannot hear. The music and the effects were **verified only by measurement** (loudness, peaks, spectrograms, onset times, continuity, determinism); `REPORT.md` has every number and three spectrograms. Measurement cannot say whether something is *pleasant*. Before you ship, open `audition.html`, listen to the bed, the sections and every effect, and change what you do not like (see "Change something" below). Nothing here is precious.

## What it is

**Music.** 120 BPM, 4/4, in D major (the tense section turns to D minor and resolves back). Every scene boundary is on a half second, so on a beat. It is brisk and forward-moving: a soft kick on the beats, 8th-note e-piano arpeggios and rhythmic plucks, shaker and closed hat at 8ths and 16ths, a short riser into every transition that climaxes on the beat the scene lands, and a hit (soft boom, rolled chord, bell) on every part change. The parts: a soft FM electric piano, a warm pad (detuned saws through a slow low-pass and chorus), a round plucked bass, a mallet and a glass bell for melodies, a sine kick, filtered-noise shaker. A seeded generator writes the notes (chord tones on strong beats, a pentatonic ladder between them), so a motif repeats, then changes every eight bars; in `steady` the groove also drops out for four bars and returns.

| mood | what you hear |
|---|---|
| `rise` | a half-beat of pickup, the landing on the title (the first `hit` cue, else two beats in), then the layers join bar by bar, a riser out |
| `curious` | light and plucky, a question-and-answer melody, more space, a half-time kick |
| `steady` | the busiest and most rhythmic: kick on every beat, driving 8th bass, arpeggio, plinks, 16th hats; new motif every 8 bars |
| `tense-resolve` | a minor 8th-note pulse over a low D pedal, a filter and shaker that keep rising, then a major resolution for the last 28 % (or from `resolveAt`) |
| `resolve` | full and warm; the last chord is rolled, rings and decays to silence by 0.3 s before the end |
| `warm` `busy` `calm` `lift` | for the tour: mellow with a half-time pulse / driving 16ths / sparse and spacious / a build from soft to bright |

An unknown mood plays as `steady` (and the report says so). The music leaves room for the narration: the pad is low-passed, the e-piano and lead rolled off above 3 to 4.5 kHz, the shaker kept above 4.8 kHz, and a broad master EQ cut (about 7 dB around 2 kHz) takes the 1 to 4 kHz band down; the report measures the band's energy against its neighbours. The final stem is **-23 LUFS** integrated, each section trimmed (at most 4 dB) so none is much louder than another, with a fade at the start and a long fade at the end.

**Effects.** Twenty kinds (the table in `DESIGN.md` section 12), all short and soft, nothing above about 9 kHz, tails cut about 54 dB under the sound's own peak so they do not smear at this pace. A single cue peaks at or under -10 dBFS at any pan and gain; gain multiplies, pan is equal-power. Pitched ones (`blip`, `scan`, `ding`, `chime`, `restart`, the `seal` shimmer, `count`, the `riser`'s tones) use notes of D, E, G and A, which belong to both the major and the minor key, so they never clash with the bed. Repeats differ a little (pitch, filter, noise, up to 1.1 dB quieter), seeded from the kind and the cue time.

| `t` is... | kinds |
|---|---|
| the moment the sound starts (it is audible within 10 ms) | everything except the next row |
| the **climax**: the swell starts at `t - dur` | `riser` |

Cue only what the viewer should hear, on the frame the picture lands. A cue whose kind, `t`, `gain`, `pan`, `dir` or `dur` is wrong is reported with its file and position, skipped, and the build exits with 1 (unless `--lenient`).

## Rebuild

```sh
node demo/tools/audio/build.mjs --film short          # the walkthrough: render/cues.js + render/sfx/*.js
node demo/tools/audio/build.mjs --film tour           # the tour: render/tour/cues.js + render/tour/sfx/*.js
node demo/tools/audio/build.mjs --film tour --cues some/plan.js [--sfx some/dir]   # another plan (DURATION, MUSIC_PLAN, optionally TRANSITIONS)
```

Options: `--out dir` (default `demo/work/audio/<film>/`), `--seed N` (a different but equally deterministic performance), `--no-verify` (skip the second synthesis that proves determinism), `--lenient`, `--quiet`. The 2.5-minute film is synthesised in about 20 s (longer when the machine is busy) and takes about a minute with the determinism proof and the measurements; a 10-minute film is synthesised in under a minute and needs about 350 MB of memory (the audio is processed in blocks).

It writes, in `demo/work/audio/<film>/` (git-ignored): `music.wav`, `sfx.wav`, `bed.wav` (music stepped down by at most 3 dB under each effect, plus the effects), all 48 kHz, 24-bit, stereo; `audition.html`; `REPORT.md` and `report.json`; `cues.json` (the merged effect list); `sfx-alignment.csv`; `spec-*.png` (spectrograms).

## Audition

Open `demo/work/audio/<film>/audition.html` in a browser: plain `<audio>` controls for the bed, the two stems, the music section by section (`audition/music-<id>.wav`) and **every sound effect alone** with what it is and how often the film uses it (`audition/sfx/*.wav`). The player needs no server.

## Change something

- **A section's mood or length**: `MUSIC_PLAN` in `render/cues.js` (the tour: `render/tour/cues.js`): `{ id, start, end, mood }`. Keep the edges on half seconds. Optional `landing` (seconds, the title landing of a `rise`) and `resolveAt` (seconds, where `tense-resolve` turns major). Rebuild.
- **An effect**: add or edit `{ t, kind, gain?, pan?, dir?, dur? }` in the scene's `render/sfx/<scene>.js`; rebuild. `gain` is 0 to 1 (linear, 1 = the kind's calibrated level).
- **What a mood plays**: `tools/audio/lib/arrange.mjs` (`arrangeSteady`, `arrangeCurious`, ... each a short list of layers; the chord loops are at the top). **The notes' sounds**: `lib/voices.mjs`. **The key and chords**: `lib/theory.mjs`. **How loud things are against each other**: the `amp` defaults in `voices.mjs`; the final level is set by measurement, so only balance matters.
- **An effect's sound or level**: `RECIPES` and `KINDS.<kind>.peakDb` in `lib/sfx.mjs`.
- **Everything is deterministic**: if you like a build, keep the seed; a different `--seed` re-rolls the motifs and the small variations.

## Put it under the picture

`node demo/mux.mjs` uses the built stems automatically (`--film short|tour`; `--film all` is the one film, which `node demo/tools/make-film.mjs` prepares: it joins the two pictures and the two stems, then runs the mix once over the whole) and the recorded lines in `demo/audio/` (one folder holds the lines of both films, found by cue id; every clip starts exactly at its cue's `at`, its pre-roll is already in the file; a clip longer than its slot is sped up by at most 8 %). The mix is -16 LUFS with a voice (-18 for `--bed-only`), true peak at most -1.5 dBTP (checked on the finished file), the picture copied untouched, chapters from `CHAPTERS`, subtitles from the real clip lengths. The cut is the film's `DURATION` (or the picture, if it is shorter): the sound is made to fit the picture, not the other way round.

**The bed breathes.** Its gain is computed from the real clip windows (cue.at to the end of the clip; the first and last word come from `render/voice-data.js`), not detected from the audio. Under a line the music steps down about 7 dB, finished 0.05 s before the first word and returning 0.6 s after the last; in a real gap between lines (1.9 s or more) it lifts 2 dB; around each chapter edge a further lift lets the music's own riser and hit be heard; under the title and the end card the duck eases by about 3.5 dB across the line (a gentle swell) and the music lifts once the line is done. The effects are not ducked. Under all of it sits a floor: in every clip's window the voice is at least 14 dB louder than the music, K-weighted (and 12.5 dB in plain RMS); the promise is 12. Where the music is louder, that line's duck is deeper (up to 16 dB). `work/audio/<film>/MUX.md` lists every line: when it speaks, its loudness, the music's, the ratios, the duck depth.

**Levels.** The voice is brought to -17 LUFS before the mix. The recording has peaks 17 dB above its loudness, so a lookahead limiter holds the few loudest syllables (and nothing else) before one linear gain lands the mix on the target.

```sh
node demo/mux.mjs                      # voice + music + effects (stems and clips found automatically)
node demo/mux.mjs --bed-only           # no voice: the picture with the bed, -18 LUFS
node demo/mux.mjs --no-music           # voice + effects        (--no-sfx: voice + music, --no-bed: voice only)
node demo/mux.mjs --bed my-track.mp3   # your own music instead of music.wav (looped, faded; the same ducking)
node demo/mux.mjs --film tour
```

## What I could not check

Whether it sounds good. Whether the bed's breathing feels natural or pumps. How it sounds on speakers and in earbuds (the bass is rolled off on purpose, the highs capped, but only a listener knows). Whether a motif the seed chose is a motif you like. The numbers say the levels, timing, spectral room, continuity and the voice-over-music ratio are right; your ears decide the rest.

## Last measured (the short film, 147.5 s; the reports have the rest)

| | |
|---|---|
| music stem | -23.0 LUFS, true peak -4.8 dBTP; sections within 2 LU of each other; 1 to 4 kHz 17 dB under the 100 to 1000 Hz band |
| effects stem | 233 cues from the scenes' files, every one found at its time (placement error 0.000 ms; each begins within 5 ms of its `t`); peak -12.8 dBTP |
| bed | -23.2 LUFS, true peak -4.8 dBTP |
| determinism | music, effects and bed byte-identical across two builds (also across two separate processes) |
| voiced cut (the real recording, on a test picture) | -16.0 LUFS, true peak -2.1 dBTP; in all 24 clips the voice is 14.0 dB or more over the music (K-weighted; 12.7 dB plain RMS); duck depth 7 to 10 dB; no line over its slot (`S03.06` and `S05` are sped up 2.7 % and 3.3 %); 14 chapters; picture copied |
