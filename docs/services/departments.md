# departments

Port 8112 · [`services/departments`](../../services/departments) · simulator [`simulators/department-endpoint`](../../simulators/department-endpoint) (8205) · terms: [dev-guide](../dev-guide.md), [events](../events.md)

## 1. Purpose and boundary

**Owns:** the signed, gap-free per-department notification feed built from `selection.revised` (delivered at least once for 72 exam-hours, always pullable), departments (webhook URL, HMAC secret), posts and vacancies (announced as `post.defined`), delivery state, the signing contract ([`signing.ts`](../../services/departments/signing.ts) is the verification document), demo generation (40 departments, 80 posts, 3,200 vacancies per 9 lakh applicants). **Never touches:** who is selected (`results` decides), candidate contacts or notifications, other databases. The simulator has no database or broker: state in memory, Redis only for the exam clock, its own signature verification.

## 2. API

`…` = `/api/v1/exams/:examId/departments`. A department token reaches only its own `deptId`; another's gives 404.

| Route — who | Behaviour | Idempotency / errors |
|---|---|---|
| `PUT …/:deptId` — admin, results_officer | Upsert; secret shown once on create; `post.defined` only for changed posts | repeat announces nothing; 409 `POST_OWNED_BY_OTHER_DEPARTMENT`; 400 `INVALID_WEBHOOK_URL` |
| `POST …/generate` — admin | Demo departments, vacancies sum exactly, deterministic per seed; returns new secrets | 403 if `DEMO_MODE` off; repeat announces nothing |
| `GET …` — results_officer, helpdesk | Departments and progress, never secrets | — |
| `PUT /api/v1/departments/me/webhook` — department | Own endpoint; waiting deliveries due now | 400 `INVALID_WEBHOOK_URL` |
| `POST …/:deptId/rotate-secret` — admin | New secret once; old one stops | 404 |
| `GET …/:deptId/selection` — department, admin, results_officer | Current list; `?revision=` older ones `valid:false` | 403 `NOT_PUBLISHED`; 404 |
| `GET …/:deptId/feed?afterSeq&limit` — department, admin | Pull API: `rawBody`, `timestamp`, `signature`, `headSeq`, `hasMore` | 404 |
| `GET …/:deptId/deliveries[?state]` — department, admin | Attempts, next attempt, last error | — |
| `POST …/:deptId/deliveries/retry-dead` — admin | Revive DEAD, fresh 72 h | repeat revives 0 |
| `GET /internal/exams/:examId/invariants` — service | DEPT-1..4 | — |

Simulator (public): `POST /hook/:deptId` verifies, records, replies; `PUT /_control`, `PUT /_control/dept/:deptId` set `down` (503), `failNext` (500 × n), `slowMs`, `badSignatureCheck` (401), `secrets` (per-department beats global); `GET /_received`, `/_stats` give ground truth (duplicates, signature failures, gaps, order); `POST /_reset`.

## 3. Events and jobs

Consumes `exam.created`, `selection.revised` (v1; `q.departments.inputs`, prefetch 10); emits `post.defined`, `ops.alert`. Retry waits 1 s, 5 s, 20 s, 60 s, 300 s; 8 attempts; then `<queue>.dlq`; unknown version is permanent. No job queue.

| `selection.revised` that is | Effect |
|---|---|
| Repeated (event id or revision) | No-op |
| Older than the newest in the feed | Skipped: the newer notice holds full lists |
| Inconsistent (digest ≠ lists) | Still queued; critical `DEPT_DIGEST_MISMATCH` |

Delivery loop (worker, Redis-exclusive, 1 s, exam clock): only each department's lowest PENDING seq; POST with `x-ph-event-id`, `x-ph-seq`, `x-ph-timestamp`, `x-ph-signature` = `v1=HMAC-SHA256(secret, timestamp.rawBody)`; only 2xx counts; 5 s timeout; redirects refused. Failure retries after 5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h (exam clock); DEAD 72 h after first due.

## 4. Data and DB-enforced invariants

