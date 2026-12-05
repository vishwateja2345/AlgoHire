# results

Port 8109 · [`services/results`](../../services/results) · terms: [dev-guide](../dev-guide.md), [events](../events.md)

## 1. Purpose and boundary

**Owns:** merit and selection ([`ranking.ts`](../../libs/domain/src/ranking.ts), [`selection.ts`](../../libs/domain/src/selection.ts), pure), numbered, sealed, immutable revisions that `lookup` holds until the announced minute, the publication gate ([`preflight.ts`](../../services/results/preflight.ts)), staging, recording publication, drop/rebuild. **Never touches:** candidate-facing reads (`lookup` flips on the exam clock), scoring, sheets, webhooks (`departments`), other databases; it only calls `scoring`/`scanning` `/internal/exams/:examId/coverage` and the ledger replay API. Equal (normalised, wrong, dob) share a rank (1,2,2,4); `position` is strict (`submittedAt`, `rollNo`); selection is serial dictatorship by position; no reservation categories.

## 2. API

Prefix `/api/v1/exams/:examId/results`; officer = results_officer; admin always passes.

| Route — who | Behaviour | Idempotency / errors |
|---|---|---|
| `POST /revisions` — officer | Gate, number, 202, enqueue job | `Idempotency-Key` replays; 409 `PREFLIGHT_FAILED` (`blockers[]`), `REVISION_IN_PROGRESS`; 422 `REASON_REQUIRED`, `PUBLISH_AT_IN_PAST` |
| `GET /revisions[/:n]` — officer, helpdesk; `/revisions/:n/diff` — officer | Manifests, never rows; diff of changed candidates | 404; diff: 403 `NOT_PUBLISHED` |
| `POST /revisions/:n/withdraw` — officer | STAGING/STAGED only | repeat 200; 409 `ALREADY_LIVE`, `NOT_WITHDRAWABLE` |
| `GET /merit`, `/selections` — officer; `/merit/:rollNo` — officer, helpdesk | Published rows; replaced revision `valid:false` | 403 `NOT_PUBLISHED` before PUBLISHED and publishAt; 503 `MERIT_ROWS_MISSING` |
| `POST /merit/drop`, `/merit/rebuild` — admin | Scenario 18 | 409 `STAGING_IN_PROGRESS`, `REBUILD_IN_PROGRESS` |
| `GET /status` — officer, helpdesk | Pipeline state; the gateway sends `/results/status` to lookup, use `/results/pipeline` | — |
| `GET /internal/exams/:examId/invariants` — service | RES-1..6 | — |

## 3. Events and jobs

All events v1 (unknown version: permanent error). Retry waits 1 s, 5 s, 20 s, 60 s, 300 s; 8 attempts; then `<queue>.dlq`.

| Consumed (`q.results.inputs`) | Twice / late / reordered |
|---|---|
| `application.completed`, `post.defined` | Upsert; an older event never overwrites a newer (`exam.created`: plain upsert) |
| `marks.published` | Upsert per (run, candidate); may precede `norm.completed` |
| `norm.completed` | A newer FINAL run withdraws an unpublished revision, warns if live |
| `key.version_published`, `key.finalised` | Never backwards; newer key withdraws an unpublished revision, alerts if live |
| `lookup.revision_ready` | Accepted only with our digest and count, else `LOOKUP_DIGEST_MISMATCH` |

Emits `result.revision_staged`, `result.rows` (≤ 500 rows), `result.published`, `result.revision_withdrawn`, `selection.revised`, `ops.alert`. Job `jobs.results.stage` (worker, prefetch 1, no inbox) resumes from database state; a down dependency retries, a hard blocker withdraws with an alert. Watchdog (wall clock) re-enqueues stalled jobs each 60 s and withdraws one STAGING for 30 min.

## 4. Data and DB-enforced invariants

| Mechanism | Makes impossible |
|---|---|
| `merit`, `selections`, `revision_posts`: triggers refuse UPDATE/TRUNCATE; DELETE only when `ph.row_admin` names the exam (drop/rebuild); INSERT only into a STAGING revision | Silent edits; rows added to a sealed revision |
| `revisions` trigger: legal transitions only, no delete, identity/reason/count/digest frozen, `lookup_ready` never reverts, PUBLISHED needs every merit row | Un-publishing; publishing a dropped list |
| Partial unique (one STAGING/STAGED, one PUBLISHED per exam, idempotency key); CHECKs (reason for rev ≥ 2, `published_at ≥ publish_at`, PUBLISHED ⇒ `lookup_ready`) | Two live results; unexplained, early or unacknowledged publication |
| Unique (revision, position) and (revision, roll_no); selections PK (revision, candidate), FKs, count ≤ vacancies trigger | Duplicate positions; double or over-filled selection |

## 5. Failure behaviour

