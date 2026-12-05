# ParikshaHub operations

## Demo deployment

The repository includes a single-VM Compose configuration. Caddy terminates HTTPS and routes requests to the gateway. PostgreSQL, Redis, RabbitMQ, SeaweedFS, simulators and service ports stay on the private network. The local Compose setup seeds synthetic applications. The production overlay disables demo accounts, test-clock changes and fault injection by default. The public deployment has yet to be verified. [Deployment guide](../deploy/README.md)

The control room opens on an overview: whether anything needs attention (each item names its next step), four figures (components running, work waiting, failed messages, integrity checks), the exam time, a chart of waiting work over the last 15 minutes and the process stage by stage. Components shows every service, worker and simulator with its state and copies running; where fault injection is enabled, an administrator can pause, resume, restart or crash-test one, each behind a confirmation that states the effect. Work queues shows what is waiting, in progress, retrying and failed, and an administrator can read and retry failed messages. Integrity checks reads evidence for the ten rules from the service databases. Diagnostics opens a trace by its reference, lists event versions and, where demo mode is on, offers the simulators. The activity list covers changes made by the current operator in this tab and examination.

Check `/healthz` for process liveness and `/readyz` for service dependencies. Review queue depth, redeliveries, dead letters and worker counts through the control room or RabbitMQ management interface. The gateway and services expose Prometheus metrics. Follow one operation through the ledger using its trace ID.

After restoring a PostgreSQL volume, reapply the service database isolation rules. The script checks database ownership and revokes default public access without changing rows or credentials.

```sh
docker compose exec -T postgres psql -X -U ph -d postgres -v ON_ERROR_STOP=1 < infra/postgres-permissions.sql
```

## Admit card release

If the QR scans but the card is not found, check the token against the public verifier and inspect the lookup service's card projection and signing configuration. For phone testing, use the HTTPS portal. A QR printed with a localhost link can still be read inside the deployed verifier or entered as a code. Browser camera access on a phone requires a secure origin.

- **Traffic.** 900,000 downloads in 48 hours average 5.2 downloads/s. If 10% arrive in five minutes, the download tier must handle 300/s. At 100 kB per PDF, that is about 30 MB/s before retries. The percentage and file size are planning assumptions.
- **Generation.** Generating 900,000 PDFs in six hours requires 42 completed PDFs/s. Measure the sustained render and write rate with scenario 4, then size `cards-worker` replicas to clear the backlog with headroom. Keep urgent reissues ahead of bulk work and check that their oldest queued job stays within the release target.
- **Measured locally.** One card worker (the `admitcards` process) issued 3,000 cards in 55 seconds, about 55 cards/s over the run, with three actual SIGKILL and restart cycles: the planner after its commit, a render chunk after its commit and before its acknowledgement, and a `kill -9` in the middle of a chunk. At tiny scale 1,200 cards took 39 to 78 seconds on three seeds (15 to 31 cards/s including the restarts). The scenario verified a sample of 200 to 400 PDFs against object storage and compared the issued event count with the full run. The rate moves with the load on the host, so one worker does not reliably meet the six-hour target of 42 cards/s: run more than one.
- **Likely limits.** PDF rendering consumes CPU and object writes compete with downloads. Watch the per-minute completion rate and SeaweedFS read/write latency as workers scale. Slow production can increase queue age even while the service reports healthy.
- **Recovery.** A killed worker leaves unacknowledged work for redelivery. Watch the durable card run’s planned, ready and failed counts. During reissue, verify the previous QR becomes invalid and the current version can download before closing the incident.

## Result day

Two million lookups in one hour average 556 requests/s. The release minute can exceed the hourly average. Stage the revision early enough to confirm that the lookup projection holds every row and the digest agrees with results. The lookup service serves the sealed revision from the announced minute and can continue serving when scoring is unavailable.

