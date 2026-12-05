/* The words of the film: the one place the narration lives. Every line is one paragraph of the pasteable script (demo/voiceover/script.txt) and one screen of the picture, in film order:
   the short film first (S01 ... S05, the walkthrough the take-home brief asks for), then the product tour (`<chapter>.<page>`: every sign-in page and every desk).
   These are the words of the recorded voice-over (the author's own edit of the first script). The timing of each line is in cues.js (short film) and tour/cues.js (tour), and the
   measured length and word times of the recording are in voice.js: the picture follows the voice, never the other way round.
   To change a line: edit it here, or hand a whole edited script to `node tools/apply-script.mjs script.txt` (paragraph order = this order). "Pareeksha Hub" is how the voice says
   ParikshaHub (the subtitles turn it back). Plain words: no service, queue or function names, and no claim about how many candidates the platform is built for. */
export const LINES = [
  /* ---- the short film: the walkthrough */
  ['S01', "Pareeksha Hub, built for examinations at scale. How it's built, one candidate's journey, then we break it."],
  ['S02.1', 'Multiple services, one front door. Each owns its database.'],
  ['S02.2', "They never touch each other's data. They only announce events."],
  ['S02.3', 'A record and its announcement are saved together, so they never disagree.'],
  ['S02.4', "If a message arrives twice, it's acted on once."],
  ['S02.5', 'Slow work runs in the background, retried, then set aside after the retry limit.'],
  ['S03.01', 'A candidate applies. The application and its announcement are saved together.'],
  ['S03.02', 'He pays. A repeated bank callback still means one charge.'],
  ['S03.03', 'Seat allocation is repeatable. Recompute it and the results match.'],
  ['S03.04', 'Replacement cards go first. A replaced card stops verifying instantly.'],
  ['S03.05', 'A tablet scans the QR code at the gate. It never waits on other services.'],
  ['S03.06', 'Scanning hubs upload sheets. Interrupted uploads resume. Duplicates are ignored.'],
  ['S03.07', 'Marks are normalised across shifts, then sealed until the announced minute.'],
  ['S03.08', 'At the announced minute, the seal opens for everyone at once. The candidate sees their rank and selection status.'],
  ['S03.09', 'The department gets a signed notification, delivered once, acknowledged, with numbered revisions.'],
  ['S03.10', 'One timeline for the candidate. Every request can be followed across all services.'],
  ['S04.1', 'Now we break it. Thousands of cards, and we kill the worker at different stages.'],
  ['S04.k1', 'Kill one, right after the run is planned.'],
  ['S04.k2', 'Kill two, after a batch is saved.'],
  ['S04.k3', 'Kill three, in the middle of a batch.'],
  ['S04.run', 'Each time, the worker restarts and the work carries on.'],
  ['S04.done', 'Every card accounted for, no gaps, no duplicates.'],
  ['S04.inv', 'Then platform integrity checks run live. Every one holds.'],
  ['S05', 'Multiple rules, multiple failure scenarios, one command. Nothing lost, nothing counted twice.'],

  /* ---- the product tour: every sign-in page and every desk */
  ['open.open', 'Every role has a desk. We sign in as each: the public, the candidate, and the officials.'],

  ['front.home', 'The public portal: notices, results, and a way to verify any admit card.'],
  ['front.notices', 'Every official notice, newest first, each opening to its full text.'],
  ['front.help', 'Help works without signing in: self-service tools, and the questions candidates ask most.'],
  ['front.lookup', 'A candidate can look up a result with a roll number and date of birth.'],
  ['front.verify', 'Anyone can check that an admit card is genuine without signing in.'],
  ['front.register', 'Registering is one form, once. The profile serves every exam.'],
  ['front.signin', 'One sign-in page with a demo account for every desk.'],

  ['candidate.card', 'First, the candidate.'],
  ['candidate.signin', 'Pick the account, confirm, and the portal opens.'],
  ['candidate.dashboard', 'The dashboard shows where the candidate stands and what happens next.'],
  ['candidate.application', 'The application, submitted with a roll number issued.'],
  ['candidate.fee', 'The fee is paid through the bank with a receipt.'],
  ['candidate.admit', 'The admit card carries a QR code that anyone can verify.'],
  ['candidate.key', 'After the exam, the answer key is published with a window for objections.'],
  ['candidate.result', "And the result? The candidate's rank, score, and selection status."],
  ['candidate.messages', 'Every message sent to the candidate is kept here.'],

  ['finance.card', 'Next, finance.'],
  ['finance.signin', 'Finance sees every payment and settles every dispute.'],
  ['finance.ledger', 'Fees paid, fees waived, and the total amount collected.'],
  ['finance.disputes', 'Disputes appear only when the bank and its confirmation disagree.'],

  ['controller.card', 'The Controller of Examinations.'],
  ['controller.signin', 'The controller runs the exam: centres, seats, and admit cards.'],
  ['controller.alloc', 'Allocation seats everyone in exactly one place, and can prove it by running again.'],
  ['controller.centres', 'Multiple centres, thousands of seats, across different shifts.'],
  ['controller.cards', 'Admit cards are issued in bulk, within seconds.'],

  ['centre.card', 'The exam centre.'],
  ['centre.signin', "A centre's own login opens the check-in desk."],
  ['centre.checkin', 'At the gate, a tablet scans each admit card and marks the candidate present.'],
  ['centre.count', 'The attendance count updates live.'],

  ['scanning.card', 'Scanning operations.'],
  ['scanning.signin', 'Scanning operations watches the hubs, attendance, and the review queue.'],
  ['scanning.sheets', 'Scanning hubs send in the sheets, with every received sheet accounted for.'],
  ['scanning.attendance', 'Attendance. Every candidate marked present or absent.'],

  ['reviewer.card', 'The sheet reviewer.'],
  ['reviewer.signin', 'Unreadable sheets wait here for a person to transcribe.'],
  ['reviewer.queue', 'Every sheet requiring manual review is tracked until resolved.'],

  ['keys.card', 'The subject expert.'],
  ['keys.signin', 'Subject experts publish the answer key and decide objections.'],
  ['keys.versions', 'The answer key is versioned, with questions mapped to each shift.'],
  ['keys.objections', 'Every candidate objection is decided here, before the key is finalised.'],

  ['results.card', 'The results officer.'],
  ['results.signin', 'The results officer scores, normalises, publishes, and informs.'],
  ['results.scoring', 'Scoring reads every sheet, then normalises across shifts so no shift is luckier.'],
  ['results.merit', 'The merit list ranks every candidate with a cut-off for every post.'],
  ['results.publish', 'Publication is gated. The result stays sealed until the scheduled release time.'],
  ['results.revisions', 'Any correction becomes a numbered revision.'],
  ['results.selections', 'Selections are made per post against its vacancies.'],
  ['results.campaign', 'Then a campaign reaches every candidate, with delivery tracked for every message.'],

  ['dept.card', 'The recruiting department.'],
  ['dept.signin', 'Departments see only their own selected candidates.'],
  ['dept.selection', 'Selections are mapped to posts and available vacancies.'],
  ['dept.notice', 'The list arrives as a signed notification, delivered once and acknowledged.'],

  ['helpdesk.card', 'The helpdesk.'],
  ['helpdesk.signin', 'The helpdesk finds any candidate and sees their whole story.'],
  ['helpdesk.search', "Search by roll number, and the candidate's timeline opens."],
  ['helpdesk.timeline', 'Application, payment, seat, card, check-in, result. Every step, with its time.'],

  ['admin.card', 'The platform admin.'],
  ['admin.signin', 'The admin runs the platform: the clock, simulators, and fault injection.'],
  ['admin.control', 'The control room shows the whole exam at a glance, with the status of every component.'],
  ['admin.integrity', 'Integrity checks run across the platform, validating every rule.'],
  ['admin.diagnostics', 'For rehearsals, the admin can move the exam clock and break things on purpose.'],

  ['numbers.exam', 'The exam in numbers: applicants, centres, attendance, and every sheet scored.'],
  ['numbers.platform', 'The platform: independent services, integrity checks all holding, failure scenarios all passing.'],

  ['close.close', 'That is Pareeksha Hub. Every desk, every number, every rule checked.'],
];

/** id -> text */
export const N = Object.fromEntries(LINES);
/** the whole script, ready to paste: one paragraph per line */
export const SCRIPT_TEXT = `${LINES.map(([, text]) => text).join('\n\n')}\n`;
