# admitcards

Port 8105 · [`services/admitcards`](../../services/admitcards) · terms: [dev-guide](../dev-guide.md), [events](../events.md)

## 1. Purpose and boundary

**Owns:** one PDF admit card per candidate, its numbered versions and QR tokens ([`token.ts`](../../services/admitcards/token.ts): HMAC with `QR_SECRET`, the format `lookup` verifies), bulk runs, bucket `cards` (`cards/<exam>/<candidate>/v<n>.pdf`), and its own copy of candidates, seats and centres built from events. **Never touches:** the status page and public QR check (`lookup`, so both survive this service being down), notifications, other databases; photos are read from bucket `photos` by the key `applications` announces. A candidate has at most one live (QUEUED or ISSUED) card; every older version is invalid, its QR included.

## 2. API

Prefix `/api/v1/exams/:examId/cards`; controller = controller of examinations; admin always passes.

| Route — who | Behaviour | Errors |
|---|---|---|
| `POST /release` — controller | 202 `{runId}`; plans only candidates with a seat and no live card, so it heals gaps; while planning, returns the same run | 409 `EXAM_NOT_READY` |
| `POST /runs/:runId/heal` — controller | Replaces parked cards, re-queues cards whose job may be lost, opens a HEAL run | 404 |
| `GET /runs[/:runId]`, `/summary` — controller, helpdesk | Counts, smoothed rate, ETA, queue-depth hint (summary cached 2 s) | 404 |
| `GET /candidates/:candidateId` — helpdesk, controller | Every version: token, status, reason, seat | 404 |
| `GET /me/download` — candidate | Own current PDF, `ETag "<token>"`, 304; no way to name another card; a lost PDF is rebuilt, same bytes | 409 `CARD_NOT_READY {state, ordinal, runDone, runTotal, ahead}`; 404; 503 |
| `GET /internal/exams/:examId/invariants` — service | CARD-1..8 | — |

## 3. Events and jobs

Consumes `q.admitcards.inputs` (api role, inbox, prefetch 10): `exam.created`; `centre.upserted` (by event time, CANCELLED sticky, an address edit reissues); `application.completed` (a changed name or birth date reissues; `category`, printed on the card, never does: the application locks it at submission), `.photo_updated` (higher `photo.version` only), `.withdrawn` (sticky); `seat.assigned` (higher `assignmentVersion` only), `seat.released` (frees only the seat and version it names).

Emits through the outbox, in the transaction that changes state: `card.queued`, `card.issued` v2 (≤ 500 items; a v1 copy appears when an operator enables dual publishing), `card.invalidated` (old token, committed before any replacement exists), `cards.run_progress` (≤ 1 per 2 s per run, database-decided), `cards.run_completed` (once), `ops.alert` `CARD_RENDER_FAILED` (≤ 1 per minute).

Jobs (worker role, no inbox, idempotent by conditional updates): `jobs.cards.plan` (prefetch 4, resumable from a cursor); `jobs.cards.render`, a priority queue (prefetch 2): bulk chunks of 100 at priority 1, a reissue is one card at priority 9. A 5 s Redis-exclusive sweeper re-queues lost jobs.

## 4. Data and DB-enforced invariants

| Mechanism | Makes impossible |
|---|---|
| Partial unique `(exam, candidate)` where status in (QUEUED, ISSUED) | Two live cards, whatever races (CARD-1) |
| PK `(exam, candidate, version)`, unique `(exam, token)`, CHECK version 1..65535 | A reused version; two cards, one token (CARD-5) |
| CHECKs: ISSUED has `issued_at`; SUPERSEDED/WITHDRAWN have `invalidated_at` and `reason` | An invalid card with no time or reason (CARD-3) |
| `card_runs`: one PLANNING run per exam; CHECK `done + failed + cancelled ≤ total` | Two planners; a run finishing early or twice |
| `UPDATE … WHERE status = 'QUEUED'` under sorted per-candidate advisory locks | A render overwriting a replaced card; double issue; deadlock |

## 5. Failure behaviour

| Failure | Behaviour |
|---|---|
| Crash between state and event | Outbox, same transaction: issue + `card.issued` + counters; invalidation + replacement + job |
| Worker killed mid-chunk; redelivery; two workers, one chunk | Rows stay QUEUED (no gap); a re-render writes identical bytes to the same key; the conditional update issues once |
| Job lost | Sweeper re-queues cards older than 30 s with no recent attempt, only with evidence the job is gone; a planner silent 60 s resumes |
| Photo missing, wrong sha256, undecodable | Never printed; retried, parked after 5 failures over 10 min (undecodable at once); the run completes with `failed` > 0 and one alert; `heal` replaces |
| Event twice, late, reordered | Inbox, monotonic versions, locks; the old QR turns invalid first, the replacement follows at priority 9 |
| Storage, broker or `lookup` down | Download 503, retryable, never a wrong card; events wait in the outbox |
| Release right after a bulk seed (stale statistics) | Whole-exam statements use hash joins only and are cancelled after 120 s |

## 6. Invariant checks

| Check (assessment invariant) | Proof |
|---|---|
| CARD-1 one live card per candidate (3, 8) | [failures](../../tests/integration/admitcards-failures.test.ts) "CARD-1"; [sequences](../../tests/property/admitcards-sequences.test.ts): 40 + 12 random interleavings of releases, duplicated or crashed jobs, seat moves, photos, withdrawals |
| CARD-2 live card = current seat and photo (3; scenarios 3, 5) | [reissue](../../tests/integration/admitcards-reissue.test.ts) "seat changes", "scenario 3", "photo update"; failures "CARD-2" |
| CARD-3 invalid has time and reason; CARD-5 one token per card; CARD-7 token verifies (8) | failures "CARD-3", "CARD-5"; [token](../../tests/unit/admitcards-token.test.ts), incl. parity with `lookup` |
| CARD-4 PDF exists; CARD-6 counters = rows; CARD-8 none parked (scenario 4) | [s3](../../tests/integration/admitcards-s3.test.ts); failures "corruption"; [e2e](../../tests/integration/admitcards-e2e.test.ts) SIGKILLs a real worker |
| Replaced or withdrawn reads invalid, QR included (8) | `card.invalidated` carries the old token: reissue "supersedes ONLY that candidate's card"; [lookup-cards-db](../../tests/integration/lookup-cards-db.test.ts) |

