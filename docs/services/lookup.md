# lookup (port 8110)

Code: [`services/lookup`](../../services/lookup). Terms: [dev-guide](../dev-guide.md), [events](../events.md).

## 1. Purpose and boundary

Read models for candidates, the public and the helpdesk, built only from events.

- **Owns:** Postgres `lookup`, its Redis keys, in-process caches, and the publication gate: a revision is visible iff `READY` and exam clock ≥ `publish_at`, evaluated per request before rate limits, identity proof and caches ([`gate.ts`](../../services/lookup/gate.ts)).
- **Never:** calls another service at request time (except ledger history during rebuild), computes marks or ranks, issues cards, notifies, stores a date of birth (only `HMAC(QR_SECRET, roll:dob)`).

## 2. API ([`routes.ts`](../../services/lookup/routes.ts))

Reads, except rebuild (idempotent: same history, same checksum); no `Idempotency-Key`. `admin`/`service` pass any role list. "Early" = before the announced minute.

| Route (`/api/v1/…`) | Caller | Behaviour; codes |
|---|---|---|
| `GET verify/:token` | public | always 200 `VALID/SUPERSEDED/WITHDRAWN/UNKNOWN`; bad signature = unprojected = `UNKNOWN`; no personal data |
| `POST exams/:e/checkin/verify` | centre (own), scanning_ops | exam-day door check: body `{centreId, shift?}` plus either `token` or `rollNo`; always 200 with `decision` `ADMIT/WRONG_CENTRE/WRONG_SHIFT/REPLACED/WITHDRAWN/NOT_RECOGNISED`; never cached, so a card replaced a second ago is already `REPLACED`; 403 for another centre's desk; 429 above 600 a minute per account (`LOOKUP_RATE_CHECKIN_PER_MIN`) |
| `GET exams/:e/checkin/centre/:centreId` | centre (own), scanning_ops | the desk's header: centre name, district, address, exam name and shifts; 404 `CENTRE_NOT_FOUND` |
| `GET exams/:e/cards/me/status`, `…/results/me`, `…/timeline/me` | candidate | own data; results 425/404 |
| `GET …/cards/status`, `POST …/cards/lookup` | public | roll alone: no seat; valid DOB adds seat; unknown roll and wrong DOB: identical 404; 429; prefer POST (DOB out of logs) |
| `GET …/results/status`, `…/notifications`, `…/stats` | public | `NOT_ANNOUNCED/ANNOUNCED/LIVE`; visible revisions (`[]` early); stats: 425 early, one PK read; caches 1 s / 2 s / 5 s |
| `POST …/results/lookup` | public | 425 `NOT_YET_PUBLISHED` early; identical 404 for unknown roll and wrong DOB; `RESULT_NOT_FOUND` only after identity proof; 429 |
| `GET …/timeline/:rollNo` | helpdesk | masked name; 404 |
| `GET …/readmodel/status`, `…/checksum`; `GET /internal/exams/:e/invariants` | results_officer; invariants: service token | counts, checksum; LOOK-1..8 |
| `POST …/readmodel/rebuild` | admin | 409 `REBUILD_IN_PROGRESS`, 503 `LEDGER_UNAVAILABLE` |

**Exam-day check-in** ([`checkin.ts`](../../services/lookup/checkin.ts), pure; reads in [`cardsview.ts`](../../services/lookup/cardsview.ts)). An invigilator scans the QR code of an admit card (or types the roll number of a card that cannot be scanned); the answer is read from `card_versions` in one indexed query (`card_versions_roll_idx` for the roll-number mode), so it is as current as the last `card.invalidated` the read model has seen and it works while every other service is down. Marking the candidate present is a separate, existing call (`POST attendance` in scanning), made with the device time of the scan, so a desk that was offline can send its scans hours later and the latest device time still wins (scenario 15).

Privacy decision (invariant 10): the answer carries a decision, a sentence, the shift and the card's centre, and a roll number and seat **only for a card of the caller's own centre**; for another centre's card it names that centre, as the printed card in the invigilator's hand does, and nothing about its holder. No name, photo, date of birth, phone, e-mail or accommodations are ever loaded by the query. In roll-number mode an unknown roll number, a card that is no longer valid and a roll number seated elsewhere get one identical answer, so the endpoint cannot be used to find out who is where. A forged or tampered token never reaches the database. The decision is checked by a property test over random cards and desks (`tests/unit/lookup-checkin.test.ts`): it admits exactly when the card is valid, for this centre and for the chosen shift, and no answer ever contains a field outside the allow-list.

