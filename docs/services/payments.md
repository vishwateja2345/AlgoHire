# payments + payment-gateway simulator (ports 8103, 8201)

Fees, waivers, refunds, money ledger; plus the fake bank it calls. Terms: [dev-guide](../dev-guide.md), [events](../events.md). Code: [services/payments](../../services/payments), [simulators/payment-gateway](../../simulators/payment-gateway).

## 1. Purpose and boundary

**Owns:** DB `payments` ([schema.ts](../../services/payments/schema.ts)): `fee_policy` (versioned), `obligations`, `intents` (attempts), append-only `ledger_entries`, `refund_requests`, `gateway_callbacks`. The simulator owns the "bank" (orders, captures, refunds, callbacks), in Redis.
**Never touches:** applications, objection decisions, notifications, other databases.
**Rule:** callback = trigger, gateway status query = authority, timeout = *unknown*, never *failed*.

## 2. API

`P` = `/api/v1/exams/:examId/payments`; `admin`/`service` pass every role check.

| Route | Who | Behaviour · codes |
|---|---|---|
| POST `P/fee`, `P/objection-fee {batchId}` | candidate | `Idempotency-Key` required (400); same key replays the stored answer. 201 new · 200 existing/settled · 202 gateway unknown · 404 `NO_OBLIGATION` · 502 `GATEWAY_REJECTED`. |
| GET `P/me`, `P/intents/:id` | candidate (own, else 404), finance | Candidates see no gateway refs. |
| GET, POST `P/policy` | read: candidate, finance, helpdesk; POST: finance | New immutable version. |
| GET `P/ledger`, `P/summary`, `P/refunds`, `P/disputes`; POST `P/reconcile` | finance | Reconcile: 202, forces a sweep batch. |
| POST `P/disputes/:intentId/resolve {CAPTURE\|FAIL}` | finance | 409 `NOT_DISPUTED`/`NOT_CONFIRMED`, 503 `GATEWAY_UNAVAILABLE`. |
| POST `/api/v1/webhooks/payment-gateway` | public, HMAC | 401 bad signature · 400 unreadable · else 200 `{received, duplicate}`. |
| GET `/internal/exams/:examId/invariants` | service | `PAY-1…5`. |

**Simulator** (:8201, no auth): `/v1/orders` (+ `/pay`, `/expire`, `/refunds`), `/checkout/:id`, `/_control` (14 fault switches), `/_reset`, `/_stats` (ground truth).

## 3. Events and jobs

| | Message (v1) | Notes |
|---|---|---|
| in | `exam.created`, `application.submitted`, `objection.batch_submitted`, `objection.decided` | `q.payments.inputs`, prefetch 20, inbox |
| in | `jobs.payments.verify`, `jobs.payments.refund` | prefetch 10, no inbox (idempotent) |
| out | `payment.captured\|waived\|failed\|refunded\|disputed`, `ops.alert` | outbox, same transaction as the state change |

* **Retry:** kernel tiers 1/5/20/60/300 s, 8 attempts, then `<queue>.dlq`; invalid payload or unsupported version: DLQ at once.
* **Twice:** inbox no-op; job ids uuidv5 per exam; callbacks keyed by `eventId` (webhook › "twenty simultaneous deliveries": one row, one job).
* **Out of order:** `application.submitted` before `exam.created` retries; `objection.decided` before the capture waits for the CHARGE; late FAILED after CAPTURED is ignored.
* **Gateway unknown:** reconcile loop (exam clock), not the broker: verify back-off 5 s→30 min, refund 5→120 s; refund rejected 12× → `REJECTED` + critical alert.

## 4. Data and DB-enforced invariants

Migrations [0000](../../services/payments/drizzle/0000_init.sql), [0001](../../services/payments/drizzle/0001_guards.sql). Slot lock: `FOR UPDATE` on the obligation row before any intent transition.

| Mechanism | Makes impossible |
|---|---|
| Partial unique `intents_one_live_per_slot` (live = CREATED, PENDING, CAPTURED, WAIVED, DISPUTED); unique order id | two live payments per fee; one order, two intents |
| Unique ledger `ref` (`charge:<intentId>`, per `refundRef`) and `event_id`; sign CHECK | second CHARGE/REFUND |
| Triggers: no ledger UPDATE/DELETE/TRUNCATE, no deletes of intents/obligations/refunds, immutable `fee_policy` | rewriting money history |
| `intents_guard`: legal transitions only (= TS `LEGAL_TRANSITIONS`, 56 pairs tested); identity, amount, order, capture immutable | CAPTURED reverting |
| Deferred triggers: CAPTURED/DUPLICATE ⇔ one CHARGE of that amount; WAIVED ⇔ one WAIVER; PROCESSED refund ⇔ one REFUND | state without ledger, or reverse |
| `ledger_refund_within_charge`; PK `refund_ref`; PK callback `event_id` | refund > charge; second refund; callback stored twice |

## 5. Failure behaviour

| Situation | Behaviour |
|---|---|
| Crash between state and event | Impossible: state, ledger, outbox commit together (crash after publish only duplicates). Failpoints after UPDATE / ledger insert (capture, refund) roll back; retry completes once. |
| Worker killed | Claim lease (30 s, exam clock) expires; reconcile loop (3 s, Redis-lock holder) re-queues. Live SIGKILL + restart: one capture, one event. |
| Gateway slow/down (4 s timeout, 408/429/5xx, open breaker) | 202 to candidate; intent PENDING; refund retried under the same `refundRef`. Never FAILED. |
| Callback lost / an hour late | Sweep verifies intents ≥20 s old; late duplicate changes nothing. |
| Callback ≠ query, wrong amount, success claim on unknown order | DISPUTED + critical `ops.alert`; only finance resolves. |
| Paid twice | DUPLICATE: CHARGE + automatic refund `dup:<intentId>`, no `payment.captured`. |
| Back-pressure | Prefetch 20/10; sweep ≤1,000 rows × 5 rounds per tick (`SKIP LOCKED`). |