## 7. Measured numbers

Apple M5 (10 cores, 16 GB), Postgres, RabbitMQ, SeaweedFS in Docker, **a shared machine at load average 33–45 with swap nearly full**: wall-clock figures are pessimistic and vary run to run; CPU per card is the robust one. 114 KB PNG photos give 118–121 KB PDFs. `pdf.ts` was being redesigned: the first figures use its 23:33 version, the last run `f8775aaf4c`.

| Measure | Result |
|---|---|
| One render worker, real S3, 500 cards in-process | 37 cards/s |
| One real worker via RabbitMQ, 1,000 cards, two runs | 42 and 78 cards/s; 8.4–10.7 ms CPU per card (the PDF itself 4–5 ms) ≈ 90–120 cards/s per core; RSS ≈ 150 MB |
| Same, 40 clients polling download (~40 req/s) | 18 cards/s (12 at worst host load) |
| Planner, 100,000 applicants (earlier, at load average 33–45) | 177 s = 566 cards/s |
| **Planner, 900,000 applicants, 450 centres, real Postgres** (`ADMITCARDS_SCALE=1`, 5 Dec 14:00, load average about 5) | **253 s = 3,552 cards/s** (900 batches of 1,000, 282 ms each); 9,001 render jobs and 1,907 events (92 MB) in the outbox; sweeper iteration 0.7 s on a busy queue (450,000 waiting) and 4 ms idle; the planner's final stale-card check 3.7 s; status counts 0.5 s; one download lookup 224 ms; all eight integrity checks 14.9 s. The 100,000 figure above was taken at load average 33–45, so the two are not comparable; planning is not what limits the release |
| Status, one client | `runs/:id` p50 12–56 / p95 50–340 ms (+20 ms via gateway); `summary` 5 / 42 ms |
| Download, 20 clients | 118–132/s, p50 91–116 / p95 387–466 ms; 3.2 ms API CPU each (~300/s per core); a 409 costs ~6 ms (traced to Redis) |

Planning 9 lakh cards is measured and reproducible: `ADMITCARDS_SCALE=1 npx vitest run --project integration tests/integration/admitcards-scale.test.ts --reporter=verbose` (about six minutes; it marks half of the cards ISSUED in SQL without rendering PDFs, so its own `CARD-4` (PDF in object storage) reads false: that is the fixture, not a defect). Rendering is the limit, not planning: at the measured 42–78 cards/s per worker nine lakh PDFs need three to six hours on one worker.

Not measured: a 9-lakh render, more than one worker, S3 at 300 downloads/s.

## 8. Operations

Env: kernel (`ROLE`, `PORT`, `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `S3_*`); `QR_SECRET` equal to `lookup`'s; `PUBLIC_BASE_URL` (printed in every QR); `CARDS_CHUNK_SIZE` 100, `CARDS_PLAN_BATCH` 1,000, `CARDS_RENDER_CONCURRENCY` 8, `CARDS_MAX_FAILS` 5.

Scale: `docker compose up -d --scale cards-worker=N`; `admitcards` (api) copies serve downloads and inputs. Any number is safe (inbox, advisory locks, one relay leader, exclusive sweeper). A worker is one core, RSS ≈ 150 MB: no `NODE_OPTIONS`.

What breaks first at 9 lakh cards and 48 hours of downloads (reasoned from the costs above, not load-tested): **(1)** candidates polling `me/download` while cards generate: ~6 ms CPU each, ~160 polls/s per core, so they must poll `lookup`. **(2)** Rendering: 42–78 cards/s measured per worker, so one worker needs 3–6 h and three 1–2 h, at 5–9 MB/s of PDFs each. **(3)** A download spike: the average is 5.2/s; 300/s is ~1 API core but ~36 MB/s of S3 reads, so run two or more. **(4)** 9 lakh `card.issued` ≈ 0.6 GB (~640 B per item) through the outbox and four consumers.

Watch: rate of `ph_cards_issued_total`, `ph_cards_render_failures_total{kind}`, `ph_cards_downloads_total{outcome}`; `.dlq` of `q.admitcards.inputs`, `jobs.cards.plan`, `jobs.cards.render`; `GET /cards/summary` (`urgentWaiting`, `parkedFailed`); alert `CARD_RENDER_FAILED`. No gauges.

## 9. Known limits and next steps

- The token carries no exam id: one candidate id in two exams gets one token per version, and `lookup` keys by token alone.
- A `seat.released` that overtakes the `seat.assigned` it frees (retry reordering) is not remembered; needs a tombstone.
- Candidates seated after the planner passed their roll number wait for the next release (CARD-2 reports `awaitingNextRelease`); ids that are not lower-case UUIDs never get a card.
- Replaced PDFs stay in the bucket; at most 65,535 versions per candidate; `ahead` is `ordinal − done`, an estimate; the relay publishes by sequence, not priority, so a reissue waits behind earlier unpublished rows (not seen).
- Candidates stored before the `category` column existed have none: their cards print without it (cell omitted), nothing is backfilled or reissued, and a lost PDF of such a card is rebuilt with the category only if it was stored since.
- Next: gauges for pending cards and urgent age; a multi-worker 9-lakh run.
