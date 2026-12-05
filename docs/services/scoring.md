# scoring — marking, re-score saga, normalisation

Port 8108 · DB `scoring` · roles `api|worker|all` · [dev-guide](../dev-guide.md), [events](../events.md) · code [`services/scoring`](../../services/scoring), [`libs/domain`](../../libs/domain/src)

## 1. Purpose and boundary

| Owns | Never touches |
|---|---|
| Scored sheet content; score per (sheet, key version); re-score runs | Images, OMR, review queue (scanning) |
| Normalisation specs, runs, marks (trace, `explain`); `marks.published`; coverage gate | Key authoring (keys); ranking, revisions, publication minute (results); other databases (HTTP only: keys `keys/latest`, scanning coverage; fail closed) |

Provisional scoring never waits for unread or flagged sheets; FINAL normalisation waits for everything ([solution D2, D3, D12](../solution.md)).

## 2. API

Prefix `/api/v1/exams/:examId/scoring` · [routes.ts](../../services/scoring/routes.ts)

| Route | Caller | Behaviour | Idempotency / errors |
|---|---|---|---|
| `GET /summary`, `/runs`, `/normalisation/runs`, `/normalisation/runs/:id` | results_officer (key_expert: first two) | Counts, run progress; norm state, input digest, per-shift n/mean/sd | 404 `NO_SUCH_RUN` (by id) |
| `POST /rescore` | results_officer | Re-enqueue pending chunks of a RUNNING run; repair a finished one | Repeat-safe; 404 `NO_SUCH_RUN` |
| `GET /marks/me`, `/marks/:rollNo` | candidate (own); results_officer, helpdesk | Raw history, normalised marks, trace, `explain`; candidates see FINAL marks only after `result.published`. A flagged or voided sheet is not scored: no raw history for anybody, and its owner gets 404 `NO_MARKS` until the flag is cleared (scores computed before the flag arrived stay in the append-only table, unseen) | 404 unknown roll |
| `GET`, `POST /normalisation/specs` | results_officer | Versioned spec, reason required | 400 `INVALID_SPEC` |
| `POST /normalisation/runs` | results_officer | `{keyVersion, specVersion, final}` → 202 `{normRunId}`. `final` needs: key final and latest (own record, keys service), every eligible sheet scored (unscorable = pending), scanning coverage complete; unreachable peer = incomplete | Same inputs in flight: same run. 409 `NO_KEY_PUBLISHED`, `NORMALISATION_REFUSED`, `FINAL_NORMALISATION_REFUSED` + `reasons[]`; 404 `NO_SUCH_VERSION`, `NO_SUCH_SPEC` |
| `GET /internal/exams/:examId/{coverage,invariants}` | service token | Gate data; SCORE-1..7 | — |

## 3. Events and jobs

| Queue (prefetch, role) | Consumes (v1) | Handling |
|---|---|---|
| `q.scoring.keys` (1) | `exam.created`, `key.version_published`, `key.finalised` | Store key, plan run over all shifts, `rescore.started`. Repeat: no-op. Late old version: stored, scored. Malformed: `PermanentError` |
| `q.scoring.sheets` (20, worker) | `sheet.read`, `.flagged`, `.cleared`, `.voided` | New content = new revision, scored inline at every known version. Last write wins on event time; void permanent; early flag kept |
| `q.scoring.results` (5) | `result.revision_staged`, `result.published` | Records published run (gates candidate view). New queue, not in generated [events](../events.md) |
| `jobs.scoring.rescore` (1, worker) | `{runId, chunkNo}` | One tx: claim, score ≤1,000 sheets, count. Last chunk: SCORED, `rescore.completed`, provisional normalisation if latest |
| `jobs.scoring.normalise` (1, worker, no inbox) | `{normRunId}` | Phase 1: all marks, one REPEATABLE READ tx. Phase 2: tx per `marks.published` batch, cursor stored |