## 3. Events and jobs

- **Consumes** (v1 unless noted; prefetch 4/4/8): `q.lookup.cards`: `card.queued`, `card.issued` v1 (upcast) + v2, `card.invalidated`, `cards.run_progress`, `cards.run_completed`, `centre.upserted`. `q.lookup.results`: `exam.created`, `application.completed`, `result.revision_staged`, `result.rows`, `result.published`, `result.revision_withdrawn`. `q.lookup.timeline`: 18 bindings, see [events](../events.md).
- **Emits** `lookup.revision_ready` v1 `{revision,count,digest}` via the outbox: once per revision, never during replay. No jobs.
- **Retry:** kernel tiers 1/5/20/60/300 s, 8 attempts, then DLQ; `PermanentError`, schema failure, unknown event or version go straight there. Lookup raises `PermanentError` for contradictions it cannot merge: unparseable timestamp, two tokens for one card version, a header against the sealed one, surplus rows after READY.
- **Twice:** inbox no-op; handlers are idempotent anyway. **Out of order:** reducers commute: earliest issue wins; invalidation keeps earliest time and strongest reason; rows or withdrawal before the header fill a placeholder revision; WITHDRAWN absorbs. **Old version:** any newer card version, even a tombstone, supersedes it (stored, never VALID).

## 4. Data and DB-enforced invariants

[`schema.ts`](../../services/lookup/schema.ts), [`0001_invariants.sql`](../../services/lookup/drizzle/0001_invariants.sql), [`0002_result_stats.sql`](../../services/lookup/drizzle/0002_result_stats.sql).

| Table | The database refuses |
|---|---|
| `card_versions` | writing `status` (generated); two VALID per candidate (partial unique index); an old version VALID beside a newer one (deferred trigger, re-reads the row at commit); un-invalidating, downgrading WITHDRAWN, re-pointing a token |
| `result_revisions` | READY unless `received = count` and `publish_at` set; restoring WITHDRAWN; READY→STAGING; changing `publish_at`, `count`, `digest` (row triggers maintain `received`) |
| `result_rows`, `result_revision_stats` | duplicate (exam, revision, roll); orphan rows; stats for a non-READY revision |
| `cards_current`, `candidates`, `timeline` | ISSUED without token or version, QUEUED with a version; duplicate roll number; duplicate (exam, source, candidate, kind) |
| kernel `inbox` | a second effect of the same (consumer, message id) |

## 5. Failure behaviour

| Situation | Behaviour |
|---|---|
| worker killed | after commit: redelivery is an inbox no-op; before: rollback, redelivery. Live test: SIGKILL after 25 messages, restart: 20,000-candidate exam ended with an uncrashed twin's checksum, `lookup.revision_ready` once |
| state change vs event | `lookup.revision_ready` is an outbox row committed with the READY flip, so no crash can split them; the relay publishes at least once, consumers dedupe by id |
| Redis down | `RedisGuard` (250 ms timeout, 3 s breaker) falls through to Postgres; limiters go per-process; the exam clock keeps its last offset (kernel `RedisClock`, polled every 250 ms) |
| Postgres down | gate list stale ≤ 10 min (unit-tested); cached lookups should keep serving, misses 5xx (not killed live) |
| rebuild | ledger down: 503 before deleting anything; mid-replay failure rolls back; exclusive per-exam lock: live handlers wait, readers keep serving |
| overload | prefetch caps, 30-connection pool, single-flight per roll, cold reads batched up to 64 rolls for the same visible revision set, per-IP and failed-proof limits (10 failures lock a roll) |

## 6. Invariant checks

Inv. numbers per the console's [`invariants-map.ts`](../../web/src/pages/console/control/invariants-map.ts) (LOOK-8 not listed there; falls under 8 by prefix). Tests: [`tests/**/lookup-*`](../../tests).

