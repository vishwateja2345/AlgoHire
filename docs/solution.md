# ParikshaHub — solution document

ParikshaHub takes the fictional Saptagiri State Recruitment Board exam from application to final selection. The design puts the critical checks in database constraints, versioned state and publication gates. The tests exercise those checks under retries, reordering and worker termination.

> Reading guide: §1 what is built · §2 requirements I derived · §3 conflicts and open questions, with what I decided · §4 architecture · §5 decision records · §6 invariants → mechanism → proof · §7 scenario status · §8 testing · §9 known bugs and limitations · §10 where AI was used.
> Companion documents: [README](../README.md) (run it), [events.md](events.md) (every event/queue), [openapi.yaml](openapi.yaml) (every endpoint), [operations.md](operations.md) (result day, numbers, cost), [dev-guide.md](dev-guide.md) (how a service is built).

## 1. What is built

* **14 services** communicate through RabbitMQ. The gateway is stateless. Each of the other 13 services owns a PostgreSQL database and credentials: `gateway`, `identity`, `applications`, `payments`, `allocation`, `admitcards`, `scanning`, `keys`, `scoring`, `results`, `lookup`, `notifications`, `departments`, `ledger`.
* **8 independently scalable worker deployments** running the heavy queue consumers: `allocation-worker`, `cards-worker`, `scan-worker` (OMR), `scoring-worker`, `payments-worker`, `notify-worker`, `results-worker`, `dispatch-worker`.
* **5 simulators with failure switches** (payment gateway, SMS vendor, WhatsApp vendor, scanning hub, department endpoint) plus a *legacy consumer* fixture that plays an old build of a service.
* **Scenario runner** (`scenarios/`): the 18 scenarios of the brief as code, driven only through documented HTTP interfaces, fault-injecting, repeatable from a seed, finishing with every invariant check and simulator ground truth; the same scenarios run as vitest tests.
* **Kernel library** (`libs/kernel`) that gives every service the same guarantees: transactional outbox, inbox de-duplication, retry/DLQ topology, priority queues, per-exam virtual clock, trace propagation, idempotency keys, fault injection.
* React + Vite web app (candidate portal, public result lookup and QR verification, staff consoles, a control room that shows queues/replicas/clock/invariants/traces, department portal).

## 2. Requirements I derived

The brief states facts, quotes and invariants, not requirements. These are the requirements I extracted (R-numbers are referenced by the tests and ADRs). *Invariant n* refers to the ten numbered invariants of the brief.

| # | Stakeholder says | Derived requirement | Mechanism |
|---|---|---|---|
| R1 | Chairman: "never wrong … exact minute … everyone at once" | A result is invisible until the announced instant, visible to every client from that instant without any process having to do something at that instant, and cannot be partially visible. | Staged and sealed revision; the lookup gate is a pure function of (revision state, exam clock). §3 D1 |
| R2 | Chairman: "every change visible and explained" | A published revision is immutable; corrections are new numbered revisions with a mandatory reason and per-candidate diff, visible to the candidate and pushed to affected departments. | Immutable rows (trigger), digest per revision, `explain` payload, selection deltas. D12, D18 |
| R3 | Controller: capacity, accessibility, fairness, determinism, centre cancellation | No (centre, shift) over capacity at any moment; accessibility needs always met when supply exists; same input ⇒ same output; cancellation moves only the affected candidates. | Rounds + accessibility lane + water-filling in a pure function; DB CHECK/UNIQUE constraints; digests. D6–D8 |
| R4 | Finance: idempotent money | One fee per applicant; refund exactly once per upheld objection; gateway callback and status query disagree, time out and repeat. | Status query is authority; one live intent per (candidate, purpose); unique ledger refs; conditional state transitions. D5 |
| R5 | Scanning agency | Resumable, idempotent uploads; duplicate batches harmless; unreadable sheets go to humans; corrupt images never block. | Offset-based chunk protocol, one sheet per roll (DB constraint), review queue, quarantine + alert. D2, D15 |
| R6 | Subject experts: provisional/revised key, multi-answer, dropped question | Keys are versioned data; one key version covers **all** shifts atomically; dropped ⇒ +1 for everyone; multi-answer accepts any. | Key sets, scoring against a version is all-or-nothing, domain scoring function. D3 |
| R7 | IT cell: 20 lakh visitors; SMS 100/s drops 2%; WhatsApp costs more, late receipts | Lookups survive peak with scoring stopped; 9 lakh notifications inside 30 minutes through a 100/s vendor; unreached candidates found and reached another way without duplicates. | Read model + Redis; capacity-planned dual-lane dispatch; at-most-once per channel; receipt reconciler + escalation ladder. D1, D9 |
| R8 | Departments: list + know at once, even if their server was down | Signed notifications, never lost, ordered, pullable. | Per-department sequence, HMAC-signed webhooks, retries for days on the exam clock, pull feed. D10 |
| R9 | Helpdesk: where is my admit card, why did my marks change | Every candidate-visible state is explainable from data. | Admit card status + position in queue; `explain` reasons that sum to the delta; per-candidate timeline. D11 |
| R10 | Invariants 1–10 | Everything above holds under concurrency, retries, restarts and reordering. | §6 |
| R11 | Architecture section | Services own data; workers per concern, scalable alone; priorities; back-pressure; state/event atomicity; idempotent consumers; sagas with a failure answer; files in object storage; rebuildable read models; time as input; end-to-end tracing; versioned keys/normalisation. | §4 |
| R12 | Environment section | One command from a clean clone; run N copies of any worker; kill any component and watch the rest cope; tests, scenarios and load test the same way; simulators with failure switches; public URL. | Compose stack, Makefile, chaos endpoints, deploy overlay. |