Emitted (v1, outbox): `rescore.started`, `rescore.completed`, `norm.completed`, `marks.published` (≤500 sheets), `ops.alert` (`RESCORE_STUCK`, `NORMALISATION_STUCK`, `MALFORMED_SHEET`, `FINAL_NORMALISATION_REFUSED`).

Retry: 1/5/20/60/300 s tiers, 8 attempts, then `<queue>.dlq`; malformed payloads go straight there. Watchdog (10 s, worker, exclusive, real time): no finished chunk for `RESCORE_STALL_MS` ⇒ re-send ≤200 PENDING chunks or the norm job; RUNNING past `RESCORE_STUCK_MINUTES` ⇒ alert.

## 4. Data and DB-enforced invariants

[schema.ts](../../services/scoring/schema.ts), [0001_guards.sql](../../services/scoring/drizzle/0001_guards.sql)

| Rule | Mechanism |
|---|---|
| One score per (sheet, key version); replaced only by a newer sheet revision; never deleted | PK; `scores_guard` |
| Keys, specs, sheet revisions, norm marks immutable; scores/marks reference a real sheet revision (image key + sha) and key version | Append-only triggers; composite FKs |
| One run per key version, one in-flight normalisation per (key, spec, final); SCORED/DONE ⇒ all chunks done; forward only; norm inputs frozen | UNIQUE, partial UNIQUE, CHECK; `rescore_runs_guard`, `rescore_chunks_guard`, `norm_runs_guard` |
| Void permanent; `scorable` = eligible ∧ ¬void ∧ read | `sheets_guard`; generated column |
| Sheet is in a run's plan or scores itself | Advisory lock `scoring-keys:<exam>`: keys exclusive, sheets shared |

## 5. Failure behaviour

| Situation | Behaviour |
|---|---|
| Crash between state and event | Impossible: completion, `rescore.completed`, next job commit together |
| Worker killed mid-chunk or mid-normalisation | Chunk: rollback, PENDING again, redelivery finishes (real `kill -9` tested). Normalisation: phase 1 rolls back; phase 2 resumes at the cursor, each sheet once |
| Chunk twice, parallel or lost | Conditional-UPDATE claim, loser finds DONE; lost messages re-sent by watchdog or `POST /rescore` |
| Peers down; conditions broken after request; unscorable sheet | FINAL refused with reasons, or run FAILS with alert, no marks; provisional continues. Unscorable (wrong length): stored with `response_error`, alert, blocks FINAL until re-read |
| Back-pressure | Prefetch 20 (sheets), 1 (chunks), 1 (normalisation); chunks ≤1,000 sheets; batches ≤500 |

## 6. Invariant checks

Invariants 4–7, 10; scenarios 8, 10, 11, 14, 15.

| ID | Inv. | Check | Proof |
|---|---|---|---|
| SCORE-1 | 4 | No double score | [property](../../tests/property/scoring-sequences.test.ts); [`scoring-final`](../../tests/integration/scoring-final.test.ts) › "database refuses to score a sheet twice"; [`scoring-crash`](../../tests/integration/scoring-crash.test.ts) › "worker dies in a chunk", real `kill -9` |
| SCORE-2, 4 | 5 | Marks name image, key, spec, run; sampled marks and stats recompute | [`scoring-flow`](../../tests/integration/scoring-flow.test.ts) vs oracle; [`scoring-http`](../../tests/integration/scoring-http.test.ts); [`normalisation-exact`](../../tests/unit/normalisation-exact.test.ts) |
| SCORE-3, 6 | 4, 6 | Finished run ⇒ all eligible sheets scored; chunks tile the id space | property; `scoring-crash` |
| SCORE-5, 7 | 5–7 | `marks.published` ⊆ `norm_marks`, once (the newest ≤10,000 published items are compared; each event body is unpacked once, so the check answers in about a second instead of minutes); FINAL ⇒ final key | `scoring-crash` › "between marks.published batches"; `scoring-final` › refusals, › "SCORE-5 compares the published batches…" (negative: a repeated, a diverging and an unknown item; time-bounded on big batches) |
| — | 6, 7, 10 | FINAL gate; correction = new spec + run; own marks only | `scoring-final` › "conditions broke", "scenario 14", "candidate never sees…"; [`scoring-explain`](../../tests/unit/scoring-explain.test.ts); `scoring-http` |