**Measured on a quiet machine (5 December), through the real publication pipeline and the real services.** One lookup process served 3,200 lookups/s on a 1,500-candidate exam with p99 3 ms and 4,800/s on a 20,000-candidate exam (every cold lookup a Redis miss read from Postgres) with p99 227 ms, no errors, using 0.8 of a core; a lookup costs 0.13 to 0.25 ms of CPU. Through one gateway process 2,400/s took p99 79 ms at 0.6 of a core. Twenty lakh lookups in the first hour is 556/s on average and about 3,300/s at a six-times surge, so one lookup process and one gateway carry the average and two of each the surge. Before the minute every answer was a bare 425, after it no answer was early, late or wrong in any run. The method, the table of every step, the one noisy step left in, what was not measured and the numbers from the starved machine are in [Load test](loadtest.md#44-the-same-test-on-a-quiet-machine-5-december-1410-to-1421). Planning nine lakh admit cards (253 s), allocating nine lakh applicants (1.5 s) and storing a nine-lakh merit list (14 s) are measured by opt-in tests, see [admit card release](#admit-card-release) and [Results staging](services/results.md#7-measured-numbers).

What follows was measured earlier, on the same laptop while it was starved by other work (load average 24 to 36 on 10 cores, the Docker VM's Redis answering a ping in seconds). It shows how the service degrades when its dependencies stall, which is worth knowing, and it is not what the service can do.

Existing service-level measurements used a 20,000-candidate fixture on a shared 10-core laptop with one lookup process. Cached requests reached 3,800–4,100 requests/s in lighter conditions and 1,700–2,000 requests/s under heavier host load. Mixed hits and misses reached 2,400–3,200 requests/s. These measurements cover the lookup process with seeded data. A separate 900,000-row results staging run took 176 seconds and peaked at 1.5 GB RSS with synthetic inputs and relay disabled; it was measured once, on a loaded machine, and only its store step is a kept, repeatable test (`RESULTS_SCALE=1`, 14 s on a quiet machine). [Lookup performance](services/lookup.md#7-measured-numbers), [Results staging measurements](services/results.md#7-measured-numbers)

To measure the gateway and lookup tier together, use a published exam and run the benchmark from an isolated local stack. The higher rate limits below allow a single benchmark client to generate load while the per-roll failure limit remains in effect.

```sh
RATE_LIMIT_PER_MIN=250000 LOOKUP_RATE_IP_PER_MIN=250000 \
  docker compose up -d gateway lookup
docker compose run --rm --build loadtest --exam <published-exam-id> --target gateway --phases ramp --rates 25,100,250,500 --seconds 8
```

The ramp issues requests at the specified arrival rates, measures latency from the scheduled send time, and reports completions, goodput, status codes, percentiles and CPU. The `pre` and `minute` phases move the fixture examination clock to test the publication gate. Run them only on a dedicated synthetic examination. Treat the first step with 429s, transport failures or p99 over 500 ms as a signal to inspect the bottleneck. Retain the default rate limits on shared deployments. The method (open loop, generator processes, `--replicas`, dependency round trips and CPU per request measured beside the load, the knee detector), the numbers measured with the final tool and the extrapolation to 20 lakh lookups in the first hour are in [Load test](loadtest.md); on the shared laptop the limit was the round trip of Redis and Postgres through the Docker VM, not the lookup process.

A local Compose run against a published 200-candidate exam used one gateway, one lookup process and a shared Docker Desktop VM. Each step lasted about three seconds after warm-up. All 1,973 measured requests returned 200. The gateway was near one CPU core at 50 and 150 clients while throughput grew only slightly. Latency exceeded 500 ms at the first step, so this run establishes the cost of the full gateway path under shared load. The target of 556 requests/s was outside the observed range.

| Concurrent clients | Successful lookups/s | p95 | p99 |
| --- | --- | --- | --- |
| 10 | 67 | 454 ms | 648 ms |
| 50 | 235 | 469 ms | 576 ms |
| 150 | 252 | 1,827 ms | 1,878 ms |

An initial scenario 12 run returned 28 HTTP 503s in 1,458 requests after lookup database connection timeouts. With batched cold reads and the cache recovery checks in place, the final run passed all 43 checks. The 1,339-request release burst returned zero 5xx responses. All 200 candidate results matched the oracle with scoring and results offline. The observed p99 was 12.7 s for direct crowd lookups and 5.4 s on the two paced gateway streams. Monitor connection acquisition and tail latency during a release rehearsal.

The lookup service now groups concurrent cold reads by exam and visible revision set. On a real PostgreSQL fixture, 150 concurrent candidate lookups plus an unknown roll were served with three indexed result queries. The regression check also exercised a wrong date of birth and confirmed that it returned no candidate result.

An eight-second open-loop run offered 556 lookups/s to the gateway on the same shared 10-core host. It completed 907 successful responses, or 113.4/s, with a p99 of 16.9 seconds and 341 timeouts. The generator and services contended for the same machine. That run failed the latency and completion targets because of the starved dependencies; the quiet-machine runs above did not. A dedicated host with a real network between the generator and the platform is still unmeasured.

The synthetic sheet-plan check generated 900,000 answer records in about 29 seconds. Splitting them into 120 hub jobs kept the largest JSON request to 1,594,227 bytes, below the simulator's 2 MiB limit. This check covers fixture generation and request sizing. Upload, OMR and scoring throughput require separate measurements.

## What scales, what breaks first

Every process is one image started with a different command, so any of them can be run in more copies (`docker compose up -d --scale cards-worker=3 cards-worker`) and each worker kind drains its own queue. The first limit is usually the database connection pool, then the object store, and the vendor limit last because it is a fixed 100 a second.

| Part | How it scales | What limits it first | What you see |
| --- | --- | --- | --- |
| Gateway, lookup | Stateless copies behind the load balancer; Redis in front of the read model | CPU of the proxy hop, then database connections on cold reads | Rising p99 and 503 answers with `Retry-After`; the lookup keeps serving the sealed result with scoring and results stopped (scenario 12) |
| Admit card workers | More `cards-worker` copies; urgent reissues use the priority queue | Object-store writes and database connections. Rendering itself costs about 4 to 5 ms of CPU a card | The durable run's ready count and the oldest queued job |
| Seat allocation | One run at a time per examination by design (determinism); a copy elsewhere takes over after a crash | Memory: 9 lakh applicants need a 2 GB heap, and a full run took 83 to 125 s | The run state; a killed run is re-run to an identical result |
| Scan intake and OMR | More `scan-worker` copies; uploads resume by offset | Hub network and database writes; decoding a clean sheet takes under a millisecond of CPU | Batch progress per hub, the review queue |
| Scoring and normalisation | Chunked jobs across `scoring-worker` copies; the normalisation run is exact integer arithmetic | The slowest chunk | Run progress; a crashed chunk is redelivered and scores are unique per sheet and key version |
| Result staging | One staging job per revision; the lookup acknowledges when every row has arrived | Memory and the batch size: 9 lakh rows took 176 s and 1.5 GB (one run on a loaded machine) | A revision is READY only when the row count and digest agree |
| Notifications | More `notify-worker` copies sharing Redis token buckets | The vendor: SMS is capped at 100 a second, so most of 9 lakh goes by WhatsApp | Per-channel queue age and receipt lag |
| PostgreSQL | One database and role per service; bigger instance, a pooler and read replicas for the lookup in production | Connection acquisition under concurrent bulk work | "busy" answers (503) instead of errors; nothing is lost because work waits in queues |
| RabbitMQ | Bulk work is batch shaped (about 2,000 messages, not 9 lakh), so depth stays small | Memory when a consumer is gone for hours; retry tiers and dead letters keep poison messages out of the way | Work queues tab: waiting, retrying, failed |
| Redis | Caches, the exam clock, rate buckets and trace spans; spans are bounded (below) | Memory (`maxmemory` is set with `volatile-lru`) | Evictions in `INFO` |

**How queues drain.** Each queue has a bounded prefetch, so a slow worker is never flooded; a failed message goes through delay tiers (1 s, 5 s, 20 s, 60 s, 300 s) and then to a dead-letter queue that an administrator can read and redrive once the cause is fixed. Urgent work uses a priority queue and overtakes bulk work. When a vendor or a downstream service slows down, messages wait in the broker instead of being dropped.

**How marks and money stay correct.** The checks live in the database, not only in code: unique references make a second charge, refund or score impossible, ledger rows are append-only, status moves only along legal transitions, and a result is visible only when the sealed revision is READY and the exam clock has reached its minute. The control room's integrity checks read the evidence for each of the ten rules from the service databases.

## Monitoring, tracing and restarts

Every service answers `/healthz` and `/readyz` and exposes Prometheus metrics at `/metrics`. Alert on: queue depth that does not fall, any message in a dead-letter queue, the oldest urgent card job, p99 and 5xx on public lookups, vendor rejection and receipt lag, an outbox with rows older than two minutes, and a failed integrity check.

Tracing is bounded so that it never costs more than the work it describes. One trace id follows a request, job or event through every service. Whether a trace is kept is decided from the id itself, so every service keeps or drops the same traces and a kept trace is whole. Faults and signed-in changes are always kept; reads, public lookups and a client's own mistakes are sampled at 2%; each process writes at most `SPAN_MAX_PER_SEC` spans a second (20) and a span lives `SPAN_TTL_SEC` (six hours) in Redis. The business history is in the ledger and does not depend on spans.

**Edge limits.** The gateway counts a caller that is not signed in per address (6,000 a minute, `RATE_LIMIT_PER_MIN`: login, registration, public lookups), a signed-in account per account (6,000 a minute, `RATE_LIMIT_ACCOUNT_PER_MIN`) and a scan hub or service account at 60,000 a minute (`RATE_LIMIT_MACHINE_PER_MIN`). A college lab or an office is one address with hundreds of people in it, and the scan hubs of one agency may share an uplink, so one budget per address would make them throttle each other; a token that does not verify counts as no token, so it never buys a bigger budget. An answer of 429 carries `Retry-After`, the seconds until the next one-minute window. The lookup service has its own limits on top (per address, and ten wrong proofs lock a roll number for five minutes). Behind a load balancer set `TRUSTED_PROXY_HOPS` so that the address is the client's and not the proxy's.

**Browser protections.** Every response forbids framing by other sites and leaks no referrer path; the app shell (the HTML document) also carries a content security policy that allows scripts, styles, fonts and requests from its own origin only, images from itself plus `data:` and `blob:`, and no plugins (`services/gateway/edge.ts`). It was checked by driving the real app through the gateway as the public, a candidate, a department, an administrator and finance: no violation was reported. API and PDF responses keep only the framing rule, because a strict policy on a PDF can stop the browser's own viewer. Caddy adds HSTS in the public deployment.

A stop (`SIGTERM`) first refuses new requests with a retryable 503, lets the requests in flight finish, then hands unacknowledged messages back and closes the database pool. Compose allows 30 seconds for this. A killed process (`SIGKILL`) loses nothing: unacknowledged messages are redelivered and every handler is safe to run twice.

## Queues, correctness and alerts

| Check | Trigger for investigation | First response |
| --- | --- | --- |
| Admit card run | Ready count stalls or urgent queue ages | Check worker restarts, dead letters and object storage errors. Verify the run with scenario 4. |
| Result staging | Projection count or digest disagrees near release | Inspect the staging job and lookup consumer backlog. Resolve coverage or projection errors before scheduling a new revision. |
| Public lookups | Rising p99, 429 or 5xx at release | Check gateway limits, lookup CPU and Redis hit rate. Compare database latency for misses. |
| Notifications | Remaining throughput misses the campaign window | Inspect per-channel queue age, vendor rejection and receipt lag. The reconciler escalates unconfirmed sends to another channel. |
| Department delivery | Sequence gaps or delivery aging through retries | Compare signed pull-feed entries with the last acknowledged sequence. Restore delivery from that sequence. |
| Payments and marks | Reconciliation disputes, mismatched coverage or a failed invariant | Compare gateway status with the immutable payment ledger, or check the sheet, key and normalisation versions by trace ID. Use numbered result revisions for corrections. |

The SMS vendor can accept 180,000 messages in 30 minutes at 100/s. At least 720,000 candidates therefore need another channel inside that window. The planner reserves capacity for WhatsApp and fallbacks. The in-app inbox holds messages when vendor delivery cannot be confirmed. Monitor vendor acceptance separately from confirmed reach. [Notification design](services/notifications.md)

## Cost model

For the single-VM demo, a planning allowance of **US$45/month** assumes US$35 for compute and its primary disk plus US$10 for backups and traffic. These inputs are estimates. The exam-day budget also needs independent database, broker and object-storage capacity, worker burst compute and vendor charges. At the simulator’s example rates of ₹0.18 per SMS and ₹0.55 per WhatsApp message, 162,000 SMS and 738,000 WhatsApp messages cost about ₹4.35 lakh before fallbacks. [Capacity assumptions](solution.md#3-where-stakeholders-pull-against-each-other-and-what-i-decided)
