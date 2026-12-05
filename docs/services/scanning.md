# scanning (port 8106) and scan-hub simulator (port 8204)

Terms: [dev guide](../dev-guide.md), [events](../events.md). Code: [`services/scanning`](../../services/scanning), [`omr.ts`](../../libs/domain/src/omr.ts), [`simulators/scan-hub`](../../simulators/scan-hub). Exists for invariant 4: no answer sheet lost, or scored twice, however often uploaded.

## 1. Purpose and boundary

|||
|---|---|
|**Owns**|Hub uploads, `sheets` bucket, sheet rows; OMR decode; review queue; attendance; roll→seat map; `coverage` (publication gate)|
|**Never touches**|Scoring, keys, results (it only announces `sheet.*`); other services' databases|

**scan-hub** (dev simulator; no DB; not behind the gateway): deterministic sheets with ground truth ([`generate.ts`](../../simulators/scan-hub/generate.ts)) uploaded over the real protocol, with faults: cut sockets, repeated batches, corrupt or degraded scans.

## 2. API

`H`=`/api/v1/hubs/:hubId`, `E`=`/api/v1/exams/:examId`, ops=scanning_ops. Natural-key idempotent (no `Idempotency-Key`); infrastructure trouble: 503 `RETRY_LATER`/`BUSY`.

|Route|Caller|Behaviour; errors|
|---|---|---|
|POST `H/batches`; GET `H/batches[/:batchId]`|hub (own id), ops|Create-or-fetch; lists stored rolls (hub resumes). Other plan, same id: 409 `BATCH_EXPECTED_MISMATCH`|
|POST `H/batches/:batchId/sheets`|same|Session per (roll, sha256): `OPEN`, `DUPLICATE`, `CONFLICT` (kept second, human decides); rescan replaces a corrupt/unreadable sheet. New roll in completed batch: 409 `BATCH_CLOSED`|
|POST `H/batches/:batchId/complete`|same|409 `BATCH_INCOMPLETE{missing}`; `batch.completed` once|
|PATCH, GET, DELETE `/api/v1/uploads/:id`|hub (own), ops|PATCH ≤4 MiB at `Upload-Offset`; last chunk verifies SHA-256, stores. 409 `OFFSET_MISMATCH{offset}`, 422 `CHECKSUM_MISMATCH`; other hub: 404|
|POST `E/attendance`|centre (own), ops|≤5,000 entries; latest device time wins; per entry `APPLIED/UPDATED/STALE/REJECTED`|
|GET `E/attendance/roll-call?centreId=&shift=`|centre (own), reviewer, ops|Exam-day roll of one centre: every active seat with its roll number, seat, shift and `PRESENT`/`ABSENT`/`null` (not marked yet) plus totals per shift. Roll and seat numbers only, never a name or photo; a record counts only while it still describes the candidate's current seat (a candidate moved to another centre is "not marked" there). Other centre: 403|
|GET `E/review/items[/:id]`; POST `…/:id/claim`, `…/:id/resolve`|reviewer, ops|Claim 10 min (exam clock), else 409 `CLAIMED_BY_OTHER`; repeat resolve = same result, other decision 409 `ALREADY_RESOLVED`|
|GET `E/sheets/:rollNo[/image]`|candidate (own), reviewer, ops|Status / PNG; others 404|
|GET `E/scanning/summary`; `/internal/exams/:examId/coverage`, `…/invariants`|ops, results_officer; service|Counts; publication gate (`complete`); SCAN-1..12|
|POST `/_control/jobs`, GET `/_control/jobs[/:id]`, POST `…/:id/cancel`, POST `/_control/plan`, GET `/_stats`|public (simulator)|Run/cancel hub jobs; plan + oracle|

## 3. Events and jobs

All v1; consumed on `q.scanning.inputs` (prefetch 10, v1 only); schema failure: DLQ at once.