## 3. Where stakeholders pull against each other, and what I decided

Each decision lists the conflict, the options, the choice and the consequence. Items marked ⚑ were genuinely open in the brief (it gives no answer).

**D1 — "Exact minute for everyone" vs "20 lakh lookups in the first hour".**
Options: (a) flip a flag/cache at the minute; (b) publish by deploying; (c) make visibility a pure function of the clock. Chosen (c). Results are computed and *staged* (sealed) before the minute; the read-model service stores them with `publishAt`; every lookup computes `visible = revision READY ∧ examClock ≥ publishAt`. Nothing has to run at the minute, there is nothing to invalidate, replicas cross the instant together (NTP skew only), and the results/scoring services may be dead at that moment. Before the minute the API answers `425` with the announced minute and **no result data**. A staged revision becomes `READY` only when every row has arrived (count check) and the lookup service acknowledged it; if it is not acknowledged by the minute, nothing is served and an alert fires (fail closed, never partial).

**D2 ⚑ — Unreadable sheets: when must scoring wait? (scenario 8)**
Raw scoring of machine-read sheets never waits. The review queue must be **empty** (every sheet transcribed or voided, no unresolved attendance conflicts, no sheet missing for a present candidate) only for **final normalisation** (shift means/SDs depend on every candidate) and **publication**. Both gates are enforced fail-closed with explicit blocker lists (`/internal/.../coverage` of scanning and scoring), so "published only when every sheet has been scored against the final key" is checked, not assumed.

**D3 — A revised key applied to two of three shifts (last year).**
A key *version* is one global set covering every shift; publishing it is one transaction; scoring against a version is a run over all shifts and completes all-or-nothing; the publication gate demands the final version, scored everywhere, with a normalisation run that is not stale (input digest equals the current eligible set). A mixed state cannot reach publication.

**D4 ⚑ — When is an objection "upheld"?**
The brief says "refunded if upheld". I define: upheld iff the contested question's key entry changed in the revised key against the version the objection was filed on (answer changed, alternate answer added, or question dropped). Decided exactly once; the refund is keyed by objection id, so redelivery of the decision cannot refund twice.

**D5 — Gateway callback and status query "do not always agree"; timeouts; duplicates.**
The callback is a *trigger*, the status query is the *authority*: money moves to `CAPTURED` only when the query confirms the amount. A timeout means "unknown", never "failed" (a new attempt would risk a double charge); the intent stays `PENDING` and creation is retried with the same idempotency key. One live intent per (candidate, purpose, ref) is a partial unique index. `CHARGE`/`REFUND` ledger entries have unique references, so a duplicate callback, a late callback and a retry all collapse to one entry. If the gateway captures twice anyway, the duplicate is refunded automatically, exactly once. Disagreement that cannot be resolved (callback says paid, query says failed) becomes `DISPUTED` for finance — never silently captured.

**D6 ⚑ — What does "fair" allocation mean?**
"By district preference, then by application time" has two readings. Serial (each applicant takes their best available, in time order) lets an early applicant's *second* preference beat a later applicant's *first*. I implement **rounds**: every applicant's first preference is considered (in application-time order) before anyone's second, and so on; round 4 is a deterministic fallback (district with most remaining capacity) so nobody is stranded while seats remain. **Accessibility lane first**: candidates needing ground-floor seats/scribes are placed before the general lane, only into slots that have those resources, and ground-floor seats stay reserved until the lane is done, so a later round never finds them taken. **Shifts are balanced on purpose**: normalisation assumes comparable shift populations, so within a district the slot with the largest remaining capacity is chosen (ties by a seeded hash) instead of filling shift 1 first.

**D7 ⚑ — "Run it again on the same data, get exactly the same result" vs late applications and cancellations.**
The allocation is a pure function of (applicants, slots, seed). Each run stores an input digest and an output digest; re-running unchanged data is a no-op (`UNCHANGED`). Later changes are *incremental operations* (top-up, cancel-move, withdrawal) that by construction never reshuffle people who do not need to move. A full re-run over changed data needs an explicit `replace`.

**D8 — Centre cancels three days before the exam (scenario 3).**
Only the cancelled centre's candidates move, accessibility first, preferring same district and same shift. Each gets a new assignment version; the admit-card service reacts by invalidating the old card **immediately** (the old QR shows invalid at once) and issuing the new one at urgent priority; notifications are keyed by (candidate, card version), so each candidate is told once even if events repeat.

