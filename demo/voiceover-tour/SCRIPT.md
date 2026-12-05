# ParikshaHub product tour: the voice-over script

65 lines, 595 words, 4:40.0 of picture. **The tour is fast: every page is a few seconds.** Each line starts where its picture starts and ends before the picture moves on.

## The voice

The narration is **recorded** (ElevenLabs, a brisk male voice, about 2.9 words a second); `tools/voice-fit.mjs` cut the recording into these lines (`audio/<id>.wav`, one folder for both films) and measured every word (`render/voice-data.js`), and the pictures land on the spoken words. This file is the script as it was given to the voice and the table of where each line sits.

- **The script:** `voiceover/script.txt` is the whole narration of both films (89 paragraphs: the short film first, then the tour), one paragraph per screen, nothing in it but words to be read. To get one file per line instead, use `clips/`. The words live in `render/narration.js`; hand an edited script back with `node tools/apply-script.mjs script.txt`.
- **Voice direction used:** calm, plain, quick and sure: a colleague explaining to a colleague, not an announcer. "ParikshaHub" is said "Pareeksha Hub" (the text already spells it that way); there are no spoken counts: the numbers are on the screen.
- **To record it again:** generate the script, then `node tools/voice-fit.mjs --in narration.mp3 --align words.json` (README.md, "Fitting a recording") cuts it into lines and checks each against its slot; `node mux.mjs --film tour` lays them on the picture. A line a little too long is sped up (at most 8 %); one that is still too long is reported, and the fix is to record that line again a little faster.

## The lines

Start is where the line begins in the picture (minutes:seconds). Slot is the longest it may run before the picture moves on. Length is how long the recorded line is (or, for a line not recorded yet, how long a calm voice takes: 2.5 words a second plus a pause after each sentence): every line fits its slot.

