# Walkthrough video: plan and script (3 minutes)

The brief asks for three minutes or less: the architecture, one candidate from application to published result through the events and queues, then scenario 4 or 11 run live with a worker killed and the invariants holding. It is not a tour of screens. This file is the shot list, the words, the exact commands and a pre-flight checklist, so the recording can be done in one or two takes.

## Before you press record

1. Start from a clean stack and wait for the data to load:
   ```sh
   docker compose down -v && docker compose up -d --build && docker compose wait seed
   ```
2. Open four browser tabs at 1280 px wide, signed in beforehand (see [README](../README.md#demo-accounts)):
   - tab 1: this repository's [solution document, section 4.1](solution.md#41-picture) (the architecture picture),
   - tab 2: Helpdesk, `http://localhost:8080/console/helpdesk` (sign in as Helpdesk),
   - tab 3: Control room, `http://localhost:8080/console` (sign in as Platform admin); open the Diagnostics tab and switch on **Show technical names** so queue and event names are visible,
   - tab 4: Candidate, `http://localhost:8080/portal` (sign in as Candidate).
3. A terminal in the repository root, font large, with the scenario command typed but not run (shown below).
4. Close notifications, hide bookmarks, set the browser zoom so text is readable at 1080p.

## 0:00 to 0:40, the architecture (tab 1)

Show the diagram and say, in this order:

- "ParikshaHub runs a recruitment exam for nine lakh candidates. It is fourteen services, each with its own database and its own database user, so a service cannot read another's data. They talk only through events on RabbitMQ."
- "State and event never disagree: every service writes its change and the event announcing it in one transaction (an outbox), and every consumer ignores a message it has already seen (an inbox). That is what makes a crash between the two harmless."
- "Heavy work, like allocation, admit cards, scanning, scoring and messages, runs in workers fed by queues. Each worker kind scales on its own, retries with back-off, and has a dead-letter queue. Urgent work, like a reissued admit card, uses a priority queue."
- "A result is not 'switched on' at the minute. It is computed and sealed beforehand, and whether anyone can see it is a function of the sealed revision and the exam clock, so nothing has to run at that minute and the lookup service stays up even with scoring stopped."

## 0:40 to 1:50, one candidate, application to published result (tabs 2 to 4)

1. **Tab 4 (Candidate).** "This is Asha's application: the fee is paid through the bank simulator, the seat is allocated, and the admit card was issued." Click through Dashboard, then Admit card (the card shows the roll number, the photograph box, the centre, the QR code and the printed verification code).
2. **Tab 2 (Helpdesk).** Enter the roll number `SG26000001`. "The helpdesk sees every step the platform took for this one candidate, in order, with the service that did it: application submitted, fee received, seat assigned, admit card issued, result published, message sent." Point to two rows.
3. **Tab 3 (Control room).** Open Diagnostics, then Trace lookup, and paste the reference from the helpdesk row. "One trace id follows the request, the job and the events across every service: here are the services in rows, and the queue each message travelled on." Then open Work queues: "these are the queues behind it, with what is waiting, retrying and failed right now."
4. Say the one sentence about correctness: "The result for this candidate became visible only after every sheet was scored against the final answer key, and it carries the key version and the normalisation version that produced it, so any mark can be explained."

If a trace reference is not at hand, use any row of **Session activity** in the Diagnostics tab ("Open trace").

## 1:50 to 3:00, scenario 4 live, with a worker killed

In the terminal (tab 5):

```sh
docker compose run --rm scenario run 4 --seed 7 --scale tiny
```

Narrate while it runs (about a minute at this scale):

- "Scenario 4: admit cards are being generated for the whole exam in the background. The runner kills the card worker with a real SIGKILL halfway, then again."
- Switch to the Control room, Components tab: the card worker restarts, its copy count and state change.
- Switch to Work queues: the card queue drains again after the restart.
- Back in the terminal when it finishes: "The run finished with no gaps and no duplicates: every candidate has exactly one current card, the old ones are invalid, and every platform invariant still holds. The runner exits zero."
- Final frame: Control room, Integrity checks, **Run checks**: "ten of ten rules hold."

## Optional: exam day at the door (add 20 seconds if there is time)

Sign in as `centre001@ssrb.demo` in a fifth tab (`/console/checkin`), choose Shift 2, and paste the candidate's admit card link (or scan it from the candidate tab with the camera): "The invigilator scans the card at the door. The platform checks that it is genuine, current for this centre and this shift, and records the candidate present. A card that was replaced or withdrawn is refused, and the answer shows nothing about the holder beyond the roll number and the seat." Scenario 22 runs this end to end, including a desk that was offline.

## Words to avoid and numbers to quote

- Say "dead-letter queue", "outbox", "inbox", "sealed revision", "exam clock".
- Quote only numbers that are in [operations.md](operations.md) and say how they were measured: card rendering takes about 4 to 5 ms of CPU a card, a full allocation of nine lakh applicants takes 83 to 125 s with a 2 GB heap, storing a nine-lakh-row merit list takes about 14 s on a quiet machine.
- Do not claim the two-million-lookup hour was achieved: the document records what was measured and where it struggled.

## After recording

Upload to Google Drive or Loom with view access, open the link in a private browser window, and put it in the README under "Submission links" and in the submission form.