**D9 ⚑ — 9 lakh notifications in 30 minutes through a 100/s SMS vendor.**
Arithmetic: 100/s × 1,800 s = 180,000 — 20% of the audience. Options: wait 2.5 hours; buy throughput (not available); split by capacity. I plan **two lanes in parallel**: the first ⌊100 × window × 0.9⌋ targets (stable order = hash of candidate id) go by SMS, the rest by WhatsApp (dearer; reliable; receipts late), both rate-limited by Redis token buckets shared by every worker replica. **No duplicate on a channel is structural**: a unique (notification, channel) delivery row is *reserved before* the vendor call; a definitive rejection (429/503) releases it and retries; any ambiguous outcome (timeout after send, crash after send) is **never** retried on the same channel. SMS drops are silent, so a missing delivery receipt after the timeout is treated as "not reached" and the notification is **escalated to the next channel** (SMS → WhatsApp → in-app inbox). WhatsApp's late receipts get a longer timeout so they are not mistaken for failures. Cost of the plan is reported per campaign.

**D10 — Departments must know at once, even when their server is down.**
A department gets signed webhooks (HMAC over timestamp + body) in per-department sequence order, retried with back-off for days on the exam clock, **and** a pull feed with the same signed bodies and sequence numbers, so a department that was down detects a gap and catches up without our help. Verification instructions are in [events.md §4](events.md) and a verifier is built into the department portal.

**D11 — Helpdesk: "why did my marks change?"**
Each mark carries an `explain` payload: per-question reasons (answer changed / alternate accepted / dropped) whose deltas sum to the raw change, plus the normalisation parameters before/after. Every mark names its sheet image, key version and normalisation version (invariant 5). The candidate sees it in the result; the helpdesk sees a per-candidate timeline that answers "where is the admit card" with queue position and ETA.

**D12 — Normalisation is data; and it can be wrong after publication (scenario 14).**
The formula is fixed by the brief; its *parameters and population rules* are a versioned **spec** (`norm_specs`), arithmetic is exact (BigInt rationals; round half up to 2 dp), and a run records (key version, spec version, input digest). A wrong shift parameter is fixed by publishing spec v2 and a new result revision — the same path as any correction.

**D13 ⚑ — Ties.**
Merit: normalised desc, fewer wrong, earlier DOB. Candidates still tied share a rank number (competition ranking), but selection needs a total order for the cut-off, so a stable final tie-break (earlier application, then roll number) orders them for selection and is flagged in the revision manifest.

**D14 — QR code "anyone can check" vs "no one sees another candidate's personal details".**
The QR carries an HMAC-signed token bound to the candidate and card version. The public page accepts the QR from a camera or image, and also accepts a pasted verification link or code. It decodes images locally. The API returns the status and public exam, centre and shift details. An invalidated card returns `SUPERSEDED` or `WITHDRAWN`, and a late `card.issued` event cannot make it valid again.

**D15 ⚑ — Offline centre: attendance hours late and out of order; sheet for an "absent" candidate (scenario 15).**
Attendance is last-write-wins by the device's `recordedAt`, never by arrival, so any arrival order converges to the same state. A sheet for a candidate who is absent is read but **flagged and not scored**; if attendance later flips back to present, the flag clears automatically; if it arrives after scoring, the score is excluded and the normalisation input digest changes (so a stale run cannot be published).

**D16 ⚑ — "Application time" and waiver eligibility.**
Application time = server time (exam clock) at submission, ties by roll number; only applicants whose fee is cleared (paid or waived) enter allocation. Waiver eligibility is data (a versioned fee policy listing waiver categories) not code.

**D17 — Time.**
A per-exam virtual clock in Redis that every service reads; admins can set/advance it. All business decisions (windows, publication, retry horizons, receipt timeouts, leases) use it, so "an hour late" or "a day down" is one API call, and one exam's time travel never disturbs another.

**D18 — Revisions.**
Revision 1 is initial; every later revision requires a reason and carries each affected candidate's previous/new rank, marks and selection; departments receive added/removed deltas; candidates with changed results are notified. A staged revision that is withdrawn before its minute is never visible.

**D19 ⚑ — Double-marked bubble.** Treated as blank (no penalty) and logged; the board can change this in one place (domain scoring function).

**D20 — Out of scope (stated, not hidden).** Reservation categories in selection, grievance appeals on individual sheets, real OCR, real payment/SMS providers (simulated), multi-region deployment.

**D21 ⚑ — Exam-day check-in: what may the door learn about a candidate?**
The brief says an admit card carries "a QR code that anyone can check" and that attendance arrives late from centres; it does not say how attendance is taken or what the person at the door may see. Options: (a) show the candidate's name and photo so the invigilator compares faces (rejected: a centre account could then browse candidates, which invariant 10 forbids, and the printed card in the invigilator's hand already carries the photo and the roll number); (b) the public verifier's bare valid or invalid (rejected: it cannot tell the wrong centre or shift, cannot record attendance, and gives an offline desk nothing to keep); (c) a decision made for *this desk*: admit, wrong centre, wrong shift, replaced, withdrawn, not recognised, with the roll number and seat only for a card of the caller's own centre. Chosen (c).
Consequences: the invigilator compares the printed photo with the person and the printed roll number with the screen. Another centre's card names only that centre (it is printed on the card), so the desk cannot be used to find out where a candidate sits, and in roll-number mode an unknown roll, a card that is no longer valid and a roll seated elsewhere get one identical answer. The answer is read from the lookup service's own read model and never cached, so a card replaced a second ago is refused as soon as the read model has seen the event (invariant 8), and it works while every other service is down. Presence is recorded through the existing attendance call with the device time of the scan, so an offline desk sends its scans hours later in any order and last-write-wins by device time converges (scenarios 15 and 22). Not built, and open: showing the photo to the invigilator of the candidate's own centre would speed up the door, but it needs a deliberate decision about who may see photos.