| Line | Start | Slot | Length | The words | On screen |
|---|---|---|---|---|---|
| | | | | **Introduction** | |
| open.open | 0:00.3 | 7.0 s | 5.3 s | Every role has a desk. We sign in as each: the public, the candidate, and the officials. | open: One portal. Eleven desks. |
| | | | | **The front door** | |
| front.home | 0:07.8 | 5.0 s | 4.6 s | The public portal: notices, results, and a way to verify any admit card. | Real screen: Front door · Home |
| front.notices | 0:13.3 | 4.5 s | 4.1 s | Every official notice, newest first, each opening to its full text. | Real screen: Front door · Notices |
| front.help | 0:18.3 | 5.5 s | 5.0 s | Help works without signing in: self-service tools, and the questions candidates ask most. | Real screen: Front door · Help |
| front.lookup | 0:24.3 | 3.5 s | 3.3 s | A candidate can look up a result with a roll number and date of birth. | Real screen: Front door · Results |
| front.verify | 0:28.3 | 4.0 s | 3.7 s | Anyone can check that an admit card is genuine without signing in. | Real screen: Front door · Verify |
| front.register | 0:32.8 | 5.0 s | 4.5 s | Registering is one form, once. The profile serves every exam. | Real screen: Front door · Register |
| front.signin | 0:38.3 | 3.0 s | 2.8 s | One sign-in page with a demo account for every desk. | Real screen: Front door · Sign in |
| | | | | **Candidate** | |
| candidate.card | 0:41.8 | 2.0 s | 1.9 s | First, the candidate. | Chapter card: Candidate |
| candidate.signin | 0:44.3 | 3.5 s | 3.0 s | Pick the account, confirm, and the portal opens. | Real sign-in flow: Candidate · Sign in |
| candidate.dashboard | 0:48.3 | 4.0 s | 3.7 s | The dashboard shows where the candidate stands and what happens next. | Real screen: Candidate · Dashboard |
| candidate.application | 0:52.8 | 3.5 s | 3.1 s | The application, submitted with a roll number issued. | Real screen: Candidate · Application |
| candidate.fee | 0:56.8 | 3.0 s | 2.5 s | The fee is paid through the bank with a receipt. | Real screen: Candidate · Fee |
| candidate.admit | 1:00.3 | 4.0 s | 3.4 s | The admit card carries a QR code that anyone can verify. | Real screen: Candidate · Admit card |
| candidate.key | 1:04.8 | 4.5 s | 4.1 s | After the exam, the answer key is published with a window for objections. | Real screen: Candidate · Answer key |
| candidate.result | 1:09.8 | 4.0 s | 3.9 s | And the result? The candidate's rank, score, and selection status. | Real screen: Candidate · Result |
| candidate.messages | 1:14.3 | 3.5 s | 3.2 s | Every message sent to the candidate is kept here. | Real screen: Candidate · Messages |
| | | | | **Finance** | |
| finance.card | 1:18.3 | 1.5 s | 1.1 s | Next, finance. | Chapter card: Finance |
| finance.signin | 1:20.3 | 3.0 s | 2.9 s | Finance sees every payment and settles every dispute. | Real sign-in flow: Finance · Sign-in |
| finance.ledger | 1:23.8 | 3.5 s | 3.4 s | Fees paid, fees waived, and the total amount collected. | Real screen: Finance · Payments |
| finance.disputes | 1:27.8 | 4.0 s | 3.5 s | Disputes appear only when the bank and its confirmation disagree. | Real screen: Finance · Disputes |
| | | | | **Controller of Examinations** | |
| controller.card | 1:32.3 | 2.0 s | 1.6 s | The Controller of Examinations. | Chapter card: Controller of Examinations |
| controller.signin | 1:34.8 | 4.5 s | 4.3 s | The controller runs the exam: centres, seats, and admit cards. | Real sign-in flow: Controller · Sign-in |
| controller.alloc | 1:39.8 | 5.0 s | 4.9 s | Allocation seats everyone in exactly one place, and can prove it by running again. | Real screen: Controller · Seats |
| controller.centres | 1:45.3 | 4.5 s | 4.0 s | Multiple centres, thousands of seats, across different shifts. | Real screen: Controller · Centres |
| controller.cards | 1:50.3 | 3.5 s | 3.0 s | Admit cards are issued in bulk, within seconds. | Real screen: Controller · Cards |
| | | | | **Exam centre** | |
| centre.card | 1:54.3 | 1.5 s | 1.1 s | The exam centre. | Chapter card: Exam centre |
| centre.signin | 1:56.3 | 3.0 s | 2.8 s | A centre's own login opens the check-in desk. | Real sign-in flow: Exam centre · Sign-in |
| centre.checkin | 1:59.8 | 4.5 s | 4.4 s | At the gate, a tablet scans each admit card and marks the candidate present. | Real screen: Exam centre · Check-in |
| centre.count | 2:04.8 | 2.5 s | 2.1 s | The attendance count updates live. | Real screen: Exam centre · Attendance |
| | | | | **Scanning operations** | |
| scanning.card | 2:07.8 | 1.5 s | 1.4 s | Scanning operations. | Chapter card: Scanning operations |
| scanning.signin | 2:09.8 | 4.5 s | 4.1 s | Scanning operations watches the hubs, attendance, and the review queue. | Real sign-in flow: Scanning · Sign-in |
| scanning.sheets | 2:14.8 | 4.5 s | 3.9 s | Scanning hubs send in the sheets, with every received sheet accounted for. | Real screen: Scanning · Sheets |
| scanning.attendance | 2:19.8 | 4.0 s | 3.6 s | Attendance. Every candidate marked present or absent. | Real screen: Scanning · Attendance |
| | | | | **Sheet reviewer** | |
| reviewer.card | 2:24.3 | 1.5 s | 1.0 s | The sheet reviewer. | Chapter card: Sheet reviewer |
| reviewer.signin | 2:26.3 | 3.5 s | 3.1 s | Unreadable sheets wait here for a person to transcribe. | Real sign-in flow: Reviewer · Sign in |
| reviewer.queue | 2:30.3 | 4.0 s | 3.8 s | Every sheet requiring manual review is tracked until resolved. | Real screen: Reviewer · Queue |
| | | | | **Subject expert** | |
| keys.card | 2:34.8 | 1.5 s | 1.2 s | The subject expert. | Chapter card: Subject expert |
| keys.signin | 2:36.8 | 3.5 s | 3.4 s | Subject experts publish the answer key and decide objections. | Real sign-in flow: Keys · Sign in |
| keys.versions | 2:40.8 | 4.0 s | 3.5 s | The answer key is versioned, with questions mapped to each shift. | Real screen: Keys · Versions |
| keys.objections | 2:45.3 | 4.5 s | 4.3 s | Every candidate objection is decided here, before the key is finalised. | Real screen: Keys · Objections |
| | | | | **Results officer** | |
| results.card | 2:50.3 | 1.5 s | 1.2 s | The results officer. | Chapter card: Results officer |
| results.signin | 2:52.3 | 4.5 s | 4.4 s | The results officer scores, normalises, publishes, and informs. | Real sign-in flow: Results · Sign in |
| results.scoring | 2:57.3 | 5.5 s | 5.1 s | Scoring reads every sheet, then normalises across shifts so no shift is luckier. | Real screen: Results · Scoring |
| results.merit | 3:03.3 | 4.0 s | 3.8 s | The merit list ranks every candidate with a cut-off for every post. | Real screen: Results · Merit list |
| results.publish | 3:07.8 | 4.5 s | 4.3 s | Publication is gated. The result stays sealed until the scheduled release time. | Real screen: Results · Publication |
| results.revisions | 3:12.8 | 2.5 s | 2.3 s | Any correction becomes a numbered revision. | Real screen: Results · Revisions |
| results.selections | 3:15.8 | 3.5 s | 3.1 s | Selections are made per post against its vacancies. | Real screen: Results · Selections |
| results.campaign | 3:19.8 | 5.0 s | 4.9 s | Then a campaign reaches every candidate, with delivery tracked for every message. | Real screen: Results · Campaign |
| | | | | **Recruiting department** | |
| dept.card | 3:25.3 | 1.5 s | 1.3 s | The recruiting department. | Chapter card: Recruiting department |
| dept.signin | 3:27.3 | 3.0 s | 2.9 s | Departments see only their own selected candidates. | Real sign-in flow: Department · Sign-in |
| dept.selection | 3:30.8 | 3.0 s | 2.8 s | Selections are mapped to posts and available vacancies. | Real screen: Revenue · Posts |
| dept.notice | 3:34.3 | 4.5 s | 4.4 s | The list arrives as a signed notification, delivered once and acknowledged. | Real screen: Revenue · Notification |
| | | | | **Helpdesk** | |
| helpdesk.card | 3:39.3 | 1.0 s | 0.8 s | The helpdesk. | Chapter card: Helpdesk |
| helpdesk.signin | 3:40.8 | 4.5 s | 4.0 s | The helpdesk finds any candidate and sees their whole story. | Real sign-in flow: Helpdesk · Sign-in |
| helpdesk.search | 3:45.8 | 3.5 s | 3.1 s | Search by roll number, and the candidate's timeline opens. | Real screen: Helpdesk · Lookup |
| helpdesk.timeline | 3:49.8 | 6.0 s | 5.4 s | Application, payment, seat, card, check-in, result. Every step, with its time. | Real screen: Helpdesk · Timeline |
| | | | | **Platform admin** | |
| admin.card | 3:56.3 | 1.5 s | 1.0 s | The platform admin. | Chapter card: Platform admin |
| admin.signin | 3:58.3 | 5.5 s | 4.9 s | The admin runs the platform: the clock, simulators, and fault injection. | Real sign-in flow: Admin · Sign-in |
| admin.control | 4:04.3 | 5.0 s | 4.8 s | The control room shows the whole exam at a glance, with the status of every component. | Real screen: Admin · Control room |
| admin.integrity | 4:09.8 | 4.5 s | 4.1 s | Integrity checks run across the platform, validating every rule. | Real screen: Admin · Integrity |
| admin.diagnostics | 4:14.8 | 4.5 s | 4.3 s | For rehearsals, the admin can move the exam clock and break things on purpose. | Real screen: Admin · Rehearsal |
| | | | | **By the numbers** | |
| numbers.exam | 4:19.8 | 6.5 s | 5.3 s | The exam in numbers: applicants, centres, attendance, and every sheet scored. | numbers: The exam |
| numbers.platform | 4:26.8 | 7.0 s | 6.8 s | The platform: independent services, integrity checks all holding, failure scenarios all passing. | numbers: The platform |
| | | | | **Close** | |
| close.close | 4:34.4 | 5.4 s | 5.2 s | That is Pareeksha Hub. Every desk, every number, every rule checked. | close |
