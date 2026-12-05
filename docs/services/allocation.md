# allocation

Port 8104 · [`services/allocation`](../../services/allocation) · terms: [dev-guide](../dev-guide.md), [events](../events.md)

## 1. Purpose and boundary

**Owns:** who sits where: centres, a slot per (centre, shift), seat numbers, one versioned assignment per candidate, run records, the pure algorithm ([`allocation.ts`](../../libs/domain/src/allocation.ts)). **Never touches:** applications (own copy of eligible applicants), admit cards, notifications, other databases. Preference rank beats application time (rounds 1–3, then the roomiest district); accessibility needs are seated first; the most-free slot of a district wins, so shifts fill evenly. A need no slot can serve leaves the candidate unseated with an alert.

## 2. API

Prefix `/api/v1/exams/:examId/allocation`; controller = `controller` role; admin always passes.

| Route — who | Behaviour | Idempotency / errors |
|---|---|---|
| `PUT /centres` — controller | Bulk upsert, slots per shift | No-op on repeat; 409 `CAPACITY_BELOW_ASSIGNED`; 425 `EXAM_NOT_READY`; 503 `ALLOCATION_BUSY` (lock held > 15 s) |
| `POST /centres/generate` — admin | Demo centres | Same body, same centres ([generate](../../tests/unit/allocation-generate.test.ts)) |
| `GET /centres` — controller, helpdesk, scanning_ops; `GET /summary` — controller | Capacity, use, digests | — |
| `POST /runs` — controller | `FULL` or `TOPUP`, `seed`, `replace` | Always 202 `{runId}`; repeat ends `UNCHANGED`; refusal (`ALLOCATION_WOULD_CHANGE`) lands on the run |
| `GET /runs[/:runId]`; `POST /runs/:runId/verify` — controller | State, digests; verify replays the stored input | 404; 409 `RUN_NOT_COMPLETED`; 422 `VERIFY_UNSUPPORTED` |
| `POST /centres/:centreId/cancel`; `GET /operations/:operationId` — controller | Moves only that centre's candidates | 202 `{operationId}`; idempotent per centre; 404 |
| `GET /assignments` — controller, helpdesk (masked); `/assignments/digest`, `/unallocated` — controller | Paged; digest filters prove nobody else moved | — |
| `GET /internal/exams/:examId/invariants` — service | ALLOC-1..8 | — |

## 3. Events and jobs

All events v1 (unknown version: permanent error). Retry waits 1 s, 5 s, 20 s, 60 s, 300 s; 8 attempts; then `<queue>.dlq`.

| Consumed (`q.allocation.inputs`, `api`; [consumers](../../tests/integration/allocation-consumers.test.ts)) | Twice / late / reordered |
|---|---|
| `exam.created` | Upsert; shifts only grow; may follow the applicants |
| `application.completed` | Upsert; only a newer `submittedAt` overwrites; never revives a withdrawn candidate; latecomers wait for `TOPUP` |
| `application.withdrawn` | Frees the seat, one `seat.released`; tombstone even for an unknown candidate |

Emits `seat.assigned` (kinds FULL, TOPUP, CANCEL_MOVE; ≤ 500 items, `previous`, `assignmentVersion` + 1), `seat.released` (reasons, optional `assignmentVersion`), `centre.upserted`, `centre.cancelled`, `allocation.run_completed` (not on `UNCHANGED`), critical `ops.alert` (`CAPACITY_SHORTFALL`, `ACCESSIBILITY_SHORTFALL`). Job `jobs.allocation.run` (worker, prefetch 1, no inbox): the run row is the idempotency; a refusal is stored on the run; the last failed attempt marks it `FAILED`. A sweeper (30 s) re-queues runs untouched for 120 s unless the exam lock is held.

## 4. Data and DB-enforced invariants

[schema.ts](../../services/allocation/schema.ts), [0001_invariants.sql](../../services/allocation/drizzle/0001_invariants.sql)

