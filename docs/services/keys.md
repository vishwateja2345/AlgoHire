# keys — answer keys and objections

Port 8107 · DB `keys` · roles `api|worker|all` · terms: [dev-guide](../dev-guide.md), [events](../events.md) · code: [`services/keys`](../../services/keys)

## 1. Purpose and boundary

| Owns | Never touches |
|---|---|
| Key versions: immutable snapshot of **all shifts**, changes, reason, finalisation | Marks, scores, normalisation (scoring copies keys from `key.version_published`) |
| Objections: batches, fee amount, one decision each | Money: payments opens the fee obligation on `objection.batch_submitted` and refunds on `objection.decided` (`refundPaise`) |
| Roll→shift copy from `seat.assigned` | Seats; other services' databases |

One version is one global set, published in one transaction ([solution D3, D4](../solution.md)).

## 2. API

Prefix `/api/v1/exams/:examId` · [routes.ts](../../services/keys/routes.ts). No `Idempotency-Key`; idempotency is by state and constraints.

| Route | Caller | Behaviour | Idempotency / errors |
|---|---|---|---|
| `POST /keys/versions/generate-demo` | admin | Seeded provisional v1 | 409 `KEY_EXISTS` |
| `POST /keys/versions` | key_expert | Publish n+1 (full set or point changes), event, and for REVISED the decisions: one tx | 409 `STALE_BASE`, `KEY_FINAL` (`force`); 422 `NO_EFFECTIVE_CHANGES`; 400 `INVALID_KEY`, `FULL_SET_REQUIRED`; racing publishers: one wins |
| `POST /keys/versions/:v/finalise` | key_expert | Latest only; decides leftover FILED objections | Idempotent, one `key.finalised`; 409 `NOT_LATEST_VERSION` |
| `GET /keys/versions`, `/:v`, `/:v/diff` | any role | Key, changes, diff (`createdBy` hidden from candidates) | 404 `NO_SUCH_VERSION` |
| `POST /objections` | candidate | Questions on the **seat's** shift (body `shift` ignored); returns batch to pay | Identical retry: 200 `replayed:true`; 422 `NO_SEAT_ASSIGNMENT`; 409 `NO_KEY_PUBLISHED`, `KEY_FINAL`, `OBJECTION_WINDOW_CLOSED`, `DUPLICATE_OBJECTION`; 400 `INVALID_OBJECTION` |
| `GET /objections/me` | candidate | Own objections, batches | — |
| `GET /objections`, `/objections/summary` | key_expert | Review list (keyset on `seq`), counts | — |
| `POST /objections/decide` | key_expert | Decide FILED ones against `keyVersion` (default latest) | No-op if none FILED |
| `GET /internal/exams/:examId/{invariants,keys/latest}` | service token | Self-check; latest/final (scoring cross-checks) | — |

## 3. Events and jobs

Consumed from `q.keys.inputs` (prefetch 20, all v1):

| Event | Effect | Twice / out of order / old |
|---|---|---|
| `exam.created` | Upsert fee, questions, shifts | Upsert; defaults until it arrives |
| `seat.assigned` | Upsert roll→(candidate, shift) | Only a higher `assignmentVersion` applies |
| `payment.captured` (`OBJECTION_FEE`) | Batch PAID, objections FILED, `objection.filed`; decided at once if the key already moved on | Repeat: no-op. Wrong payer, short amount, unknown batch: not filed, `ops.alert` `OBJECTION_PAYMENT_MISMATCH` / `_UNKNOWN_BATCH` |

Emitted (v1, outbox, same tx as the state): `key.version_published` (full key), `key.finalised`, `objection.batch_submitted`, `objection.filed`, `objection.decided` (≤500 items/event), `ops.alert`.

Retry: tiers 1/5/20/60/300 s, 8 attempts, then `q.keys.inputs.dlq`; `PermanentError` goes straight there ([events §1](../events.md)). No job queues. Loop `objection-sweeper` (15 s, exclusive) decides FILED objections stranded behind a newer or final version.

## 4. Data and DB-enforced invariants

[schema.ts](../../services/keys/schema.ts), [0001_guards.sql](../../services/keys/drizzle/0001_guards.sql)

| Rule | Mechanism |
|---|---|
| Versions 1, 2, 3… without gaps | PK `(exam, version)`; CHECK + self-FK: `based_on` = version−1 |
| Version = shifts × questions entries, each shift 1..N | Deferred constraint trigger `key_versions_complete` (at COMMIT) |
| Published key never changes | `key_versions_guard` (only a permanent `finalised_at`); append-only `key_entries`, `key_changes` |
| One objection per candidate and question | UNIQUE `(exam, candidate, shift, q)` |
| Decided once, never deleted | `objections_guard`: AWAITING_PAYMENT→FILED→UPHELD/REJECTED, decided rows frozen; CHECK status ⇔ `decided_in_version` |
| Batch paid once | `objection_batches_guard`; CHECK paid ⇔ `paid_at` |
| Publish/decide never interleave with create/pay | Per-exam advisory lock: exclusive (publish, finalise, decide, sweeper), shared (create, file); per-candidate lock on create; SIGKILL releases it |

