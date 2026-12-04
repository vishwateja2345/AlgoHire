# ParikshaHub operations

## Demo deployment

The repository includes a single-VM Compose configuration. Caddy terminates HTTPS and routes requests to the gateway. PostgreSQL, Redis, RabbitMQ, SeaweedFS, simulators and service ports stay on the private network. The Compose template starts with synthetic applications and known demo credentials. The public deployment has yet to be verified. [Deployment guide](../deploy/README.md)

Check `/healthz` for process liveness and `/readyz` for service dependencies. Review queue depth, redeliveries, dead letters and worker counts through the control room or RabbitMQ management interface. The gateway and services expose Prometheus metrics. Follow one operation through the ledger using its trace ID.

## Admit card release

- **Traffic.** 900,000 downloads in 48 hours average 5.2 downloads/s. If 10% arrive in five minutes, the download tier must handle 300/s. At 100 kB per PDF, that is about 30 MB/s before retries. The percentage and file size are planning assumptions.
- **Generation.** Generating 900,000 PDFs in six hours requires 42 completed PDFs/s. Measure the sustained render and write rate with scenario 4, then size `cards-worker` replicas to clear the backlog with headroom. Keep urgent reissues ahead of bulk work and check that their oldest queued job stays within the release target.
- **Likely limits.** PDF rendering consumes CPU and object writes compete with downloads. Watch the per-minute completion rate and SeaweedFS read/write latency as workers scale. Slow production can increase queue age even while the service reports healthy.
- **Recovery.** A killed worker leaves unacknowledged work for redelivery. Watch the durable card run’s planned, ready and failed counts. During reissue, verify the previous QR becomes invalid and the current version can download before closing the incident.

## Result day

Two million lookups in one hour average 556 requests/s. The release minute can exceed the hourly average. Stage the revision early enough to confirm that the lookup projection holds every row and the digest agrees with results. The lookup service serves the sealed revision from the announced minute and can continue serving when scoring is unavailable.

Existing service-level measurements used a 20,000-candidate fixture on a shared 10-core laptop with one lookup process. Cached requests reached 3,800–4,100 requests/s in lighter conditions and 1,700–2,000 requests/s under heavier host load. Mixed hits and misses reached 2,400–3,200 requests/s. These measurements cover the lookup process with seeded data. A separate 900,000-row results staging run took 176 seconds and peaked at 1.5 GB RSS with synthetic inputs and relay disabled. [Lookup performance](services/lookup.md#7-measured-numbers), [Results staging measurements](services/results.md#7-measured-numbers)

To measure the gateway and lookup tier together, use a published exam and run the benchmark from an isolated local stack. The higher rate limits below allow a single benchmark client to generate load while the per-roll failure limit remains in effect.

```sh
RATE_LIMIT_PER_MIN=250000 LOOKUP_RATE_IP_PER_MIN=250000 \
  docker compose up -d gateway lookup
docker compose run --rm --build loadtest --exam <published-exam-id> --steps 25,100,250,500 --seconds 8
```

The report shows completed responses, successful lookups, status codes, latency percentiles and CPU. Treat the first step with 429s, transport failures or p99 over 500 ms as a signal to inspect the bottleneck. Retain the default rate limits on shared deployments.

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
