# ParikshaHub short film: the voice-over script

24 lines, 269 words, 2:27.5 of picture. **The film is fast and goes point to point.** Each line starts where its picture starts and ends before the picture moves on.

## The voice

The narration is **recorded** (ElevenLabs, a brisk male voice, about 2.9 words a second); `tools/voice-fit.mjs` cut the recording into these lines (`audio/<id>.wav`, one folder for both films) and measured every word (`render/voice-data.js`), and the pictures land on the spoken words. This file is the script as it was given to the voice and the table of where each line sits.

- **The script:** `voiceover/script.txt` is the whole narration of both films (89 paragraphs: the short film first, then the tour), one paragraph per screen, nothing in it but words to be read. To get one file per line instead, use `clips/`. The words live in `render/narration.js`; hand an edited script back with `node tools/apply-script.mjs script.txt`.
- **Voice direction used:** calm, plain, quick and sure: a colleague explaining to a colleague, not an announcer. "ParikshaHub" is said "Pareeksha Hub" (the text already spells it that way); there are no spoken counts: the numbers are on the screen.
- **To record it again:** generate the script, then `node tools/voice-fit.mjs --in narration.mp3 --align words.json` (README.md, "Fitting a recording") cuts it into lines and checks each against its slot; `node mux.mjs` lays them on the picture. A line a little too long is sped up (at most 8 %); one that is still too long is reported, and the fix is to record that line again a little faster.

## The lines

Start is where the line begins in the picture (minutes:seconds). Slot is the longest it may run before the picture moves on. Length is how long the recorded line is (or, for a line not recorded yet, how long a calm voice takes: 2.5 words a second plus a pause after each sentence): every line fits its slot.

| Line | Start | Slot | Length | The words | On screen |
|---|---|---|---|---|---|
| | | | | **Title** | |
| S01 | 0:00.4 | 7.8 s | 6.5 s | Pareeksha Hub, built for examinations at scale. How it's built, one candidate's journey, then we break it. | Title: ParikshaHub, the Board, an answer sheet filling in, and the three parts to come |
| | | | | **Architecture** | |
| S02.1 | 0:08.3 | 4.3 s | 4.0 s | Multiple services, one front door. Each owns its database. | One front door over thirteen service cards, each with its own database |
| S02.2 | 0:12.9 | 4.6 s | 3.3 s | They never touch each other's data. They only announce events. | The walls between databases; announcements travel on one shared bus |
| S02.3 | 0:17.8 | 5.2 s | 3.9 s | A record and its announcement are saved together, so they never disagree. | One service: the record and its announcement saved together |
| S02.4 | 0:23.3 | 3.9 s | 3.0 s | If a message arrives twice, it's acted on once. | The same message arrives twice and is acted on once |
| S02.5 | 0:27.5 | 5.9 s | 4.9 s | Slow work runs in the background, retried, then set aside after the retry limit. | Retries 1 s, 5 s, 20 s, 60 s, 5 min, then set aside after 8 tries; urgent cards overtake |
| | | | | **One candidate** | |
| S03.01 | 0:34.3 | 4.9 s | 4.2 s | A candidate applies. The application and its announcement are saved together. | Step 1, Apply: the real application page with the roll number marked; the record and its announcement saved at the same instant |
| S03.02 | 0:39.8 | 4.9 s | 3.9 s | He pays. A repeated bank callback still means one charge. | Step 2, Pay: the real fee page; the bank confirms twice, one ledger line (Rs 500) |
| S03.03 | 0:45.3 | 4.4 s | 3.9 s | Seat allocation is repeatable. Recompute it and the results match. | Step 3, Seat: the real allocation desk; two runs with matching fingerprints; 1,514 seated |
| S03.04 | 0:50.3 | 4.9 s | 4.5 s | Replacement cards go first. A replaced card stops verifying instantly. | Step 4, Card: a replacement overtakes the bulk cards; the old card reads INVALID, the new one VALID |
| S03.05 | 0:55.8 | 6.6 s | 4.4 s | A tablet scans the QR code at the gate. It never waits on other services. | Step 5, Check-in: the real tablet scan, ADMIT; present 12 to 13 of 18 (camera feed is a clip of the real card) |
| S03.06 | 1:02.8 | 5.2 s | 5.0 s | Scanning hubs upload sheets. Interrupted uploads resume. Duplicates are ignored. | Step 6, Sheet: 30 hubs light up; 1,462 sheets received and read |
| S03.07 | 1:08.3 | 4.9 s | 4.2 s | Marks are normalised across shifts, then sealed until the announced minute. | Step 7, Seal: three shifts normalised, a padlock, the countdown to 10:00 |
| S03.08 | 1:13.9 | 7.3 s | 6.2 s | At the announced minute, the seal opens for everyone at once. The candidate sees their rank and selection status. | Step 8, Result: the countdown reaches zero, the seal opens; 125.59, rank 27 of 1,462, SELECTED |
| S03.09 | 1:21.8 | 6.0 s | 5.2 s | The department gets a signed notification, delivered once, acknowledged, with numbered revisions. | Step 9, Department: the signed notification delivered once and acknowledged; revision 1; 7 of 7 posts |
| S03.10 | 1:28.3 | 5.9 s | 4.7 s | One timeline for the candidate. Every request can be followed across all services. | Step 10, Trace: the candidate’s one timeline beside a single request followed step by step |
| | | | | **Break it** | |
| S04.1 | 1:34.8 | 6.4 s | 5.0 s | Now we break it. Thousands of cards, and we kill the worker at different stages. | Scenario four introduced: 6,000 candidates, 6,000 admit cards, three kills |
| S04.k1 | 1:46.6 | 3.6 s | 2.5 s | Kill one, right after the run is planned. | Real run: the first kill; the worker stops, the chart marks it |
| S04.k2 | 1:55.4 | 3.2 s | 2.2 s | Kill two, after a batch is saved. | Real run: the second kill, after a batch is saved |
| S04.k3 | 1:58.8 | 3.6 s | 2.6 s | Kill three, in the middle of a batch. | Real run: the third kill, in the middle of a batch |
| S04.run | 2:02.9 | 4.4 s | 3.2 s | Each time, the worker restarts and the work carries on. | Real run: each time a new worker takes over and the count climbs again |
| S04.done | 2:08.8 | 4.6 s | 3.5 s | Every card accounted for, no gaps, no duplicates. | Real run: 6,000 of 6,000 issued, no gaps and no duplicates |
| S04.inv | 2:13.9 | 4.8 s | 4.1 s | Then platform integrity checks run live. Every one holds. | Real run: all 80 platform checks hold |
| | | | | **Close** | |
| S05 | 2:19.9 | 6.2 s | 6.0 s | Multiple rules, multiple failure scenarios, one command. Nothing lost, nothing counted twice. | Closing: ten rules, 22 scenarios, one command, the numbers |