| Mechanism | Makes impossible |
|---|---|
| `feed` trigger: INSERT only at seq = highest + 1, UPDATE/DELETE refused; unique (dept, revision), (dept, event id); seq issued under a `feed_seq` row lock | Gaps, repeats, rewritten history, a revision announced twice |
| Deferred constraint trigger (feed row needs delivery row); FK `deliveries → feed` | Notification without delivery state |
| `deliveries` trigger: DELIVERED terminal, attempts never decrease, no delete; CHECK DELIVERED ⇒ attempts ≥ 1, `delivered_at` | Delivered twice; delivered without an attempt |
| `posts` PK (exam, post), FK department, vacancies ≥ 0 | A post under two departments |

## 5. Failure behaviour

| Failure | Behaviour |
|---|---|
| Endpoint down | Retries on schedule, other departments unaffected; a day later it arrives; DEAD after 72 h, feed still pullable, admin revives |
| Crash after POST, before recording | Lease (30 s) expires; same event id re-sent; receiver dedupes; one delivery recorded |
| Two workers | `FOR UPDATE SKIP LOCKED`, lease, fencing token: only the lease holder records |
| Crash between state and event | Feed row, delivery row, inbox row commit together; `post.defined`, alerts via outbox |
| Slow, 401, redirect, no URL | Failures on the same schedule (`NO_WEBHOOK_URL`); setting the URL makes it due at once |
| Redis down | Loop pauses; pull feed works (clock offsets are cached) |

## 6. Invariant checks

| Check (assessment invariant) | Proof |
|---|---|
| DEPT-1 seq 1..n, one entry per revision (7) | [feed](../../tests/integration/departments-feed.test.ts) "assigns seq 1,2,3", concurrency, property |
| DEPT-2/3 delivery row; attempt and time (7) | feed "the database refuses" |
| DEPT-4 never DELIVERED twice (7) | [delivery](../../tests/integration/departments-delivery.test.ts) "exactly one delivery per event", "lease + fencing", "dies after the POST" |
| Down for a day, then delivered (7; scenario 14) | delivery "backs off 5 s, 30 s" |
| Replaced selection reads invalid (8) | [api](../../tests/integration/departments-api.test.ts) "403 NOT_PUBLISHED until" |
| Only own data (10) | api "another department gets 404" |
| Signatures: tamper, replay fail (7) | [signing](../../tests/unit/departments-signing.test.ts), [simulator](../../tests/unit/departments-simulator.test.ts), delivery "stale secret" |

Property (feed): 25 runs of 1–30 operations (3 departments, revision 1–8, duplicate flag) consumed concurrently; asserts contiguous seq, increasing revisions, newest never lost, DEPT-1..4. No mutation checks were run; the guard tests attack the triggers with raw SQL.

## 7. Measured numbers

Throwaway script: Apple M5, Postgres 16 in Docker, one Node 20 process, test database, simulator on loopback (no network latency), shared machine. 40 departments × 5 revisions: **569 notices/s** appended (200 notices, 16 concurrent consumers); a delivery tick of 40 POSTs took 62–165 ms; simulator recorded 200 of 200, no duplicates. Unmeasured: sustained load, remote endpoints, large bodies.

## 8. Operations

Env: kernel (`ROLE`, `PORT`, `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `SERVICE_TOKEN`); `DEMO_MODE` (default true; false disables `generate`, allows only public https webhooks). Timeout 5 s, lease 30 s, 200 per tick, 16 concurrent are constants in [`delivery.ts`](../../services/departments/delivery.ts).

Scale: `api` copies serve HTTP and consume; `worker` copies run delivery; N copies are safe (Redis lock, then lease and fencing). Notices scale with vacancies, not applicants: the demo's 3,200 vacancies (40 departments, 80 posts) make at most 40 notices per revision, and none of the 20 lakh lookups or 9 lakh notifications. First limit, from the code and unmeasured: order allows one notification per department per tick (≤ 1/s), and a tick waits for its slowest POST, so more than 16 slow endpoints due at once delay the rest by up to ⌈n/16⌉ × 5 s.

Watch: `ph_messages_total{queue,outcome}`, `q.departments.inputs.dlq`, `GET …/deliveries?state=DEAD`, the log line "department delivery is DEAD", `DEPT_DIGEST_MISMATCH`, simulator `/_stats`.

## 9. Known limits and next steps

- Secrets are stored in plaintext (HMAC needs them). URL checks are not DNS-rebinding safe.
- A late older revision is skipped and never enters the feed.
- No alert on DEAD or backlog age; no service metrics; simulator state is lost on restart.
- Next: DEAD/backlog alerts and metrics; per-department concurrency; envelope-encrypted secrets.
