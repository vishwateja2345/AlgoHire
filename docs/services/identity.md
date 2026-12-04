# identity (port 8101)

Login accounts, password hashing and token minting. Terms: [dev-guide](../dev-guide.md), [events](../events.md). Code: [services/identity](../../services/identity).

## 1. Purpose and boundary

**Owns:** table `users`, scrypt hashing ([passwords.ts](../../services/identity/passwords.ts)), JWT minting (kernel `signToken`, HS256), demo accounts ([accounts.ts](../../services/identity/accounts.ts)). A candidate's `users.id` is the `candidateId` every other service sees as JWT `sub`.
**Never touches:** exams, applications, payments or any other database. It consumes and emits no events.

## 2. API

| Route — who | Behaviour | Errors / idempotency |
|---|---|---|
| `POST /api/v1/auth/register` — public | Candidate account + token (201) | 409 `EMAIL_TAKEN` (case-insensitive); 429 `RATE_LIMITED` + `Retry-After`; 503 `BUSY` |
| `POST /api/v1/auth/login` — public | Token + user | One 401 for unknown e-mail and wrong password (unknown e-mail still pays one hash); 429; 503 |
| `GET /api/v1/auth/me` — any | Account behind the token; token claims if there is no row (minted, service) | 401 |
| `POST /api/v1/auth/users` — admin | Account of any role; department/hub/centre need `deptId`/`hubId`/`centreId` | 409; 400 `VALIDATION` |
| `POST /api/v1/auth/mint` — admin, `DEMO_MODE` | Token without password; or `{candidateIds ≤ 5000}` → `{tokens}`; `ttlSec` 1 s–30 d; scope claims not enforced | 404 `DEMO_DISABLED` |
| `GET /api/v1/auth/demo-accounts` — public, `DEMO_MODE` | The 13 seeded logins (bare array) | 404 `DEMO_DISABLED` |
| `GET /internal/exams/:examId/invariants` — service | IDEN-1..3 | — |

Rate limit: Redis fixed window per IP + e-mail (login 10, register 5 per 60 s). Token lifetime 12 h by default. `req.ip` is the left-most `X-Forwarded-For` (kernel `trust proxy`).

## 3. Events and jobs

None consumed, none emitted, no queues, no jobs. (`outbox`/`inbox` exist because the kernel schema is shared; nothing writes to them.) A repeated registration is a 409, never a second account.

## 4. Data and DB-enforced invariants

`users(id uuid pk, email, phone, password_hash, role, display_name, dept_id, hub_id, centre_id, created_at)` — [schema.ts](../../services/identity/schema.ts).

| Rule | Mechanism |
|---|---|
| One account per address | `users_email_uq` UNIQUE + `users_email_lower` CHECK (stored lower-cased); register uses `ON CONFLICT (email) DO NOTHING` |
| Known roles only | `users_role_valid` CHECK |
| Scope claim present | `users_scope_claims` CHECK (department→`dept_id`, hub→`hub_id`, centre→`centre_id`) |
| No clear-text password | `users_password_is_scrypt` CHECK; format `scrypt$N$r$p$salt$hash`, N=2^14, r=8, p=1, random 16-byte salt, constant-time compare; verification refuses N>2^17 or non-powers of two |

Demo account ids are `uuidv5` of the e-mail, so they are the same on every boot.

## 5. Failure behaviour

| Situation | Behaviour |
|---|---|
| SIGKILL / restart | Stateless. Every write is one statement. Demo seeding is a per-row upsert by e-mail: first attempt awaited at boot, then up to 8 attempts in total (delay 2 s × attempt) without blocking boot |
| Replicas booting together | Upserts arbitrated by the unique e-mail (test: three parallel seeds → 13 rows) |
| Redis down | Limiter fails open after 750 ms and logs; logins keep working, throttling is lost |
| Hash CPU saturated | `Gate`: 3 concurrent scrypt, 256 queued, the rest 503 `BUSY` (`Retry-After: 2`); keeps the libuv pool free for DNS/fs |
| Postgres down | 5xx; tokens already issued still verify elsewhere (only the secret is needed) |
| Broker down | No effect after boot; the kernel waits for it at boot |

## 6. Invariant checks

| Check | Meaning | Assessment invariant | Proof |
|---|---|---|---|
| IDEN-1 | E-mails unique, lower-cased | None owned | `identity-auth` › "answers 409 EMAIL_TAKEN…", "20 simultaneous registrations of one address create exactly one account", "the database refuses what the application would never write" |
| IDEN-2 | Scope claims present | None owned | same raw-SQL test; "admin creates accounts of any role…" |
| IDEN-3 | Only scrypt hashes | None owned | same raw-SQL test; `identity-passwords` unit (11 tests: salts, tampering, hostile cost, `Gate`) |

Invariant 10 (nobody sees another candidate's data) relies on `sub` being the candidate id: "creates a candidate account and signs the caller in: sub is the candidate id". Enforcement is in the services that read `sub`. All files are in [tests/integration/identity-auth.test.ts](../../tests/integration/identity-auth.test.ts) (22 tests) and [tests/unit/identity-passwords.test.ts](../../tests/unit/identity-passwords.test.ts). No property test and no mutation check exist for identity.

## 7. Measured numbers

Apple M5, 10 cores, macOS, load average ≈19 (other builders running tests). Scratch script, not kept in the repo.

| Measurement | Result |
|---|---|
| scrypt verify, sequential, 20 runs | median 56.9 ms (52.8–68.0) |
| 60 concurrent verifies through `Gate(3)` | 1.33 s ≈ 45 per second per process |
| 5,000 × `signToken` (bulk mint CPU) | 3.67 s here; the 5,000-id HTTP mint test took ≈2.5 s earlier at lower load |

Not measured: HTTP login throughput, multiple replicas, limiter under traffic.

## 8. Operations

| Variable | Default |
|---|---|
| `PORT`, `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (identical in every service), `SERVICE_TOKEN`, `PG_POOL_MAX` | 8101, local stack, —, —, —, 12 |
| `DEMO_MODE` | `true` (kernel default); seeds demo accounts, enables mint and demo-accounts |
| `AUTH_LOGIN_RATE_LIMIT` / `AUTH_REGISTER_RATE_LIMIT` / `AUTH_RATE_WINDOW_SEC` | 10 / 5 / 60 |
| `AUTH_HASH_CONCURRENCY` / `AUTH_HASH_QUEUE` | 3 / 256 |

**Scaling:** run N identical copies (`ROLE=api` or `all`; `worker` serves nothing). State is Postgres plus Redis counters, so copies share nothing in memory; hashing capacity grows with copies (≈45 verifies/s each, measured above).
**At assessment scale** (arithmetic from the measurement, not a load test): 9 lakh admit-card downloads in 48 h are at most about 5 logins/s on average (one login per download), well inside one process; a burst of thousands per second would hit 429/503 first. No service calls identity: result lookups (roll number + DOB) and notifications never touch it.
**Watch:** `ph_http_request_seconds{route="/api/v1/auth/login",status}` for 401/429/503 rates; the log line "rate limiter unavailable; failing open"; `/readyz`.

## 9. Known limits and next

- The rate-limit key trusts the left-most `X-Forwarded-For`: a client that can forge it dodges the per-IP+e-mail limit. Next: per-e-mail ceiling or a gateway-set client IP.
- No password reset, change, e-mail verification, lockout or token revocation (tokens live until they expire).
- `DEMO_MODE` defaults to true and publishes passwords; set it to `false` outside demos.
- `mint` does not validate scope claims; the receiving service rejects a token without them.
- `register` reveals which e-mails exist (409, as specified).