## 4. Architecture

### 4.1 Picture

```mermaid
flowchart LR
  subgraph Clients
    SPA[Web app]; HUB[Scan hubs]; CEN[Centres]; DEP[Departments]
  end
  SPA & HUB & CEN --> GW[gateway<br/>edge proxy · rate limit · ops API]
  DEP -.signed webhooks / pull feed.-> departments
  GW --> identity & applications & payments & allocation & admitcards & scanning & keys & scoring & results & lookup & notifications & departments & ledger
  subgraph Data
    PG[(Postgres<br/>1 DB + role per service)]
    RD[(Redis<br/>clock · cache · rate buckets · upload staging)]
    S3[(Object store<br/>photos · cards · sheet images)]
  end
  subgraph Broker[RabbitMQ]
    EX{{ph.events topic}}; JX{{ph.jobs direct}}
  end
  applications & payments & allocation & admitcards & scanning & keys & scoring & results & lookup & notifications & departments -- outbox relay --> EX
  EX --> applications & payments & allocation & admitcards & scanning & keys & scoring & results & lookup & notifications & departments
  EX --> ledger[(ledger: append-only history)]
  JX --> W1[allocation-worker] & W2[cards-worker] & W3[scan-worker] & W4[scoring-worker] & W5[notify-worker] & W6[results-worker] & W7[payments-worker] & W8[dispatch-worker]
  notifications -- 100/s SMS · WhatsApp --> VENDORS[(vendor sims)]
  payments -- orders · status · refunds --> GWSIM[(payment gateway sim)]
```

### 4.2 Service and worker boundaries (and why)

| Service | Owns (its database) | Why it is a boundary | Scales / fails on its own |
|---|---|---|---|
| `identity` | users, credentials | Security boundary; tiny. | Down ⇒ no new logins; issued tokens keep working. |
| `applications` | exams, applications, roll numbers, photos | Source of truth of "who applied"; bursty at deadline. | |
| `payments` | intents, ledger, refunds | Money correctness isolated; auditable alone; gateway-facing. | `payments-worker` verifies/reconciles/refunds. |
| `allocation` | centres, slots, assignments, runs | CPU-heavy batch with hard DB invariants; deterministic. | `allocation-worker` runs operations serially per exam. |
| `admitcards` | cards, versions, runs, PDFs | Heavy rendering, priority work, burst downloads. | `cards-worker` ×N; urgent jobs overtake. |
| `scanning` | batches, uploads, sheets, review queue, attendance | Ingestion volume over poor networks; humans in the loop. | `scan-worker` ×N (OMR). |
| `keys` | key versions, objections | Subject-expert workflow; small, high-stakes data. | |
| `scoring` | scores, norm specs/runs/marks | CPU-heavy, must be stoppable without touching lookups. | `scoring-worker` ×N; re-score saga. |
| `results` | merit lists, revisions, selections | Publication gate and history-rebuild logic. | `results-worker` stages 9 lakh rows. |
| `lookup` | read models (cards, results, timeline) | **Stays up when everything behind it is down**; takes the 20 lakh visitors. | Stateless replicas + Redis. |
| `notifications` | contacts, campaigns, deliveries, alerts | Vendor back-pressure and at-most-once-per-channel. | `notify-worker` ×N sharing token buckets. |
| `departments` | departments, feed, deliveries | Outbound webhooks with multi-day retry. | `dispatch-worker`. |
| `ledger` | append-only event history | Audit, trace, replay source for read-model/merit rebuild. | Down ⇒ history lags (queue buffers), nothing else stops. |
| `gateway` | — (stateless) | One origin, trace ids, rate limit, operator API. | Horizontal. |

### 4.3 Broker and queues (ADR-1)

**RabbitMQ.** Needed: competing consumers per worker kind, *priority* (a reissued card must not wait behind 9 lakh bulk jobs), per-queue back-off and dead-lettering, bounded in-flight work (back-pressure), publisher confirms, a UI to watch queues while killing workers. RabbitMQ provides each natively. Kafka/Redpanda give a replayable log but no priorities, delayed retries or DLQ — I would rebuild those, and the history it would provide is already needed as *business* history (ledger) anyway. NATS JetStream is a strong alternative (smaller, replay, pull consumers) but lacks priority queues. Redis Streams would put queues and cache in one failure domain and give weak durability. A Postgres-backed queue is used only where the queue *is* the state (outbox).

