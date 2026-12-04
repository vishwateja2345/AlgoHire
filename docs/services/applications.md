# applications (port 8102)

Exams, applications, roll numbers, photos. Terms: [dev-guide](../dev-guide.md), [events](../events.md). Code: [services/applications](../../services/applications).

## 1. Purpose and boundary

**Owns:** `exams`, `applications`, the roll counter, the `completed_emitted` ledger, bucket `photos`; announces `exam.created` and `application.*`; turns payment facts into COMPLETE.
**Never touches:** money (only reacts to `payment.*`), seats, cards, scoring, results, other databases. `seed` (bypasses payment) and `export` are admin-only demo backdoors (`DEMO_MODE`).

## 2. API

Prefix `/api/v1/exams`; `A` = `/:examId/applications`. Admin and the service token also pass role lists (not `me`).

| Route — who | Behaviour | Idempotency / errors |
|---|---|---|
| `POST /` — admin; `GET /`, `/:examId` — public | Create exam (counter + `exam.created`, one transaction); read with window state | 409 `EXAM_EXISTS`; 404 |
| `GET`, `PUT A/me` — candidate | Draft shell (never creates a row); PUT merges, `null` clears | 409 `WINDOW_CLOSED`, `ALREADY_SUBMITTED`, `APPLICATION_WITHDRAWN` |
| `PUT`, `GET A/me/photo` — candidate | PNG/JPEG ≤ 1 MiB by magic bytes → new version; GET own photo | Same bytes: `unchanged:true`; 409 `EXAM_STARTED`; 503 `BUSY` |
| `POST A/me/submit` — candidate | Validate, roll number, `application.submitted` | Idempotent; 422 `PROFILE_INCOMPLETE`; 409 `WINDOW_CLOSED` |
| `POST A/me/withdraw` — candidate; `POST A/:candidateId/withdraw` — controller | WITHDRAWN + event | Idempotent; 422 `NOT_SUBMITTED` |
| `GET A/summary` — controller, helpdesk, results_officer; `GET A/lookup?rollNo=` — helpdesk | Counts; masked name, phone | 404 `ROLL_NO_NOT_FOUND` |
| `POST A/seed`, `GET A/export?cursor&limit≤5000` — admin, `DEMO_MODE` | 5,000-row seed chunks; keyset export | 404 `DEMO_DISABLED`; seed 409 `ROLL_RANGE_IN_USE`, `ROLL_GAP` |
| `GET /internal/exams/:examId/invariants` — service | APPS-0..5 | — |

## 3. Events and jobs

Consumes `q.applications.payments` (prefetch 20): `payment.captured` (EXAM_FEE only), `payment.waived`. Emits in the state change's transaction: `exam.created`, `application.submitted`, `application.completed` (≤ 500 candidates each), `application.photo_updated` (after submit), `application.withdrawn`. All v1 ([catalogue](../events.md#applicationcompleted)); no jobs.

- **Twice:** same id → inbox no-op; a re-emitted copy updates 0 rows of `… WHERE status='SUBMITTED'`; first settlement wins.
- **Early:** unknown/DRAFT application → `TransientError`, attempts 0–3 (1, 5, 20, 60 s), then `PermanentError` → `.dlq`. After withdrawal: fee recorded, stays WITHDRAWN.
- **Old / unknown version:** only v1 exists; the kernel upcasts older ones, dead-letters unknown ones at once. Other errors: 8 attempts, then DLQ (redrive via the gateway ops API).

## 4. Data and DB-enforced invariants

[schema.ts](../../services/applications/schema.ts), [0001_guards.sql](../../services/applications/drizzle/0001_guards.sql).

- **Roll numbers** unique and gap-free, `SG26` + 6-digit `roll_seq`: UNIQUE (exam_id, roll_no) and (exam_id, roll_seq), CHECK, immutable-once-assigned trigger; counter bumped inside the submit transaction; triggers forbid deleting applications and lowering the counter.
- **Status machine** (WITHDRAWN terminal), write-once timestamps, final `fee_status`, frozen profile, monotonic photo version: `applications_guard` trigger.
- **COMPLETE ⇒ fee settled; SUBMITTED ⇒ roll number, time, photo:** 12 CHECKs.
- **Announced once:** `completed_emitted` primary key + append-only trigger: a second insert aborts the transaction and its event.
- **Exams immutable:** trigger.

## 5. Failure behaviour