UPHELD ⇔ the contested entry differs between filed-against and deciding version.

## 5. Failure behaviour

| Situation | Behaviour |
|---|---|
| Crash between state and event | Impossible: the outbox row commits with the state. Kill mid-handler: rollback, redelivery. Crash after publishing: duplicate, absorbed by the inbox |
| Payment redelivered / two replicas | Conditional `UPDATE … WHERE status='AWAITING_PAYMENT'` moves the batch once |
| Two deciders | `FOR UPDATE`; events only for rows this call moved; trigger refuses a second decision |
| Payment during a publication | Shared vs exclusive lock: waits, then decided against the new key |
| Dependencies down; burst | Batch waits AWAITING_PAYMENT; events queue (keys calls no one); prefetch 20, decision events chunked at 500 |

## 6. Invariant checks

Assessment invariants 1, 5, 6, 10; scenario 9.

| ID | Inv. | Check | Proof (file › test) |
|---|---|---|---|
| KEYS-1 | 5, 6 | Contiguous versions; entries = shifts × questions | [`keys-versions`](../../tests/integration/keys-versions.test.ts) › "DATABASE refuses an incomplete version…", "concurrent publishers…", "KEYS-1 can fail"; [`keys-keysets`](../../tests/unit/keys-keysets.test.ts) |
| KEYS-2 | 1 | ≤1 decision per objection | [`keys-objections`](../../tests/integration/keys-objections.test.ts) › "decided EXACTLY ONCE", "12,000 objections…", "KEYS-2 and KEYS-3 can fail" |
| KEYS-3 | 1 | UPHELD ⇔ entry differs | same › "decision rule…", "AFTER the revised key", "finalising decides…" |
| KEYS-4 | 1 | Batch PAID ⇔ objections FILED; one `objection.filed` | same › "payment.captured files a batch exactly once…" |
| KEYS-5 | 1 | Batch amount = Σ fees | green at the end of "decided EXACTLY ONCE", "12,000…" |
| — | 10 | Own objections only | same › "HTTP: only experts decide and list…"; [`keys-http`](../../tests/integration/keys-http.test.ts) |

No fast-check test: races are forced with concurrent calls (publishers, identical requests, payment deliveries, deciders). "Can fail" tests disable a trigger or duplicate an outbox row and expect the check to go red (not for KEYS-4/5). No code-mutation check on keys.

## 7. Measured numbers

One REVISED publication deciding 12,000 FILED objections (24 events): ≈1.9 s at host load ≈13; 6.8 s re-run for this document at load 28–31. Timed in `keys-objections` › "12,000 objections…" (rows bulk-inserted by SQL, then `publishVersion`).

Apple M5 (10 cores, 16 GiB); Postgres 16.16 in Docker (7.7 GiB VM) shared with other engineers' test databases; one Node 20 process, no broker, no HTTP. Load moved the result 3.5×: read seconds, not a rate. Not measured: `POST /objections`, key `GET`s, payment-event throughput.

## 8. Operations

Env: `PORT` (8107), `ROLE` (`all`), `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `SERVICE_TOKEN`, `JWT_SECRET`, `PG_POOL_MAX` (12); none keys-specific.

- **Scale:** N copies of any role are safe: every role consumes `q.keys.inputs`, the sweeper takes a Redis lock, every effect is a constraint, conditional update or advisory lock (§4–5).
- **At scale:** off the 20 lakh lookup and 9 lakh notification paths. First strain: uncached key `GET`s (450 rows each; 9 lakh candidates need the provisional key; versions are immutable, so caching is safe, not done); then the exclusive exam lock held while a publication decides all FILED objections (12,000: 1.9–6.8 s).
- **Watch:** `ph_messages_total{queue="q.keys.inputs"}` retry/dead, `q.keys.inputs.dlq` depth, `ph_outbox_published_total` stalling, `ops.alert` `OBJECTION_PAYMENT_*`, log "sweeper decided objections that were still FILED" (upstream bug), KEYS-1..5. No keys-specific metrics.

## 9. Known limits and next steps

- Unpaid batch blocks re-objecting its questions; no expiry.
- `seat.released`/withdrawals not consumed: a candidate keeps the last known shift.
- UPHELD means "entry changed"; `claimed` is never compared.
- Decisions run in the publishing transaction; tested to 12,000.
- KEYS-2/4 outbox checks see only unpruned rows (24 h).
- Next: batch expiry, version caching, load-test `POST /objections`.