| Mechanism | Makes impossible |
|---|---|
| `assignments` PK (exam, candidate); UNIQUE (exam, centre, shift, seat) | Two seats for one candidate; one seat twice |
| `slots` CHECK `assigned` ≤ `capacity` (also ground, scribe); statement triggers keep the counters; a racing writer blocks on the slot row, then fails it | Overfilling a slot, for any writer or interleaving |
| Insert triggers: seat in `1..capacity`, `ground` matches the seat, ACTIVE applicant, newer `assignment_version`; CHECK ground need ⇒ ground seat | Ground need upstairs; withdrawn candidate seated; stale version |
| Cancelled ⇒ capacity 0 for good; slots mirror centres, cannot shrink under seats; `TRUNCATE` refused; unique `runs_cancel_once_uq` | Seating in a cancelled centre; capacity below assigned; two cancellations |
| `applicants`, `unallocated` guards | A withdrawn candidate returning; seated and unallocated at once |

Not in the database: preferences, fairness, flags matching `applicants.needs_*`.

## 5. Failure behaviour

| Failure | Behaviour |
|---|---|
| Crash between state and event | Impossible: seats, counters, run record and outbox rows commit in one transaction; a failure after emitting rolls the events back |
| Redelivery, two workers, kill | Advisory lock per exam, run re-read `FOR UPDATE`; a finished run is skipped (lost ack = no-op). [resilience](../../tests/integration/allocation-resilience.test.ts) `kill -9`s a real process mid-write: nothing left, redelivery reproduces the control digests |
| Dependency down | No outbound calls. Postgres: retry, transaction rolls back. Broker: `POST /runs` still 202, the relay delivers later. Redis: only the sweeper pauses |
| Back-pressure | Chunked writes, events ≤ 500 items, jobs prefetch 1. A running `FULL` holds the exam: `PUT /centres` 503 after 15 s; withdrawals and `exam.created` retry about 16 minutes, then the DLQ |

## 6. Invariant checks

40 unit, 9 property, 71 integration tests; live: scenarios [2](../../scenarios/scenarios/02-allocation.ts), [3](../../scenarios/scenarios/03-centre-cancellation.ts).

| Check (assessment invariant) | Proof |
|---|---|
| ALLOC-1 capacity, counters = rows (2) | [db-invariants](../../tests/integration/allocation-db-invariants.test.ts) "racing", "exactly `capacity`"; [property/db-concurrency](../../tests/property/allocation-db-concurrency.test.ts); [unit/core](../../tests/unit/allocation-core.test.ts) |
| ALLOC-2 one seat each, seated or reported (3) | db-invariants "two seats"; [property/ops](../../tests/property/allocation-ops.test.ts); [oracle](../../tests/integration/allocation-oracle.test.ts) |
| ALLOC-3 ground and scribe needs met (scenario 2) | unit/core "every need"; [property/core](../../tests/property/allocation-core.test.ts) "maximality" |
| ALLOC-4 seat numbers unique, in range (2, 3) | db-invariants "inside 1..capacity" |
| ALLOC-5 cancelled centres empty (2; scenario 3) | db-invariants "cancelled when empty"; [ops](../../tests/integration/allocation-ops.test.ts) "refilled" |
| ALLOC-6 FULL reproduces its digest; skipped after later operations (3) | [unit/digest](../../tests/unit/allocation-digest.test.ts); [http](../../tests/integration/allocation-http.test.ts) verify; oracle "pure function" |
| ALLOC-7 versions only go up (3) | db-invariants "versions only go up" |
| ALLOC-8 slots mirror centres (2) | db-invariants "cannot shrink"; ops "upsert rules" |

property/core: 7 properties × 400 worlds. property/ops: 40 random operation sequences (≤ 10 steps, `Promise.all` races) on a real database, invariants after every step. property/db-concurrency: raw writers, no lock. oracle: the scenario runner's independent [oracle-allocation](../../scenarios/lib/oracle-allocation.ts), 10 worlds up to 30,000. [invariants](../../tests/integration/allocation-invariants.test.ts) corrupts rows behind the triggers: every check must go red.