* `ph.events` topic exchange: routing key `type.vN`; each consumer queue binds the versions it understands. `ph.jobs` direct exchange: queue = routing key.
* Every queue: durable, `prefetch`-bounded, with TTL retry tiers (1 s, 5 s, 20 s, 60 s, 300 s) and a dead-letter queue. Priority classic queues (0–9) for card rendering and notifications.
* The complete topology is declared from the contracts by every process at start, so a queue exists (and buffers) before its consumer is ever deployed: work waits safely instead of being lost.

### 4.4 State and events never disagree (ADR-2)

Transactional **outbox** per service (state change and event row in one transaction; a leader relay — Postgres advisory lock, `LISTEN/NOTIFY` wake-up — publishes with broker confirms and marks rows only afterwards) and **inbox** per consumer ((consumer, message id) unique). Handlers also carry domain versions so late/out-of-order messages are ignored safely. Proven by `kernel-messaging.test.ts` (rollback leaves no event; duplicate delivery applies once; relay leader killed ⇒ standby takes over with no loss).

### 4.5 Long-running processes and what happens when a step fails

| Process | Steps (events/jobs) | If a step fails |
|---|---|---|
| Key revision → re-score → re-normalise → republish | `key.version_published` → rescore run (chunk jobs) → `rescore.completed` → normalisation job → `marks.published` + `norm.completed` → results officer stages a revision → lookup acks → minute → `result.published` → notifications + `selection.revised` | A crashed chunk is redelivered (scores are unique per (sheet, key version)); a watchdog re-enqueues stalled chunks and alerts; normalisation is idempotent per run id; staging fails closed with a blocker list and writes nothing; a revision that was staged but not acknowledged is never served; a newer key withdraws an unpublished revision, or raises an alert after publication so a correction revision is cut. |
| Fee → application complete | `application.submitted` → intent → callback/status → `payment.captured` → `application.completed` | Timeout ⇒ pending + same-key retry; dispute ⇒ finance; duplicate capture ⇒ auto-refund once. |
| Centre cancellation | `centre.cancelled` → `seat.assigned` (moves) → card invalidated + reissued (priority) → notification once | Operation is one DB transaction (all-or-nothing, re-runnable to an identical result); card render is idempotent per version; notification dedupe key includes card version. |
| Result notification campaign | `result.published` → plan lanes → send jobs → receipts → escalation | Vendor 429 ⇒ re-queued with back-off; ambiguous send ⇒ escalate to another channel, never resend; campaign completes only when every target is reached. |

### 4.6 Result day (ADR-3)

20 lakh lookups ride on the `lookup` service: one Redis GET per lookup (key includes the visible revision, 60 s TTL, negative caching, single-flight on miss), PostgreSQL primary-key fallback, no joins; the gate is an in-process comparison. It runs with scoring, results, keys, payments and the broker **stopped** (scenario 12). Measured numbers and the knee of the curve are in [operations.md](operations.md).

### 4.7 Other cross-cutting decisions