Asserted green after flow, crash, final and property runs; only SCORE-5 has a negative test.

**Property test** (fast-check): 6 sheets × 3 shifts × 12 questions, ≤3 random key versions, ≤22 events (read with 3 contents, flag, clear, void, key) on logical times, random delivery plan (same or fresh message id; chunk jobs normal, twice, crashed; parallel pairs). Afterwards: one score per eligible sheet and version equals a naive model; normalisation equals an exact reference. 40 runs by default; 400 also passed.

**Mutation checks** (manual, reverted): half-up → half-down fails 3 unit tests; no replace-on-newer-revision, or inline scoring only at the latest version, fails the property test.

## 7. Measured numbers

[`scoring-throughput`](../../tests/integration/scoring-throughput.test.ts), `BENCH_SHEETS=100000`: real handlers and jobs, one process, local Postgres, no broker or HTTP.

| 100,000 sheets | Earlier, load ≈13 | Today, load 17–35 |
|---|---|---|
| Inline `sheet.read`, 20 parallel | 1,036–1,077/s | 231–842/s |
| Re-score, one worker | 7.7 s | 32.4–43.0 s |
| Normalisation, 200 batches | 12.0 s | 31.7–37.4 s |

Apple M5 (10 cores, 16 GiB); Postgres 16.16 in Docker shared with other engineers' test databases (150–540 % CPU today). Up to 5× spread on identical code: orders of magnitude only. Linear extrapolation, unmeasured: 9 lakh re-score ≈1–6.5 min per worker, normalisation ≈2–5.6 min. Not measured: several workers, `/marks/me`, `marks.published` size.

## 8. Operations

Env: `PORT` (8108), `ROLE` (`all`), `DATABASE_URL`, `PG_POOL_MAX` (12), `RESCORE_CHUNK_SIZE` (1000), `RESCORE_STALL_MS` (30000), `RESCORE_STUCK_MINUTES` (5), `SERVICE_URL_KEYS`/`_SCANNING`.

- **Scale:** `ROLE=worker` copies add sheet consumers and parallel chunks; `ROLE=api` copies serve HTTP and the keys/results queues. Safe: chunk claim, score PK, advisory locks, run-row `FOR UPDATE SKIP LOCKED`, exclusive watchdog.
- **At 9 lakh, first to strain:** normalisation phase 1 (one job, one tx writing every mark); `coverage` rescans all eligible sheets per call (≈0.5 s per 100k); ingestion ≈230–1,000 sheets/s per process, 15–65 min (add workers; unmeasured); ≈1,800 `marks.published` events. Not on the lookup or notification paths.
- **Watch:** DLQ depth, `ph_messages_total` retry/dead, `GET …/scoring/runs` progress, the four alerts, coverage `pendingScoring`/`malformedSheets`, SCORE-1..7. No scoring-specific metrics.

## 9. Known limits and next steps

- Phase 1 is one long transaction, tested to 100k; next: per-shift partial sums in parallel chunks. `coverage` digest is a full scan; next: maintain incrementally.
- A late `exam.created` with a non-default marking scheme does not re-score sheets already scored with the default.
- Last write wins on event time: a backwards exam clock loses a newer event.
- A shift missing from the key stays pending; the watchdog uses real time and sweeps every exam.
- Bulk loads need `ANALYZE` (stale statistics once made re-scoring quadratic).
- No negative SCORE-n tests, automated mutation runs or multi-worker benchmark.