**Rerun identical.** Pure function of (applicants, slots, seed): no clock, no `Math.random`, no I/O. Sorted by (`submittedAt`, `rollNo`, `candidateId`) and (`centreId`, `shift`); duplicates throw. A district's slot: most free seats, then a seeded hash of `seed|centre#shift` (the seed's only role), then position; fallback ties by district code. Shuffled input and heap versus scan give equal results (property); digests equal the kernel's `digestOf` (unit/digest).

**Cancellation moves only the affected.** Its input is that centre's rows; other seats count as used. One transaction deletes those rows, closes the centre (the database refuses while it seats anyone), inserts the new ones, names nobody else. Proof: digest excluding the centre before = digest excluding the operation's run after ([scale](../../tests/integration/allocation-scale.test.ts)); unit/core, property/core, oracle.

Fixed: ALLOC-6 failed falsely when runs were ordered by `now()` (transaction start); now `clock_timestamp()`, regression invariants "orders operations".

## 7. Measured numbers

[perf](../../tests/unit/allocation-perf.test.ts) and scale (`ALLOC_SCALE_N`, default 100,000): one Node 20 process, Postgres 16 in Docker, Apple M5 (10 cores, 16 GB), shared loaded machine, no broker.

| Step | Time |
|---|---|
| `allocate` alone, 900,000 applicants, 450 centres | 1.3–2.3 s |
| FULL on Postgres, 100,000 | 3.8–8 s |
| 900,000: ingest; FULL | 40 s; 83–125 s (seconds: load 4.3, compute 5.2, write 60, events 13.6) |
| 900,000: `UNCHANGED` re-run | 9–17 s |
| Cancel, 900 candidates | 83–120 ms |

Ranges are run-to-run spread: orders of magnitude only. The core figure excludes generation and digests; "events" is writing 1,800 outbox rows, not delivery; the cancel's board had 1,200 candidates (at 9 lakh it also reads every seat). Unmeasured: peak memory, several workers, relay and downstream consumption, HTTP load.

## 8. Operations

Env: kernel variables ([dev-guide](../dev-guide.md)); `PG_POOL_MAX` 12; `ALLOC_WRITE_CHUNK` 20,000 rows per statement; `ALLOC_SNAPSHOT_MAX_APPLICANTS` 1,000,000 (above it `verify` replays current data); worker `NODE_OPTIONS=--max-old-space-size=2048` (a 9 lakh `FULL` holds every applicant in memory).

Scale: `api` copies serve HTTP and `q.allocation.inputs`; `worker` copies run `jobs.allocation.run`. N copies are safe (advisory lock per exam, run re-read under it, invariants hold without it, one sweeper and relay leader), but one exam is one serial lane: workers add failover and other exams, not speed. First to strain at 9 lakh / 450 centres: the write phase (60 s of one transaction holding the exam lock), worker memory (2 GB cap, peak unmeasured), then 1,800 `seat.assigned` events to six consumers.

Watch: `ph_allocation_runs_total`, `ph_messages_total`, `.dlq` depth of both queues; `GET …/runs` (`attempts`, long RUNNING), `GET …/summary` (`pendingNextRun`); alerts `CAPACITY_SHORTFALL`, `ACCESSIBILITY_SHORTFALL`.

## 9. Known limits and next steps

- An out-of-memory kill is redelivered without counting an attempt, so a run that cannot fit would crash-loop (inferred, untested).
- Nothing triggers `TOPUP`. A re-announced `application.completed` changes a seated candidate's needs without moving them; ALLOC-3 flags it.
- `FULL` after top-ups or cancellations usually differs: it needs `replace` and can move many candidates. `verify` is `FULL` only.
- Next: measure memory, cancel and `TOPUP` at scale, several workers; stream applicants from SQL; mutation-test the core.