|Event|Dir|Twice / late / out of order|
|---|---|---|
|`exam.created`, `seat.assigned`, `seat.released`|in|Exam upserted (late: reads assume 150 questions); newer `assignmentVersion` only; release hits only the current seat; an early release leaves a tombstone swallowing that assignment|
|`sheet.read/unreadable/corrupt/flagged/cleared/voided`|out|With the state change (outbox); flags derived, announced once per transition|
|`attendance.recorded`, `batch.completed`, `ops.alert`|out|≤500 items, effective flips only; once per batch; alert kind `CORRUPT_SHEET`|

**Contract addition:** optional per-sheet `rev` on `sheet.read/flagged/cleared/voided` ([`events.ts`](../../libs/contracts/src/events.ts)): apply only if higher; flagged/cleared are one register; voided is final.

**Job `jobs.scan.read`** (workers only, prefetch 4, no inbox): id = uuidv5(exam, roll, sha), one outbox row per working image; conditional UPDATE (`RECEIVED`, same sha) makes redelivery a no-op. Retry tiers 1/5/20/60/300 s; DLQ after 8 attempts or at once if permanent; missing object is transient; a bad image never throws (quarantine, review item, alert). **Loop `sweep-stuck-reads`** (60 s, exclusive): re-queues sheets `RECEIVED` over 10 min (≤500).

## 4. Data and DB-enforced invariants

Postgres `scanning` ([`0000_init.sql`](../../services/scanning/drizzle/0000_init.sql)); S3 bucket `sheets`; Redis `upload:<id>` (staged chunks, TTL 24 h).

|Table|Enforced by the database|Makes impossible|
|---|---|---|
|`sheets`|UNIQUE(exam, roll); CHECK READ ⇒ responses, shift|two sheets per roll; READ without answers|
|`sheet_images`|PK(exam, roll, sha); one WORKING per roll (partial UNIQUE)|same image twice; two working images|
|`uploads`|UNIQUE(exam, hub, batch, roll, sha)|duplicate sessions|
|`review_items`|partial UNIQUE(exam, sheet, kind) where open|duplicate open items|
|`attendance`, `roll_map`|upsert only if (device time, arrival seq) / `assignment_version` is newer|older write winning|

Object immutability is not a constraint: S3 PUT cannot be conditional, so accept runs under `pg_advisory_xact_lock(exam:roll)` with never-reused keys; SCAN-11/12 audit it.

## 5. Failure behaviour

|Failure|Result|
|---|---|
|Crash between state change and event|Impossible (one transaction); crash after publish = duplicate, deduped|
|Crash after S3 PUT, before commit|Rolled back; hub retries, same key; at worst an orphan object|
|Redelivery, two workers, worker `SIGKILL`|One reading; sweeper covers dropped jobs|
|Link cut mid-chunk; Redis evicted/down|Hub resumes from the offset; evicted: restart at 0; down: 503|
|Object store down|Accept 503 (PUT timeout 20 s); worker retries, DLQ after 8|
|Postgres down|Unmapped 500 (hubs retry)|
|RabbitMQ down|Accepts continue; outbox drains later (kernel behaviour; untested here)|
|Back-pressure|`SCAN_ACCEPT_CONCURRENCY`=6 accepts per process (each pins a DB connection across the PUT); roll-lock wait 15 s, then 503 `BUSY`|

## 6. Invariant checks

SCAN-1..12 at `GET /internal/exams/:examId/invariants` ([`coverage.ts`](../../services/scanning/coverage.ts)).

|Checks|Invariant|Proof (`tests/`)|
|---|---|---|
|1, 4, 5, 8–11 (uniqueness; nothing lost or phantom)|4|property `scanning-upload`; integration `scanning-upload` (17), `hub-sim-upload` (9)|
|2, 12 (objects intact), 6 (READ complete)|5|`scanning-reader` "bytes in storage that no longer match…"; `scanning-review` "bound to the image the reviewer saw"|
|3, 7, `coverage.complete`|6|`scanning-reader` scenario 8; `scanning-review` CORRUPT "await rescan"; `scanning-attendance` scenario 15 + race tests|
|route rule: own sheet only|10|`scanning-http` "…everybody else gets 404"|