- **Crash between state and event:** impossible (one transaction; the relay publishes after commit).
- **Worker killed / redelivery:** inbox row and effect commit together; manual SIGKILL after commit → redelivery counted `duplicate`; real RabbitMQ: one message ×3 → one completion.
- **Object store fails:** PUT 500, nothing changes; the object is written before the row points at it, so a crash leaves only an overwritable orphan. `Bulkhead` (6 running, 200 queued, then 503) caps held DB connections.
- **Seed interrupted:** one transaction per 5,000 rows; a repeat finishes the job (failure injected at chunk 3).
- **RabbitMQ down:** writes commit, events wait in the outbox (by code, untested). **Postgres down:** 5xx; payment messages dead-letter after ≈ 16 min of retries.
- **Back-pressure:** prefetch 20; a seed chunk holds the counter lock ≈ 0.5 s.

## 6. Invariant checks

67 unit (plus 10 route-doc tests shared with identity), 109 integration (`tests/integration/applications-<name>.test.ts`), 1 property. None of the ten assessment invariants is owned here; each check names the one it supports, if any.

- **APPS-1** roll numbers unique, gap-free (none): `submit` › "hands out a gap-free sequence…", "gives a roll number back when the submit fails…".
- **APPS-2** COMPLETE ⇒ fee settled (supports 1; payments owns charge-once): `payments` › "the first settlement wins…".
- **APPS-3** announced once (supports 3, 9; scenario 1): `payments` › "50 racing deliveries for one candidate…"; `db-guards` › "announcing a candidate twice fails…".
- **APPS-4/5** submissions whole, guards installed: `db-guards` › "refuses every illegal transition…". The checks can fail: "a completion without a ledger row is detected…" (triggers off).
- **Events** (supports 8; scenario 5): `photos` › "a change after SUBMITTED emits…".
- **Access** (10): `exams-drafts` › "a candidate only ever sees their own…"; `payments` › "lookup by roll number is masked…".

**Property** ([test](../../tests/property/applications-state-machine.test.ts)): fast-check, 80 runs of 4–36 weighted actions from 11 kinds (drafts, photos, submit, pay/waive, redeliver, retry, withdraw, window close) on 4 candidates, against the real code and an executable model; rows, events (counts, order, photo versions), gap-free rolls and all APPS checks must match; 10 coverage counters must be > 0. **Mutation check** (one, manual): emitting `photo_updated` only for SUBMITTED failed the photo-event assertion; reverted.

## 7. Measured numbers

Apple M5 (10 cores), Postgres 16 in Docker Desktop, load average 12–23 (other builders); throwaway DB, no broker, in-memory object store; single runs.

- `seed` 900,000: 123 s ≈ 7.3k rows/s; 200k in 25k slices: 10.3–12.3k rows/s; 5,000-row chunk ≈ 506 ms.
- At 900,000: applications 642 MB, outbox 168 MB, ledger 173 MB; invariants 6.0 s; `export` 25–63 ms per page of 5,000.
- 600 concurrent submits, one exam, pool of 8: 3.57 s ≈ 168/s.

Caveats: a 50k seed under heavier load gave 4.9k rows/s; seed events never passed through RabbitMQ; no multi-replica, real-S3 or consumer-throughput run.

## 8. Operations

Env: `PORT` (8102), `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `S3_*`, `JWT_SECRET`, `SERVICE_TOKEN`, `ROLE`, `DEMO_MODE` (default true), `PG_POOL_MAX` (12), `OUTBOX_BATCH` (200), `PHOTO_UPLOAD_CONCURRENCY` (6), `PHOTO_UPLOAD_QUEUE` (200).

**Scaling:** N copies of `ROLE=api`. Safe: state is in Postgres/S3, writers serialise on row locks, a consumer's effect and inbox row commit together, one advisory-lock leader relays the outbox, exams are immutable.
**Breaks first** (arithmetic, not load-tested): one exam's submits serialise on one counter row (168/s measured on a busy laptop, ceiling unmeasured; 9 lakh ≈ 89 min at that rate); each photo PUT holds a DB connection during the S3 write. Result-day lookups and notifications never reach this service.
**Watch:** `ph_messages_total{queue="q.applications.payments",outcome=retry|dead}`, DLQ depth, `ph_outbox_published_total` flat while submits succeed, `/readyz` `relayLeader` false everywhere, 503 `BUSY`, invariants not ok.

## 9. Known limits and next

- Photos: magic bytes only, never decoded. `applicationOpensAt` informational; WITHDRAWN terminal; exams uneditable; PUT `me` last-write-wins per field.
- APPS-3 sees only outbox rows kept 24 h; APPS-5 checks triggers exist, not that they are enabled; superusers bypass them.
- `DEMO_MODE` defaults to true, so `export` gives admins every name and date of birth: set it false outside demos.
- `seed` is one ≈ 2-minute request at 900k; a payment > ≈ 90 s ahead of its submit dead-letters.
- Next: async seed job; photo decode/scan; unpublished-outbox gauge; batch numbering if submits must outpace one counter row.
