# Cue sheet

Start is where the clip begins in the picture (minutes:seconds). Slot is the longest the clip may run before it meets the next picture. Words / 2.5 is the usual length.

| Clip | Start | Slot | Words | Words spoken | On screen |
|---|---|---|---|---|---|
| S01 | 0:00.8 | 8.7 s | 19 | Pareeksha Hub: the platform behind a nine-lakh-candidate recruitment exam. How it’s built. One candidate’s journey. Then we break it. | Title card: ParikshaHub, the Board, the three parts to come |
| S02.1 | 0:09.8 | 4.4 s | 10 | Thirteen services behind one front door. Each owns its database. | Thirteen service cards behind one front door; a database drum appears on each |
| S02.2 | 0:14.6 | 4.3 s | 10 | They never touch each other’s data. They only announce events. | The message bus draws in; one real event, Application submitted, travels to its three receivers |
| S02.3 | 0:19.0 | 5.0 s | 12 | A record and its announcement are saved together, so they never disagree. | Card: saved together (the record and its announcement) |
| S02.4 | 0:24.2 | 4.8 s | 11 | If the same message arrives twice, it is acted on once. | Card: seen it already? (arrives twice, acted on once) |
| S02.5 | 0:29.5 | 7.5 s | 17 | Slow work runs in the background: retried, then set aside after eight tries. Urgent cards go first. | Card: retry, then set aside after 8 tries; urgent cards first |
| S03.01 | 0:39.5 | 5.8 s | 11 | A candidate applies. The application and its announcement are saved together. | Beat 1 · Apply: real UI on the left, the event flow on the right |
| S03.02 | 0:45.5 | 6.3 s | 12 | He pays at the bank. A repeated callback still means one charge. | Beat 2 · Pay: real UI on the left, the event flow on the right |
| S03.03 | 0:52.5 | 6.8 s | 10 | Seat allocation is repeatable. Recompute it, and the results match. | Beat 3 · Seat: real UI on the left, the event flow on the right |
| S03.04 | 0:59.5 | 6.4 s | 11 | Replacement cards go first. A replaced card stops verifying at once. | Beat 4 · Card: real UI on the left, the event flow on the right |
| S03.05 | 1:06.5 | 7.3 s | 16 | At the gate, a tablet scans the QR code. The answer never depends on other services. | Beat 5 · Check-in: real UI on the left, the event flow on the right |
| S03.06 | 1:14.5 | 6.3 s | 10 | Thirty hubs upload sheets. Interrupted uploads resume; duplicates are ignored. | Beat 6 · Sheet: real UI on the left, the event flow on the right |
| S03.07 | 1:21.0 | 7.4 s | 11 | Marks are normalised across shifts, then sealed until the announced minute. | Beat 7 · Seal: real UI on the left, the event flow on the right |
| S03.08 | 1:29.5 | 5.9 s | 14 | At the announced minute, the seal opens for everyone at once. Rank twenty-seven. Selected. | Beat 8 · Result: real UI on the left, the event flow on the right |
| S03.09 | 1:36.0 | 7.4 s | 16 | The department receives a signed notification: delivered once, acknowledged, and any correction is a numbered revision. | Beat 9 · Department: real UI on the left, the event flow on the right |
| S03.10 | 1:43.5 | 7.4 s | 14 | One timeline for the candidate, and every request can be followed across all services. | Beat 10 · Trace: real UI on the left, the event flow on the right |
| S04.1 | 1:51.6 | 7.4 s | 17 | Now we break it. Scenario four: issue six thousand admit cards, and kill the worker three times. | Scenario 4 introduced; the run log starts |
| S04.k1 | 2:06.5 | 3.6 s | 8 | Kill one: right after the run is planned. | Real run: first kill. The worker dies; the chart marks it |
| S04.k2 | 2:15.2 | 3.6 s | 7 | Kill two: after a batch is saved. | Real run: second kill, after a batch is saved |
| S04.k3 | 2:19.1 | 3.6 s | 8 | Kill three: in the middle of a batch. | Real run: third kill, in the middle of a batch |
| S04.run | 2:22.9 | 4.6 s | 10 | Each time, the worker restarts and the work carries on. | Real run: a new worker took over each time; the count climbs again |
| S04.done | 2:30.2 | 5.7 s | 12 | Six thousand of six thousand. One card each: no gaps, no duplicates. | Real run: 6,000 of 6,000 issued; the audit-trail checks pass |
| S04.inv | 2:36.0 | 6.2 s | 13 | Then all eighty platform checks run against the live system. Every one holds. | Real run: all 80 platform checks hold; the integrity page of the demo exam |
| S05 | 2:47.4 | 8.4 s | 14 | Ten invariants. Twenty-two scenarios. One command runs them all. Nothing lost, nothing counted twice. | Closing card: 10 invariants, 22 scenarios, one command |