| Check | Inv. | Proof |
|---|---|---|
| LOOK-1 nothing served or cached early | 6 | unit `gate`; `gate-http` "before the minute: 425…" |
| LOOK-3, 6 READY ⇒ `received = count` = stored rows | 6 | unit `results`; `results-db` "too few rows never makes a revision READY" |
| LOOK-2, 7 one VALID card, the newest; `cards_current` agrees | 8 | unit `cards`; `cards-db` "never two VALID versions"; property test |
| LOOK-4 replaced or withdrawn token never VALID | 8 | property test; `api-http` "stale write after update" |
| LOOK-5 no WITHDRAWN revision visible | 8 | unit `gate`; `gate-http`, `results-db` |
| LOOK-8 stats = recomputation (stats are derived, outside the checksum) | derived | `gate-http`, `rebuild` |

Inv. 7 (numbered corrections: `gate-http`, `rebuild`) and 10 (identical 404s, masked names, DOB only as HMAC) are served but have no LOOK check.

[Property test](../../tests/property/lookup-cards.test.ts) (fast-check): ≤16 ops (issue, reissue, photo change, withdraw, queue) over 1–4 candidates form a causal history, then are duplicated and shuffled (seeded `Rng`). 500 runs × 3 pure properties; 25 DB-backed runs with concurrent handlers; all 120 orderings of a 5-event history. **No mutation testing was run**; instead DB tests attack each trigger, CHECK and index with direct SQL, and caught a stale-row bug in the commit-time trigger and a global token key that broke cross-exam reuse.

## 7. Measured numbers

[`devtools/bench.ts`](../../services/lookup/devtools/bench.ts): closed loop, keep-alive, random `X-Forwarded-For`; 20,000-candidate exam, one process, 10-core macOS laptop also running Postgres, Redis, RabbitMQ (Docker) and the client; load average 12–20 from other work, so noisy.

- `POST results/lookup`, all cache hits: 3.8–4.1k/s at load ≈15 (one process ≈1.1 core), 1.7–2.0k/s at ≈20. Mixed hit and miss: 2.4–3.2k/s.
- `GET results/status`: 6.5–7.4k/s. `results/stats`: 5.2k/s.
- Not measured: projection, READY-time stats or rebuild at 9 lakh rows; timeline growth; several replicas; the burst at the announced minute.

## 8. Operations

Env: kernel `ROLE` (`api|worker|all`, default `all`), `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `JWT_SECRET`, `SERVICE_TOKEN`, `CHAOS_ENABLED`; lookup `QR_SECRET` (equal to admitcards'), `SERVICE_URL_LEDGER`, `PG_POOL_MAX` 30, `LOOKUP_GATE_TTL_MS` 500, `LOOKUP_LRU_MAX` 50000, `LOOKUP_LRU_TTL_MS` 5000, `LOOKUP_RATE_IP_PER_MIN` 6000, `LOOKUP_RATE_FAIL_LIMIT` 10, `LOOKUP_RATE_FAIL_WINDOW_SEC` 300, `LOOKUP_REBUILD_PAGE` 1000.

Scaling: N replicas of `ROLE=all` are safe by design (tests run parallel handlers against one database, not several processes): HTTP is stateless apart from TTL caches; writes are guarded by the inbox, per-exam advisory locks (card handlers), the conditional READY UPDATE and Redis-held limiter counters.

At scale: 20 lakh lookups/hour is 556 req/s on average, below one process's rate on a quiet machine (section 7). On the shared laptop under load average 24–36 one process met p99 ≤ 1 s up to 200–600 req/s, limited by the round trips of Redis and Postgres, not by its own CPU (0.2–0.4 cores): method, numbers and extrapolation in [the load test](../loadtest.md). Expected to break first (reasoned, not measured): ingesting 9 lakh `result.rows`, the READY-time stats query, rebuild, the burst at the minute. Lookup sends no notifications.

Watch: `ph_messages_total{queue,outcome}`, `ph_http_request_seconds{route,status}`, `ph_outbox_published_total`; depth and DLQ of `q.lookup.*`; `readmodel/status` (`received < count` after the minute); failing invariants; 425/429/5xx rates.

## 9. Known limits and next steps

- Rebuild is one long transaction under an exclusive lock, unmeasured at scale, and needs a complete ledger. Next: chunked or shadow-table rebuild.
- Consumers also run on API replicas and share the 30-connection pool. Next: consumers on `worker` only.
- Checksum excludes `candidates` and `timeline`.
- Stats assume scoring used population sd over the same rows; otherwise `result.revision_staged` must carry the normalisation run's figures.
- Kernel `/readyz` pings Redis, so a Redis outage would mark replicas not ready though lookup can serve from Postgres (from code, untested).