## 6. Invariant checks

All five decompose assessment **invariant 1** (fee charged once; upheld objection refunded once). Invariant 10: foreign payments are 404 (scenario1 "other people's payments"). Tests `tests/*/payments-*`: unit 26, property 22, integration 101 (26 simulator, `gateway-sim-api`).

| Check | Meaning | Proof (file › test) |
|---|---|---|
| PAY-1 | net fee ≤ obligation; ≤1 non-duplicate CHARGE | scenario1 › "twenty concurrent POST"; db-guards › "twenty concurrent attempts"; gateway-faults › "the user pays twice" |
| PAY-2 | one REFUND line + one `payment.refunded` per ref; refund ≤ charge | refunds › "EXACTLY once", "dying between"; consumers-mq › "x10"; db-statemachine › refund property |
| PAY-3 | CHARGE ⇔ CAPTURED/DUPLICATE | unit domain › "can never be left"; db-guards › "a capture cannot commit without its CHARGE line"; refunds › "dying after the capture UPDATE" |
| PAY-4 | ≤1 `payment.captured` per intent | scenario1 › "exactly one CHARGE"; db-statemachine › "twelve verifications" |
| PAY-5 | one live intent per slot; waivers = ledger | db-guards › "two live intents"; scenario1 › "BPL claim is waived exactly once" |

**Property** ([pure](../../tests/property/payments-statemachine.test.ts), [PostgreSQL](../../tests/property/payments-db-statemachine.test.ts)): fast-check weighted action sequences (initiate ok/timeout/fail, pay twice, expire, callbacks ± duplicate, verify, sweep, refund modes) against a reference model; coverage asserted (of 400: >40 captures, >10 refunded duplicates, >3 disputes); DB: 60 sequential, 40 concurrent, 45 refund runs with crash failpoints.
**Mutation checks:** skipping duplicate refunds, or trusting the callback, is caught; hand-built double-charge, double-event, two-live-intent, over-refund snapshots are flagged.

## 7. Measured numbers

*How:* ad-hoc script (not kept) over [payments-harness.ts](../../tests/integration/payments-harness.ts): real routes, consumers, simulator, Postgres 16, Redis 7.4; no RabbitMQ; fake exam clock; client, simulator, service on one Node 20 loop. Apple M5, 16 GB, **shared, load average 22–31**. 400 candidates, 16 in flight, 3 runs (min–max).

| Step | Result |
|---|---|
| `application.submitted` | 27–206/s serial; 332–904/s concurrent |
| `POST /fee` incl. gateway call | 109–194/s; p50 79–138 ms; p99 124–265 ms |
| Webhook distinct / repeated | 512–618/s / 376–571/s |
| Paid → captured (callback, verify, settle) | 73–190/s |
| Sweep recovers 400 lost callbacks; 400 refunds | 90–167/s; 124–135/s |
| Invariants endpoint, 1,200 intents | 66–150 ms |

Each run: 1,200 captures, 400 refunds, one event each, PAY-1…5 green. A separate run at load ~30 with the harness' 600 ms gateway timeout turned 7 of 400 creations into 202s; invariants stayed green. Live (real processes, RabbitMQ): Scenario 1 `POST /fee` → 202 after 4.02 s. **Not measured:** 9 lakh rows, replicas, RabbitMQ throughput, real gateway.

## 8. Operations

Env: `DATABASE_URL`, `AMQP_URL`, `REDIS_URL`, `ROLE`, `WEBHOOK_SECRET` (shared with simulator), `SERVICE_URL_PAYMENT_GATEWAY`, `PAYMENTS_WEBHOOK_URL`, `PAYMENTS_SWEEP_BATCH` (1000); simulator `PAYMENT_GATEWAY_PUBLIC_URL`.
**Scale:** N copies of any role (compose: `payments` = all, `payments-worker`; each runs consumers, reconcile loop, relay). Safe: slot row lock, conditional UPDATEs, unique refs, `SKIP LOCKED` leases, Redis-locked loop, advisory-lock relay leader, atomic Lua claims (simulator).
**At scale:** lookups and notifications are other services' load; payments sees fees and objections. Arithmetic from §7, not measured: 9 lakh `application.submitted` ≈ 17–45 min, 9 lakh fee creations ≈ 77–138 min per harness process: add replicas. Likely first limits: Postgres writes, the one outbox relay per database, gateway calls (≥2 per payment, no client-side limit), recovery sweep (≤5,000 rows per tick per exam).
**Watch:** `ph_payments_disputes_total` (any increase), `ph_payments_gateway_unknown_total`, `ph_payments_failed_total`, `ph_messages_total{outcome="dead"}`, DLQ depth, critical `ops.alert`.

## 9. Known limits and next

* A second capture whose callback never arrives is undiscoverable (no list-by-receipt API): needs settlement-file reconciliation.
* Same-order double capture is DISPUTED only if seen before the first is recorded.
* Refund rejected 12× stays `REJECTED` (no retry endpoint); late waiver claim after a live payment is ignored; `refund_ref` is DB-wide, so objection ids must be globally unique.
* Webhook: no timestamp tolerance (late duplicates must pass); one shared secret.
* Simulator `/_stats` is O(orders); gateway not behind the edge.
* Next: RabbitMQ + replica load test, settlement reconciliation, refund retry endpoint.