* **Time** is injected (per-exam, Redis) — D17.
* **Tracing**: a trace id is created at the edge (or by the originating job), travels in HTTP headers, AMQP envelope and logs, and appears on every event; handler/request spans go to Redis lists by trace id; `GET /api/v1/history/trace/:id` merges spans with ledger events across services.
* **Files** (sheet images, photos, admit card PDFs) live in S3-compatible storage (SeaweedFS: designed for hundreds of millions of small objects); databases keep object keys. Resumable sheet uploads stage chunks in Redis and verify SHA-256 before the single object write.
* **Versioned data, not code**: answer keys (`key_versions`), normalisation specs (`norm_specs`), fee policy (`fee_policy`), event schemas (versioned registry with up/down-casts).
* **Security/privacy**: JWT roles; ownership enforced inside each service (404 for other people's resources); public lookups need roll number + DOB (HMAC-hashed at rest in the read model), rate-limited, constant-time compare, generic not-found; staff see masked identities; services trust only their own database and signed tokens; internal endpoints need a service token and are not routed by the gateway.
* **Fault injection** is built in (`/_chaos`): real SIGKILL after N messages, pause (acts as stopped), and compose-level `kill/stop/restart/scale` all work on every process.

## 5. Decision records (short)

| ADR | Decision | Because | Rejected |
|---|---|---|---|
| 1 | RabbitMQ | Priorities, DLQ, retries, prefetch, confirms, ops UI | Kafka, NATS, Redis Streams |
| 2 | Outbox + inbox in every service | Atomic state+event; exactly-once effects | Dual writes; 2PC |
| 3 | Visibility = f(state, exam clock) | Exact minute, no flip, survives outages | Cron flip; cache invalidation |
| 4 | Per-exam namespace and clock | Isolated scenarios, parallel runs, time travel | Global reset between scenarios |
| 5 | DB-enforced invariants (CHECK/UNIQUE/partial unique/conditional UPDATE) | Correct under any concurrency/crash, not just in code | Application-level checks alone |
| 6 | Batch-shaped events for bulk pipelines | 9 lakh items = ~2k messages, not 9 lakh | Event per candidate |
| 7 | Round-based allocation + accessibility lane + water-filling | Fair, deterministic, comparable shifts | Serial dictatorship; filling shift 1 first |
| 8 | Status query is authority for payments | Callbacks are forgeable/duplicated/late | Trust the callback |
| 9 | Dual-lane notifications by capacity; escalate, never resend | 100/s cap; at-most-once per channel | Single SMS lane; retry on timeout |
| 10 | Drizzle (schema + generated migrations) with raw SQL on hot paths | Real migrations, typed schema, full SQL control | Prisma (engine binaries, bulk SQL friction) |
| 11 | SeaweedFS as the S3 store | Small-object workload; runs locally; MinIO images were withdrawn from public registries | MinIO |
| 12 | esbuild bundle + one image for all processes | One build, tiny start-up, scale any process | Per-service images |

## 6. Invariants → mechanism → proof

Each invariant is held by something that still works when the code around it is wrong or the process dies: a database constraint, a conditional update, an append-only ledger, or a gate that fails closed. "Random sequences" means generated action sequences (fast-check) replayed against a reference model, not hand-picked cases. Tests live in `tests/unit`, `tests/property`, `tests/integration`; scenarios are in `scenarios/scenarios`.

| # | Invariant | What enforces it | Proof by tests | Scenarios |
| --- | --- | --- | --- | --- |
| 1 | One exam fee, one refund per upheld objection | One live intent per (candidate, purpose) as a partial unique index; unique ledger references; the gateway's status query is the authority, a callback only triggers it; refund keyed by objection id | `payments-scenario1`, `payments-refunds`; random sequences of callbacks, timeouts, duplicates and refunds against a model: `payments-db-statemachine`, `payments-statemachine` | 1, 9 |
| 2 | No centre and shift over capacity | Per-slot counters with CHECK constraints and conditional updates; allocation is a pure function over snapshots | `allocation-db-invariants`; random writers racing on the same slots: `allocation-db-concurrency`; random worlds: `allocation-core` | 2, 3 |
| 3 | One seat each; same data gives the same result | UNIQUE assignment per candidate; input and output digests stored per run; an unchanged re-run is a no-op | `allocation-core` (determinism over random worlds), `allocation-ops` (random sequences of runs, top-ups, cancellations on a real database) | 2, 3 |
| 4 | No sheet lost or scored twice | Offset-based resumable uploads with content hashes; one sheet per roll (DB constraint); one score per (sheet, key version); review queue instead of dropping | `scanning-upload` (random interleavings of uploads, repeats, breaks), `scoring-sequences` | 7, 8, 15, 16 |
| 5 | Every mark traces to image, key version, normalisation version | Immutable sheet revisions; every mark row stores the three references and an `explain` payload that sums to the change | `scoring-explain`, `scoring-final` | 10, 11 |
| 6 | Published only when every sheet is scored against the final key; nothing visible before the minute | Coverage gate with blocker lists that fails closed; visibility is a pure function of (sealed revision state, exam clock) so nothing runs at the minute | `results-preflight`, `lookup-gate-http`, random event orders: `results-publication` | 10, 11, 12 |
| 7 | A published result never changes silently | Published revisions are immutable (trigger); a correction is a new numbered revision with a reason and a per-candidate diff; departments get signed deltas | `results-revisions`, `ranking-properties`, `results-publication` | 14, 18 |
| 8 | Replaced or withdrawn card or selection is invalid everywhere, QR included | Newest-version projection in the lookup service; the QR token is bound to a card version and a late event cannot revive an older one | `admitcards-reissue`, `admitcards-sequences` and `admitcards-statemachine` (random sequences), `lookup-cards` | 3, 5, 14 |
| 9 | Notified through at least one channel; never twice on one channel | A delivery row is reserved before the vendor is called; an ambiguous send is never retried on the same channel; no receipt in time escalates SMS → WhatsApp → in-app | `notifications-flows`; random sequences of sends, drops, late receipts against a vendor oracle: `notifications-delivery` | 13 |
| 10 | Nobody sees another candidate's details, photo or sheet | Ownership checked inside every service (404 for other people's resources); public lookups need roll number and date of birth, rate-limited, constant-time, generic not-found; staff see masked names; internal routes need a service token | `lookup-security`; every route against every role, and one candidate attacking another, in scenario 19 | 19 |

Two further checks run alongside the scenarios: the **integrity checks** in the control room read the evidence for these rules from the service databases at any moment, and the **architecture test** (`tests/unit/architecture.test.ts`) fails the build if a service imports another service's code or reads its database.

## 7. Scenario status

All 18 assessment scenarios and the four supplementary ones (19 to 22) pass on the final build. The last full pass was made on 5 December 2026 at tiny scale with seed 7 against one machine's development stack (a process supervisor with real PostgreSQL, Redis, RabbitMQ and SeaweedFS): 22 of 22, each ending with all 80 service invariants. The logs of those runs are kept in [scenario-runs/](scenario-runs/), and the number of checks and the time of each final run are given below. The same 22 were then run once more against the Docker Compose deployment built from a fresh clone of the repository (every service and worker in its own container, the runner on the host with `SCENARIO_PROCESS_CONTROL=compose`): 21 passed at the first attempt, and scenario 19 failed one check because the scenario gave the platform the address at which the *runner* reaches the department simulator (`localhost`, which inside a container is the container itself) instead of the one the platform can reach; that was a defect of the scenario, not of the platform, it is fixed, and 19 passed on the same deployment afterwards (227 checks). Both logs are in [scenario-runs/](scenario-runs/). Scenarios 17 and 20 stop and restart real processes, so they have to be run from the host that controls them (`SCENARIO_PROCESS_CONTROL`, see the README). Full-scale capacity remains a separate requirement (section 9).

