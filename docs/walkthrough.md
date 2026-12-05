# Walkthrough video (3 minutes)

[Watch the assessment walkthrough (2:28)](https://drive.google.com/file/d/1PhAWEfcbao6sCSrrhP_X1dGwTDFY6nsv/view?usp=drivesdk) or [download the MP4](https://github.com/vishwateja2345/AlgoHire/releases/download/assessment/ParikshaHub-Walkthrough.mp4).

The walkthrough shows the architecture, follows one candidate from application to published result, and shows a recorded run of scenario 4. The card worker was killed three times. All cards were issued, and the run checked the platform invariants. The footage uses a synthetic exam and identifies when the exam clock moves or the recording is sped up. See the [recording notes](../demo/README.md#what-is-real-what-is-staged-what-is-sped-up) for details.

The walkthrough is the first part of a longer local film. The second part tours the public pages and staff desks. The [event and queue catalogue](events.md) names the producers, consumers, versions and retry rules behind the steps shown.

## The narration

The words are one list, [demo/render/narration.js](../demo/render/narration.js), and `demo/voiceover/script.txt` is the same text as one script, a paragraph per screen. The film's pictures land on the spoken words; the timing is measured from the recording ([demo/README.md](../demo/README.md#the-words)).

## If you would rather record it live

The same four parts, in about this order. Start from a clean stack and wait for the data to load:

```sh
docker compose down -v && docker compose up -d --build && docker compose wait seed
```

Sign in beforehand (see [README](../README.md#demo-accounts)) in four tabs at 1280 px wide: the Candidate portal, the Helpdesk, the Control room, and this repository's [solution document, section 4.1](solution.md#41-picture) for the picture of the architecture. A terminal in the repository root with the scenario command typed but not run.

**0:00 to 0:40, the architecture.** Thirteen services behind one front door, each with its own database and its own database user, so no service can read another's data. They talk only through events on a message bus. A record and the announcement of it are saved together, so they never disagree even across a crash; a message that arrives twice is acted on once. Slow work runs in the background, is retried with back-off, is set aside after eight tries, and urgent work (a replacement admit card) goes first. A result is computed and sealed beforehand; whether anyone can see it depends on the sealed revision and the exam clock, so nothing has to run at the announced minute.

**0:40 to 1:50, one candidate.** In the Candidate tab: the application, the fee, the admit card with its QR code. In the Helpdesk tab: enter `SG26000001` and read the timeline, every step in order. In the Control room: Diagnostics, Trace lookup, paste a reference from the timeline; one reference follows the request across the services it touched. Say the one sentence about correctness: the result became visible only after every sheet was scored against the final key, and it carries the key and normalisation versions that produced it, so any mark can be explained. Optionally add the exam-day check-in desk (`centre001@ssrb.demo`, `/console/checkin`): a card is scanned, checked as genuine and current for this centre and shift, and the candidate is marked present.

**1:50 to 3:00, scenario 4 live.**

```sh
docker compose run --rm scenario run 4 --seed 7 --scale tiny
```

The card worker is killed three times while the cards for the whole exam are issued. Show the Control room's Components tab as it restarts, then the run finishing with no gaps and no duplicates and every platform invariant holding, then Integrity checks, **Run checks**: all ten rules hold.

## Numbers to quote

Only numbers that are in [operations.md](operations.md), with how they were measured. The demo exam has 1,514 applicants and 30 centres; it is a demonstration, not a full-scale run, and no claim about capacity is made in the film. Do not claim a result-day lookup load that was not measured.
