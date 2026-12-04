# ParikshaHub — solution document

Platform that takes the Saptagiri State Recruitment Board's exam from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, normalisation, result publication, notifications and department selection feeds — built so that **last year's failures are structurally impossible** (and provably so by automated tests that try to break each invariant).

> Reading guide: §1 what is built · §2 requirements I derived · §3 conflicts and open questions, with what I decided · §4 architecture · §5 decision records · §6 invariants → mechanism → proof · §7 scenario status · §8 testing · §9 known bugs and limitations · §10 where AI was used.
> Companion documents: [README](../README.md) (run it), [events.md](events.md) (every event/queue), [openapi.yaml](openapi.yaml) (every endpoint), [operations.md](operations.md) (result day, numbers, cost), [dev-guide.md](dev-guide.md) (how a service is built).

## 1. What is built

* **14 services**, each with its own Postgres database *and credentials* (a service physically cannot read another's data), talking through events on RabbitMQ: `gateway`, `identity`, `applications`, `payments`, `allocation`, `admitcards`, `scanning`, `keys`, `scoring`, `results`, `lookup`, `notifications`, `departments`, `ledger`.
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
The QR carries an HMAC-signed token for (candidate, card version); the public check returns only validity and the centre/shift of that version — no name, photo, roll number. A replaced or withdrawn version answers `INVALID` immediately (tombstoned, so a late `card.issued` can never resurrect it).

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

*(Filled in at the end of the build with the exact test names and the invariant check ids; see the table generated in §7 after the scenario run.)*

## 7. Scenario status

*(Generated after the full run — see below.)*

## 8. Testing

*(Filled in with counts at the end.)*

## 9. Known bugs and limitations

*(Filled in at the end, honestly.)*

## 10. Where AI was used and how it was checked

*(Filled in at the end.)*
