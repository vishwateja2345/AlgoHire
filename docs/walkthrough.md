# Walkthrough video (3 minutes)

The brief asks for three minutes or less: the architecture, one candidate from application to published result through the events and queues, then scenario 4 or 11 run live with a worker killed and the invariants holding. It is not a tour of screens.

**The film is made.** [demo/](../demo/README.md) holds it: a 2 minute 56 second picture of exactly those four parts, the narration to record (24 short clips, with a cue sheet and subtitles), and the tool that lays the recorded voice under the picture. The picture is silent until the voice is added. What is real, what is staged and what is sped up is spelled out in [demo/README.md](../demo/README.md#what-is-real-what-is-staged-what-is-sped-up).

The film speaks in plain language and uses no service, queue or function names. The technical names (46 events, 30 queues, and who consumes what) are in [events.md](events.md), and the control room shows them when **Show technical names** is on.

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

Only numbers that are in [operations.md](operations.md), with how they were measured: card rendering takes about 4 to 5 ms of CPU a card, a full allocation of nine lakh applications takes 83 to 125 s with a 2 GB heap, storing a nine-lakh-row merit list takes about 14 s on a quiet machine. The demo exam has 1,514 applicants; do not present it as the nine-lakh run, and do not claim the two-million-lookup hour was achieved.

## After recording

Upload to Google Drive or Loom with view access, open the link in a private browser window, and put it in the README under "Submission links" and in the submission form.