| Scenario | Verification |
| --- | --- |
| 1. Late payment callback | Passed at tiny scale. One capture, one ledger charge and one capture event. Final pass: 75 checks, 24 s. |
| 2. Deterministic allocation | Passed at tiny scale with matching allocation digests and no capacity violations. The separate in-memory test allocated 900,000 applicants across 450 centres and three shifts with zero unmet accessibility needs for its fixture. Final pass: 34 checks, 6 s. |
| 3. Centre cancellation | Passed at tiny scale. Only affected candidates moved, original QRs became invalid and replacement notices arrived once. Final pass: 37 checks, 32 s. |
| 4. Admit card worker termination | Passed at small scale. All 3,000 cards completed after three actual worker kills, 400 sampled PDFs and QR codes verified, and all 80 service checks passed. Final pass: 20 checks, 25 s. |
| 5. Photo update priority | Passed at tiny scale. The targeted card reissued ahead of bulk work and the old QR became invalid. Final pass: 22 checks, 12 s. |
| 6. Downloads during generation | Passed at small scale with 6,000 cards. Applicants checked queue progress and downloaded completed PDFs while generation continued. The public QR verifier and card status kept answering while the card service was stopped. Final pass: 20 checks, 17 s. |
| 7. Interrupted and duplicate hub uploads | Passed at tiny scale. The resumed and repeated batches reconciled against the scoring oracle. Final pass: 36 checks, 18 s. |
| 8. Unreadable sheets | Passed at tiny scale. Readable sheets progressed while flagged sheets awaited review. Final pass: 49 checks, 16 s. |
| 9. Objections and refunds | Passed at tiny scale. Upheld objections were checked against the payment simulator and refund ledger. Final pass: 32 checks, 11 s. |
| 10. Revised key and rescoring | Passed at tiny scale. Raw scores, normalisation and explanations agreed with the oracle. Final pass: 40 checks, 15 s. |
| 11. Scoring worker termination | Passed at tiny scale. An earlier rerun on a loaded shared machine could not reach scoring during the final invariant sweep; the final pass did. Final pass: 26 checks, 15 s. |
| 12. Publication under load | Passed at tiny scale with 200 candidates, 43 scenario checks and all 80 service checks. The 1,339-request release burst returned zero 5xx responses or early results. The oracle verified all 200 candidate documents while both scoring and results, including their workers, were stopped. Final pass: 43 checks, 38 s. |
| 13. Notification capacity | Passed with 120 candidates. All were reached, each of the five silently dropped SMS messages was recovered through WhatsApp, and there were zero duplicate sends. A later 20,000-recipient campaign through the real pipeline (window scaled to 40 s) reached everyone in 74 s, recovering 98 silently dropped sends. The full 900,000-recipient delivery window remains unmeasured. Final pass: 24 checks, 42 s. |
| 14. Corrected revision | Passed with 72 candidates and 40 departments. Revision 1 remained unchanged. Revision 2 matched the oracle and changed 68 results. A department that was down for a simulated day received exactly one signed correction after seven attempts. Final pass: 29 checks, 38 s. |
| 15. Offline attendance | Passed at tiny scale. Late and reordered attendance was reconciled before scoring and absent candidates’ sheets were flagged. Also passed at full scale: 20,000 sheets, 345 s, 37 checks and all 80 service checks ([log](scenario-runs/scenario-15-full-scale-20000-sheets.log)). Final pass: 37 checks, 11 s. |
| 16. Corrupt sheet | Passed at tiny scale. The corrupt image was isolated and processing continued. Final pass: 27 checks, 6 s. |
| 17. Event versioning | Passed at tiny scale with 40 candidates, 27 scenario checks and all 80 service checks. The run upcast a real v1 message, refused retirement while the v1 consumer lived, stopped that consumer, retired v1 and verified new v2-only reissues before restarting it. Final pass: 27 checks, 55 s. |
| 18. Merit rebuild | Passed with 72 candidates. Two deleted-revision rebuilds restored all 144 merit rows and their selections exactly. An idempotent replay rewrote nothing. During two lookup read-model rebuilds, all 263 observed requests returned the exact published document. Final pass: 41 checks, 30 s. |

The four supplementary scenarios passed on the final build as well. **19**, the privacy and authorisation matrix (every route of every service against every kind of caller, including the check-in routes): 227 checks, 79 s; an earlier small-scale run on a shared host had upstream errors during the route matrix. **20**, rolling outages: 100 checks, 199 s, including lookups while 12 upstream services were stopped, and a focused gateway restart check that all 13 upstream process identities stayed unchanged and the result stayed live. **21**, the seeded chaos soak: 23 checks, 86 s, with all 80 service checks. **22**, exam-day check-in (decision D21): a card is checked at a centre's door, the candidate is marked present, a replaced or withdrawn card is refused, and an offline desk's late, duplicated and stale entries converge on an independent last-write-wins model; 42 checks and all 80 service checks at tiny scale (seeds 7 and 11), and also at small (seed 7) and medium (seed 3) scale.