| Failure | Behaviour |
|---|---|
| Crash between state and event | Outbox, same transaction: staging seals rows and emits `result.revision_staged` atomically; pages commit with `pages_emitted` (restart resumes); publication is one transaction |
| Redelivery, two workers, kill | Inbox; deterministic job id; advisory lock per revision. The property test kills the connection mid-job: the rerun completes, nothing duplicated |
| Dependency down | scoring/scanning: 409 blockers (fails closed), job retries; ledger: rebuild fails, changes nothing |
| lookup never acknowledges | Nothing recorded; critical `RESULTS_PUBLISH_OVERDUE` every 5 exam-minutes |
| Rows damaged or dropped | Publish re-hashes against the digest first; rebuild writes back only on a match |
| Redis down; backlog | Publisher pauses (lookup's gate is the clock, so the minute still passes); one job per worker, ≤ 10 pages per transaction |

## 6. Invariant checks

| Check (assessment invariant) | Proof |
|---|---|
| RES-1 numbers, reasons (7) | [guards](../../tests/integration/results-guards.test.ts) "explained, numbered" |
| RES-2 rows re-hash to digest (5, 7) | [pipeline](../../tests/integration/results-pipeline.test.ts) "rows are damaged"; guards "write-once" |
| RES-3/4 order, ties, vacancies (6, 7) | [ranking-merit](../../tests/unit/ranking-merit.test.ts), [ranking-properties](../../tests/property/ranking-properties.test.ts), guards "selection shape" |
| RES-5/6 not before the minute; one live; lookup first (6, 7) | [http](../../tests/integration/results-http.test.ts) "readable before"; pipeline "exactly once" |
| Marks carry sheet image, key, spec version (5) | pipeline "computes merit"; [revisions](../../tests/integration/results-revisions.test.ts) "diffs against what is live" |
| Replaced or withdrawn reads invalid (8) | http "reads as invalid"; revisions "can be withdrawn" |
| Gate fails closed (6) | revisions "gate blocks staging"; [preflight](../../tests/unit/results-preflight.test.ts) |
| Rebuild equals published (scenario 18) | [rebuild](../../tests/integration/results-rebuild.test.ts); [ledger-contract](../../tests/integration/results-ledger-contract.test.ts) |

[results-publication](../../tests/property/results-publication.test.ts): 40 random histories (4–28 actions: request, job, killed job, acknowledgement, tick, clock jump, withdraw, new run, duplicate event, late key) plus 3 fixed; asserts ≤ 1 live, `result.published` once and never early, rows complete, RES-1..6, non-zero coverage counters. Ranking: fast-check, tie-heavy values, O(n²) reference. Mutations: a wrong comparator fails the reference; dropping the post-load `ANALYZE` fails [bulkload](../../tests/integration/results-bulkload.test.ts).

## 7. Measured numbers

Apple M5 (10 cores, 16 GB), Postgres 16 in Docker, one Node 20 process; synthetic marks, scoring, scanning and ledger faked; relay off. The first table is from a throwaway script on a shared machine at load average 25–45 (80 posts × 40 vacancies); it is not kept. The store step is now a test anyone can run:

`RESULTS_SCALE=1 npx vitest run --project integration tests/integration/results-bulkload.test.ts --reporter=verbose` (`RESULTS_SCALE_N` sets the size, default 900,000). On 5 Dec at load average about 5: **900,000 merit rows stored in 14.4 s (62,600 rows/s), 3,200 selections in 0.5 s, one selection foreign-key probe 0.5 ms**, and the test fails if that probe stops being an index lookup (the defect described under "Unanalysed tables" below). The 75 s "store" figure below was the same step on the loaded machine.

| Candidates | Stage job (store / pages) | Re-hash | Publish | Drop | Rebuild | Peak RSS |
|---|---|---|---|---|---|---|
| 100,000 | 15 s (8 / 8) | 0.3 s | 0.5 s | 5 s | 7 s | 0.35 GB |
| 900,000 | 176 s (75 / 101; 324 MB, 1,800 pages) | 4 s | 6 s | 65 s | 101 s | 1.5 GB |

Unanalysed tables made the planner scan ~100k rows per foreign-key probe (22 ms) and per results page (460 ms vs 7.5 ms); fixed, 100k staging fell 74 s → 15 s. Unmeasured: relay and `lookup` ingestion of 324 MB, HTTP load, tie-heavy data.

## 8. Operations

Env: kernel (`ROLE`, `PORT`, `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `SERVICE_TOKEN`, `SERVICE_URL_<SERVICE>`); `RESULTS_PAGE_ROWS` 500, `RESULTS_PAGES_PER_TX` 10, `RESULTS_INSERT_CHUNK` 5,000, `RESULTS_LOAD_CHUNK` 50,000, `RESULTS_LEDGER_PAGE` 200, `RESULTS_WATCHDOG_SEC` 60.

Scale: `api` copies serve HTTP and inputs; `worker` copies run the job and the Redis-exclusive publisher. N copies are safe (advisory lock per revision, `FOR UPDATE` re-checks, inbox, one relay leader per database); one revision stages on one worker. At 9 lakh, staging memory (1.5 GB) and a ~3-minute single job limit first. 20 lakh lookups never reach this service; 9 lakh notifications start from one `result.published`. Slow `lookup` ingestion delays publication (alert), never publishes partially (design; unmeasured).

Watch: `ph_messages_total{queue,outcome}`, `.dlq` depth of `q.results.inputs` and `jobs.results.stage`; alerts `RESULTS_PUBLISH_OVERDUE`, `RESULTS_ROWS_DAMAGED`, `RESULTS_STAGING_WITHDRAWN`, `LOOKUP_DIGEST_MISMATCH`, `RESULTS_KEY_CHANGED_AFTER_PUBLICATION`. No service-specific metrics.

## 9. Known limits and next steps

- A candidate dropped by a correction cannot be retracted from `lookup` (diff `REMOVED`, departments `removed`); needs a contract addition.
- No re-announce tool (withdraw, re-stage); stuck page emission alerts only at the minute; drop is slow (row triggers).
- Contract addition: optional `selection.revised.publishedAt`; [events.md](../events.md#selectionrevised) predates it.
- Next: SQL-streamed ranking to cut memory; measure relay and `lookup` ingestion; service metrics.