Property `scanning-upload` (fast-check, real DB): 40 programs of 3–24 steps from 11 weighted actions (partial/duplicate/concurrent uploads, rescans, redelivery, S3 and Redis faults); asserts one sheet per roll, nothing lost, bytes = sha, one read job per image, SCAN-1..12, re-upload no-op. **Mutation checks** (manual): each injected bug was caught; reverting the key-reuse fix (a real bug the property found) fails its regression test and the property 3/3 (fixed: 14 clean). Tests also found a status-filtered lock race. 12 files, 109 tests pass.

## 7. Measured numbers

Apple M5 (10 cores, 16 GB), Node 20; Postgres, Redis, RabbitMQ, SeaweedFS in Docker, services local; load ≈14 from other jobs (pessimistic). Scripts not committed; only "≥150 decodes/s" is a test.

|What|Result|Caveat|
|---|---|---|
|Decode, one thread|1-bit 1,500–1,900/s; grey 210–260; RGB/RGBA 70–77; degraded 115–180|in-process; synthetic 4.2–4.9 KB sheets; palette/16-bit untimed|
|Accept (session + PATCH)|25 / 40 / 41 per s at concurrency 1 / 4 / 8|real Postgres/Redis; in-memory object store|
|Read worker|mean 48 ms/sheet, p95 ≈100 ms ⇒ ≈80/s per worker|`ph_message_seconds`, incl. S3 get|
|Simulator → platform|39.6/s (394 sheets); 15.3/s (295, heavy load)|simulator CPU-bound|
|Faults (one run each)|2 hubs × same 500 sheets via 2 replicas: 500 rows; `kill -9` relay leader mid-upload: 600 stored once; corrupt storm: DLQ 0|live stack|
|**20,000-candidate exam, real pipeline** (scenario 15, scale `full`, seed 7, 5 Dec)|30 simulated hubs uploaded 19,199 sheets in the first night and the rest later; every sheet read by the OMR workers and scored once (17,599 eligible after 8,000 late, shuffled and duplicated attendance entries); two normalisation runs; the final attendance of the 8,000 recorded rolls equals last-write-wins by device time; **345 s for the whole scenario, all 37 checks and all 80 service invariants hold**|live stack, one scan worker and one scoring worker, simulator and platform on one laptop at load average 10 to 15; the exam is 1/45 of nine lakh|
|Hub upload through the gateway|before 5 Dec the gateway counted every request by address, so 30 hubs behind one address were throttled (429) at about 100 requests/s; signed-in accounts, and scan hubs with a larger budget, are now counted per account (`docs/operations.md`, edge limits)|found while building the 20,000-candidate fixture|

## 8. Operations

Env: kernel variables ([dev guide](../dev-guide.md); `PG_POOL_MAX`=12) plus `SCAN_ACCEPT_CONCURRENCY`=6; simulator: `PLATFORM_URL`, `JWT_SECRET`. The gateway must pass PATCH bodies raw.

Scaling: N API and N `ROLE=worker` replicas are safe (Redis compare-and-append, per-roll lock, constraints); the loop is exclusive; one relay leader per database.

Scale: lookups and notifications never touch this service. 9 lakh sheets untested; extrapolated: 41/s ≈ 6 h per API replica, 70–80/s ≈ 3–3.6 h per worker. First limits likely: worker CPU on real scan formats, DB connections held by accepts, the single outbox relay (unmeasured).

Watch: `ph_scan_reads_total{outcome}`, `ph_scan_decode_seconds`, `ph_message_seconds`, `jobs.scan.read.dlq`, `ph_outbox_published_total`, open review items, `ops.alert`, 503 rate.

## 9. Known limits and next steps

- Orphan S3 objects never deleted; OPEN upload rows never expire; no per-hub limits.
- Late `exam.created` (≠150 questions) sends reads to review; attendance for unseated rolls is rejected; no clock-skew correction.
- Coverage/summary are live queries, untested at 9 lakh rows; sweeper ≤500 sheets/min.

Next: committed benchmark, 9 lakh load test, worker-thread decode, object GC, 503 for database outages.