## 8. Testing

Vitest projects cover unit, property, integration and live scenario checks. Property tests generate action sequences for allocation, uploads, payments, scoring, result publication and notifications. Docker-specific restart tests verify a new process identity after a kill, then check the persisted outcome. The final run on 5 December 2026 passed 594 unit tests (51 files), 58 property tests (15 files) and 822 integration tests (78 files; the opt-in scale tests are skipped unless asked for: the 900,000-card planner and the 900,000-row merit list), and the 22 live scenarios above. The same three projects also ran inside the Compose `tests` container of a fresh clone (145 files, 1,476 tests): all passed except one integration test that assumed no ledger could be reached, which is true on a laptop but not inside the Compose network where the ledger runs; the test now points the ledger at a port nothing listens on, and passes in both places. The separate opt-in PostgreSQL benchmark passed and verified 900,000 planned admit-card records, including order and uniqueness, with 408 seconds spent planning. The database ownership audit checked all 156 cross-service connection permissions across 13 databases and found zero grants. [Run commands](../README.md#verify-and-operate), [Measured results](operations.md#result-day)

Browser checks covered 29 routes at desktop and mobile widths plus focused checks at the largest text setting in high contrast. The exam-day check-in desk was driven in a browser against both the real stack and the mock layer: every answer, an offline desk that reconnects, marking by hand, closing a shift, and a simulated camera that stays on while a card in view is checked once. The public verifier read a QR from a simulated camera and an image of a service-generated PDF. The real lookup HTTP handler backed by PostgreSQL returned `VALID` for that PDF and `SUPERSEDED` after an invalidation event. The response contained no candidate identity or seat number.

## 9. Known bugs and limitations

- **Scale, what was measured and what was not.** Measured on one laptop with synthetic data: allocation of 900,000 applicants over 450 centres (1.5 s), planning 900,000 admit cards against Postgres (253 s, 3,552 cards/s), storing a 900,000-row merit list (14 s), and result lookups at 3,200/s with p99 3 ms on a quiet machine (one process; 2,400/s through one gateway with p99 79 ms; 4,800/s with p99 227 ms on a 20,000-candidate exam). The same lookup test on the same laptop starved by other work managed p99 ≤ 1 s only up to 200 to 600/s, because Redis and Postgres round trips took seconds: the data stores, not the processes, are what to size. **Not measured:** a full nine-lakh workflow end to end (rendering nine lakh PDFs takes three to six hours on one worker and nine lakh sheets about six hours on one scan replica at the measured rates), nine lakh notifications inside thirty minutes (120 to 20,000 recipients were run; the plan, the vendor cap and the receipt time-outs are arithmetic from the measured per-message costs), a dedicated host with a real network, and a one-hour soak.
- The single-VM Compose deployment shares failure domains across infrastructure and application services. A live production deployment needs independent capacity and availability planning.
- The local verification uses synthetic records and simulated providers. See the [README](../README.md#submission-links-and-documentation) for the walkthrough and how to run the app.
- **Dependency audit.** `npm audit --omit=dev` reports four advisories, all in the dependency chain of the `minio` client (`decode-uri-component` through `query-string`, and `stream-json`). The fixed releases are ES-module-only and cannot be loaded by the client's `require()` on Node 20, so an override would break object storage. The platform calls only `bucketExists`, `makeBucket`, `putObject`, `getObject`, `statObject` and `removeObject`; the client reaches `query-string` only to encode object tags and `stream-json` only to read bucket notifications, and the platform uses neither. The production overlay also keeps object storage on its private network. They stay open until the client moves to the fixed releases.
- **Retiring an event version trusts consumer presence.** `POST /ops/event-versions/retire` refuses while a consumer of the old version is registered in Redis (45-second presence). A consumer that is merely down, or a flushed Redis, would not block retirement, so the guard is only as good as that presence record; the safe sequence in `docs/operations.md` (stop, drain, check the queue is empty, then retire) is the real protection. Basing it on broker bindings would contradict scenario 17, which stops a consumer on purpose.
- **The check-in desk keeps its log in the browser.** Until it has been sent, a check-in (the card code or roll number and the exam time it was made) is kept in the browser's local storage, together with the last fifteen answers (roll numbers and seats only). That is what lets an offline desk survive a reload, and it is why the desk should run on a device that is not shared; it is not cleared on sign-out because that would lose unsent check-ins.
- **A move after check-in drops the candidate off the old roll.** The roll of a centre counts only an attendance record that still matches the candidate's current seat, so a candidate moved to another centre or shift after being checked in is not counted at the old one, and the old card is refused as replaced; whether to carry the record over is a decision for the board, not something the platform guesses.

## 10. Where AI was used and how it was checked

AI tools contributed to implementation, interface copy, test development and review. Verification included source review against the brief, TypeScript and Vite builds, browser checks at desktop and mobile widths, service-level tests, and live Compose runs. The worker tests exposed a container process that ignored its own SIGKILL, which was fixed by running Node under a container init process and reporting a distinct identity for each boot.
