# Result lookup load test

The public lookup (`POST /api/v1/exams/:examId/results/lookup`, roll number and date of birth) has to carry 20 lakh lookups in the first hour after the announced minute (2,000,000 ÷ 3,600 s = **555.6 requests/s on average**), with a much higher surge at the minute itself, and must serve **nothing** before that minute. `loadtest/lookup-load.ts` drives it like a crowd, finds the knee of the curve and names the component that limits it. This page has the method, the numbers and the extrapolation. The numbers come from one Apple M5 laptop in two conditions, and the difference between them is the main finding: **on a quiet machine one lookup process served 3,200 lookups/s with p99 3 ms (section 4.4), and 4,800/s with p99 227 ms on a 20,000-candidate exam; on the same machine starved by other work (load average 24 to 36 on 10 cores) the same code met p99 ≤ 1 s only up to 200 to 600/s, because every Redis and Postgres round trip took seconds (sections 3, 4.2, 4.3)**. Read section 3 first; section 4.4 is the headline, section 4.2 shows how the service degrades when its dependencies stall.

## 1. Run it

```sh
# the fixture is a published exam. Scenario 12 leaves one behind and prints its id:
docker compose run --rm scenario run 12 --seed 7 --scale small          # 1,500 candidates
make loadtest exam=<exam id>                                              # the lookup service alone (target=lookup)
make loadtest exam=<exam id> target=edge                                  # gateway -> lookup, per-address limit lifted (private gateway)
make loadtest exam=<exam id> args="--replicas 2 --rates 200,400,800,1600" # two lookup processes behind a round robin
make loadtest build=5000                                                  # builds (and keeps) its own fixture through the real pipeline
# without Docker (stack from scripts/dev-stack.mjs, `node scripts/build.mjs` done):
npx tsx loadtest/lookup-load.ts --exam <exam id> --target lookup --replicas 2
```

Fixtures are always kept (exams are never deleted): `--build N` prints the id to reuse with `--exam`. The candidate pool comes from the demo-only `GET /api/v1/exams/:examId/applications/export`. A published fixture's exam clock is put back before its minute for the first two phases and restored at the end. Console output plus one JSON file per run in `loadtest/results/` (`--json`, `--label`). Exit code 0 = ran, 2 = a correctness violation (an answer before the minute, a wrong or leaking document).

| Option | Default | Meaning |
|---|---|---|
| `--target` | `lookup` | `lookup` the service itself, one source address per request (X-Forwarded-For); `edge` a private copy of the gateway process with the per-address limit lifted and one trusted proxy hop; `gateway` the shared public gateway (see section 7) |
| `--phases` | `pre,minute,ramp` | before the minute (all answers must be a bare 425), through the minute, after the minute |
| `--rates` | `50,100,200,400,800,1200,1600,2400,3200` | arrival rates of the ramp, requests/s, `--seconds 8` each after `--warmup 3` |
| `--replicas` | 1 | `--target lookup`: N-1 extra lookup processes of the same build, round robin, same Redis/Postgres/broker; stopped at the end |
| `--workers`, `--sockets` | 3, 512 | generator processes, keep-alive connections (all processes together) |
| `--hot`, `--hot-set`, `--wrong-dob` | 0.8, 0.02, 0.02 | share of lookups for a few popular candidates (in-process cache), size of that set, share of wrong dates of birth |
| `--slo-p99`, `--max-error`, `--past-knee` | 1000 ms, 1%, 2 | SLO for "highest rate that still meets it", error share that marks a step degraded, steps measured after the knee |

## 2. Method

- **Open loop.** Requests are issued on a fixed schedule whatever the answers do, so a slow system builds a queue like a real crowd (a closed loop would politely slow down). Latency is measured from the **scheduled** instant, so a generator that falls behind inflates latency instead of hiding it. A step in which the generator lagged is flagged and ignored by the knee detector.
- **Generator.** `--workers` processes, each with rate/N, its own random stream, its own source addresses and a disjoint slice of the cold rolls (so the cap of 3 wrong proofs per roll number holds: ten failures lock a roll for five minutes). Connections are pooled and prewarmed: the accept queue of a laptop is 128, and an unbounded pool turns a stall of the generator into a storm of new connections. A connection reset before any answer is retried once on a fresh connection, as a browser does, and counted.
- **Mix.** Hot rolls (popular candidates, served from the in-process cache), cold rolls (a round robin through the whole pool: Redis, then Postgres, because the Redis result cache of the pool is emptied by exact key before every step) and wrong dates of birth (the identical 404, never data). Every 200 is checked against the roll number asked for (no other candidate's document, no echo of the date of birth).
- **Before the minute (`pre`)**: every answer must be a bare 425; none may carry data. **The minute**: the exam clock is set a few seconds ahead of the minute while the same load keeps arriving; the run counts answers that *arrived* before the minute (must be 0), 425s that *started* more than 500 ms after it (must be 0) and the instant of the first result.
- **Measured beside the load**: CPU of each process under test (`/metrics`), CPU per answered request (net of the process's idle CPU), event-loop delay p99, the round trip of **Redis and Postgres** (a separate connection, one ping every ~50 ms), the generator's own CPU and the load average.
- **Knee** (`loadtest/knee.ts`, unit tests in `tests/unit/loadtest-knee.test.ts`): the first step that is degraded (answered < 95%, errors > 1%, p95 > max(3 × baseline, baseline + 100 ms), goodput < 90% of the best) **and** whose next step is degraded too (or that is the last step measured: the run then measures one more step, and a good one clears the suspicion). A shared machine has bad seconds; one bad step is noise. **Limiting component**, by the strongest evidence first: a rate limiter that refuses (429), a Node process at ≥ 0.85 cores, the generator, a dependency whose round trip p99 ≥ 100 ms while no process is busy, the machine (load average > 1.5 × cores).
- **A shared stack.** A step during which the service under test was restarted by somebody else (its `process_start_time_seconds` changes) is measured again and excluded from the knee.

## 3. Where the numbers come from

One Apple M5 laptop (10 cores, 16 GB, macOS, Node 20.18.1). The services run as host processes (`scripts/dev-stack.mjs`); Postgres 16, Redis 7 (AOF `everysec`, 768 MB), RabbitMQ and SeaweedFS run in the Docker Desktop VM (7.7 GB, 10 vCPUs), which also hosted a second compose project of 30 containers. The load generator ran on the same machine. Six other agents ran scenarios, builds, browsers and editors at the same time.

- **Load average 24–36 on 10 cores** while the runs below were measured (peaks above 100 between them); the VM's own load average was 60–150 (CPU pressure "some" 54% over 60 s). The lookup process was given 0.1–0.4 cores.
- **The shared Redis is the weak point of this machine.** Round trip of a `PING` from the host, same minute: the shared Redis in the VM p50 1.7 s, p95 7.5 s (8 samples in 20 s, a `BGSAVE` of its 420 MB dataset in progress; it had been running 377–1,025 s per save, 132 forks since start); a native `redis-server` on the host p50 3.9 ms, p99 16 ms. At 01:45 on 5 December `redis-cli config set save ""` was run on the shared Redis (RDB snapshots off, AOF stays on). Afterwards, no save running: p50 8.7 ms, p95 158 ms, p99 1,359 ms (108 samples). **`compose.yaml` still has the default snapshot policy; `--save ""` belongs there.** Every number below was measured after that change.
- Fixture: scenario 12 `--scale small --seed 1`, exam `s12-1-oq26`, 1,500 candidates, one published revision. The pool is small: above ~1,000 requests/s the cold round robin wraps inside a step and the repeats are Redis hits (the 1,200+ steps show "1,470 distinct of 1,755").
- Steps are 8 s long; a p99 rests on 800 to 24,000 answers. Expect noise: **the same configuration gave p99 265 ms and 4.5 s at neighbouring rates.**

## 4. Results

### 4.1 Before the minute, and at the minute

Before the minute the gate answers 425 before any cache or identity check, so this path touches neither Redis nor Postgres.

| Run | Offered/s | OK/s | p50 | p95 | p99 | Errors | Lookup CPU/request |
|---|---:|---:|---:|---:|---:|---|---:|
| `pre-500` | 500 | 500 | 58 ms | 244 ms | 381 ms | 0 | 0.61 ms |
| `run-p1` (28 minutes later, load 34) | 500 | 500 | 118 ms | 1.3 s | 1.6 s | 0 | 0.41 ms |
| `pre-1500` | 1,500 | 1,012 | 216 ms | 2.4 s | 4.9 s | 32.5% (resets 3,901, 4,570 retried) | 0.33 ms |
| `pre-3000` | 3,000 | 1,447 | 5.5 s | 9.4 s | 9.6 s | 51.8% (resets 3,289, client-shed 9,135) | 0.36 ms |

Every answer before the minute was a bare 425 in all of them (also at 150/s in run A1): **no early answer, no data in any 425.** One process got 0.3–0.4 cores; the 425 path costs 0.33–0.61 ms of CPU, so about 1,000 requests/s is what that share carries (event-loop delay p99 150–700 ms).

Through the minute (the clock set 4 s before it, 9 s of load): run P1 at 600/s: 1,690 × 425, then 3,710 results; **0 answers before the minute, 0 late 425s**, p50 22 ms, p99 554 ms. Run A1 at 300/s: 839 × 425, then 1,861 results, 0 and 0, p50 744 ms, p99 3.8 s. The first result was *sent* 197 ms (P1) and 300 ms (A1) before the minute by the generator's clock and answered after it: the gate is evaluated when the request is processed, and requests queue for that long. Scenario 12 (small) checks the same with 4,309 lookups straddling the minute, 300 visitors in parallel and the results service stopped: zero early, wrong or late answers.

### 4.2 After the minute: the ramp

Steps with no errors and p99 ≤ 1 s, per run (files in [`docs/loadtest-results/`](loadtest-results/): A1 `run-a1-lookup`, A2 `run-a2-lookup-1replica`, A3 `run-a3-lookup-1replica`, B1 `run-b1-lookup-2replicas`, B2 `run-b2-lookup-2replicas`, C1 `run-c1-lookup-3replicas`, E2 `run-e2-edge`, P1 `run-p1-pre-minute`, section 4.1 `pre-500`, `pre-1500`, `pre-3000`; `.json` for every run, `.log` for the console output of B2, C1, E2, P1):

| Run | Target | Replicas | Load at start | Steps (to) | Steps meeting the SLO (offered/s) | First step above 1% errors |
|---|---|---:|---:|---|---|---|
| A1 | lookup | 1 | 32 | 7 (1,600) | 200 | 1,200/s: 38.8%, `503` × 3,724 |
| A2 | lookup | 1 | 27 | 4 (600) | 100, 200, 600 | 400/s: 1.9%, resets × 61 (isolated) |
| A3 | lookup | 1 | 33 | 6 (1,000) | 100, 200, 400 | none |
| B1 | lookup | 2 | 32 | 8 (1,600) | 100, 200, 600, 1,000 | none |
| B2 | lookup | 2 | 36 | 11 (3,000) | 400, 600, 1,600 | 2,000/s: 9.7%, all client-shed (the generator's own in-flight cap) |
| C1 | lookup | 3 | 34 | 7 (1,200) | 100, 200, 400, 600 | none |
| E2 | edge | 1+1 | 32 | 6 (1,000) | 100 | 200/s: 1.3%, `502` × 20 |

Representative ramps (a run per configuration; p50/p95/p99 from the scheduled instant; "cores each" is CPU per lookup process; round trips are p99 of the probe beside the load):

**One lookup process (run A3)**

| Offered/s | OK/s | p50 | p95 | p99 | Errors | Cores each | Redis RTT | Postgres RTT |
|---:|---:|---:|---:|---:|---|---:|---:|---:|
| 100 | 100 | 41 ms | 518 ms | 748 ms | 0 | 0.10 | 165 ms | 191 ms |
| 200 | 200 | 22 ms | 175 ms | 265 ms | 0 | 0.20 | 136 ms | 81 ms |
| 400 | 400 | 19 ms | 166 ms | 283 ms | 0 | 0.30 | 93 ms | 63 ms |
| 600 | 597 | 1.4 s | 3.8 s | 4.5 s | 0.5% (resets 21) | 0.20 | 1.4 s | 1.3 s |
| 800 | 800 | 2.6 s | 3.8 s | 4.4 s | 0 | 0.30 | 2.0 s | 862 ms |
| 1,000 | 1,000 | 301 ms | 1.9 s | 2.4 s | 0 | 0.40 | 307 ms | 198 ms |

**Two lookup processes (run B2)**

| Offered/s | OK/s | p50 | p95 | p99 | Errors | Cores each | Redis RTT | Postgres RTT |
|---:|---:|---:|---:|---:|---|---:|---:|---:|
| 100 | 100 | 70 ms | 1.2 s | 1.6 s | 0 | 0.10 | 1.2 s | 1.1 s |
| 200 | 200 | 527 ms | 3.6 s | 4.4 s | 0 | 0.10 | 1.7 s | 1.9 s |
| 400 | 400 | 27 ms | 274 ms | 444 ms | 0 | 0.20 | 385 ms | 300 ms |
| 600 | 600 | 43 ms | 343 ms | 724 ms | 0 | 0.20 | 154 ms | 213 ms |
| 800 | 800 | 3.0 s | 5.1 s | 6.8 s | 0 | 0.10 | 1.4 s | 938 ms |
| 1,000 | 1,000 | 200 ms | 1.5 s | 2.0 s | 0 | 0.25 | 427 ms | 987 ms |
| 1,200 | 1,200 | 253 ms | 1.2 s | 1.6 s | 0 | 0.20 | 277 ms | 503 ms |
| 1,600 | 1,600 | 98 ms | 711 ms | 969 ms | 0 | 0.30 | 168 ms | 125 ms |
| 2,000 | 1,807 | 2.9 s | 4.5 s | 4.9 s | 9.7% (client-shed 1,545) | 0.30 | 1.7 s | 460 ms |
| 2,400 | 2,400 | 439 ms | 1.5 s | 1.8 s | 0 | 0.35 | 403 ms | 299 ms |
| 3,000 | 1,916 | 3.5 s | 4.8 s | 5.3 s | 36.1% (client-shed 8,670) | 0.20 | 757 ms | 389 ms |

**Three lookup processes (run C1)** reached 1,200/s with no errors; p99 ≤ 1 s up to 600/s (234 ms at 400/s, 999 ms at 600/s), 3.1–4.8 s at 800–1,200/s (Redis p99 1.9 s at 800 and 1,000/s). **Through the gateway (run E2: private gateway + one lookup)**: 100/s p99 611 ms; 200/s 1.3% `502`; 400/s p99 1.4 s; 600/s 6.5% (`502` × 145, 166 timeouts); 800/s 9.9% (resets 635); two Redis round trips per request (the gateway's per-address window and the lookup's) and one more hop.

### 4.3 What limits it

1. **Not the lookup process.** It used at most 0.40 cores per process in 43 steps (median 0.20), at offered rates up to 3,000/s. A lookup cost **0.35–1.08 ms of CPU, median 0.51 ms** at ≥ 400/s (25 steps), i.e. 930–2,900 lookups/s per core (median ≈ 1,960); the 425 path 0.33–0.61 ms. The earlier benchmark on a calmer machine (`docs/services/lookup.md` section 7) gave 3.8–4.1k/s per process for cache hits.
2. **The round trips of Redis and Postgres through the Docker VM.** Across the 43 ramp steps of the six lookup-target runs, steps by the worse of the two probes' p99:

| Dependency round trip p99 | Steps | Median lookup p99 | Steps with p99 ≤ 1 s |
|---|---:|---:|---:|
| < 250 ms | 13 | 393 ms | **13 of 13** (offered 100 to 1,600/s) |
| 250–700 ms | 10 | 1.8 s | 4 of 10 |
| ≥ 700 ms | 20 | 4.3 s | 1 of 20 |

   Rank correlation of the lookup's p99 with the dependency p99: **0.83**; with the offered rate: **0.35** (38 steps with errors < 1%). When the dependencies were healthy the service held p99 under a second up to 1,600/s on two processes; when they stalled, p99 was seconds at 400/s. The service is built for this (`RedisGuard`: every Redis call is bounded at 250 ms and one failure opens a 3 s breaker; requests then fall through to Postgres), which is also where it gives first: with Redis slow, all traffic goes to a **30-connection Postgres pool**, and run A1 at 1,200/s answered 3,724 of 9,600 requests with `503`. The kernel answers a Postgres pool timeout as `503 BUSY` and the lookup log of that period has exactly those entries for this exam's lookups ("timeout exceeded when trying to connect", "Connection terminated due to connection timeout"); the bodies of A1's own 503s were not recorded (the tool now records `error.code` per step), so this is the likely cause, not proven for that step.
3. **The machine.** The lookup process was given about its fair share of an oversubscribed machine (10 cores / load 30 ≈ 0.33): event-loop delay p99 100–575 ms at 0.2–0.4 cores. On the 425 path at 1,500/s and above, and through the gateway at 800/s, the generator saw connection resets (the accept queue of macOS is 128), and at 2,000/s and above it shed requests at its own in-flight cap; those steps measure the machine and the generator as much as the service.
4. **More processes help only while the dependencies do.** Two processes held 1,600/s (B1, B2), one held 400–600/s (A2, A3), three held 600/s (C1) because Redis p99 was 1.9 s in that run. The replicas share Redis and Postgres; the ceiling moved with their latency, not with the process count.

### 4.4 The same test on a quiet machine (5 December, 14:10 to 14:21)

Same tool, same build, same laptop, with the machine no longer starved: host load average 4 for the first two runs and 9 to 14 for the third (other work was running beside it), Redis and Postgres round trips p99 0.8 to 3 ms in the light steps (up to 59 ms in the heaviest), Redis snapshots off (`compose.yaml`). One lookup process, one private gateway copy for the edge run, the load generator (3 processes) on the same machine. Files: [`quiet-1500-lookup`](loadtest-results/quiet-1500-lookup.json), [`quiet-1500-edge`](loadtest-results/quiet-1500-edge.json), [`quiet-20k-lookup`](loadtest-results/quiet-20k-lookup.json) (`.log` beside each).

| Run | Offered/s | OK/s | p50 | p95 | p99 | Errors | Lookup cores | CPU per lookup |
|---|---:|---:|---:|---:|---:|---|---:|---:|
| **1,500 candidates, the lookup service** | 200 | 200 | 2 ms | 4.2 ms | 7.1 ms | 0 | 0.1 | 0.51 ms |
| | 800 | 800 | 1.3 ms | 2.4 ms | 3.4 ms | 0 | 0.2 | 0.26 ms |
| | 1,600 | 1,600 | 1.1 ms | 2.1 ms | 22 ms | 0 | 0.3 | 0.18 ms |
| | 3,200 | 3,200 | 1.2 ms | 2.2 ms | **3.1 ms** | 0 | 0.4 | 0.13 ms |
| **1,500 candidates, through a gateway** | 800 | 800 | 1.8 ms | 2.9 ms | 4 ms | 0 | 0.2 (gateway 0.2) | 0.23 ms (gateway 0.26) |
| | 1,600 | 1,600 | 1.6 ms | 3.2 ms | 44 ms | 0 | 0.3 (gateway 0.3) | 0.17 ms (gateway 0.21) |
| | 2,400 | 2,400 | 1.9 ms | 4.7 ms | **79 ms** | 0 | 0.4 (gateway 0.6) | 0.19 ms (gateway 0.24) |
| **20,000 candidates, the lookup service** | 800 | 800 | 1.3 ms | 2.4 ms | 3.7 ms | 0 | 0.2 | 0.25 ms |
| | 1,600 | 1,600 | 1.1 ms | 2.1 ms | 10 ms | 0 | 0.3 | 0.18 ms |
| | 2,400 | 2,338 | 1.3 ms | 30 ms | 463 ms | **2.6%** (494 connection resets, retried) | 0.4 | 0.19 ms |
| | 3,200 | 3,200 | 1.4 ms | 4.3 ms | 56 ms | 0 | 0.6 | 0.18 ms |
| | 4,800 | 4,800 | 1.9 ms | 138 ms | **227 ms** | 0 | 0.8 | 0.17 ms |

What this says, and what it does not:

- **A lookup costs 0.13 to 0.25 ms of CPU** at 800/s and above (0.51 ms in the first, cold, light step), so one core of the lookup service is about 4,000 to 7,700 lookups/s. The requirement, 20 lakh in the first hour, is 556/s on average and 3,333/s at a six-times surge: **0.1 and 0.6 of a core**.
- **On the 20,000-candidate exam the cold path is really cold**: at 4,800/s all 6,850 cold lookups of a step were distinct rolls, every one a Redis miss read from Postgres in a batched indexed query, p99 272 ms (hot, in-process hits 177 ms). The 1,500-candidate runs repeat their cold pool inside a step above 1,000/s, so their upper steps flatter the cold path; the 20,000 run does not.
- **The 2,400/s step of the third run is a blemish and is left in**: 494 connection resets (the generator retried each once on a fresh connection), p99 463 ms, Redis round trip max 59 ms and the host load average 9 to 14. The next steps, 3,200 and 4,800/s, ran clean, so it is a hiccup of a busy machine, not a knee. The tool's knee detector flags 4,800/s as the first degraded step (p95 138 ms is 42 times its baseline) although p99 is still well inside the 1 s objective; it names Redis or Postgres, not a Node process (lookup 0.8 cores, generator 0.5), as what to look at next.
- **Through a gateway** one process proxied 2,400/s at p99 79 ms using 0.6 of a core: 0.21 to 0.26 ms of gateway CPU per request, so a gateway core is worth about 4,000/s, a little less than a lookup core. The host load average stayed between 3 and 4.6 during that run.
- Nothing early, late or wrong: **no answer before the minute, no "not yet" after it, and no wrong or leaking document in any run.**
- **Not shown**: a real network between the generator and the platform, TLS, several gateways behind a balancer, one hour of sustained load, and a dedicated host. The generator shares the machine with the system under test, which costs the platform a little CPU rather than flattering it.

## 5. 20 lakh lookups in the first hour

2,000,000 ÷ 3,600 = **555.6/s on average**. The surge at the minute is a planning assumption, not a measurement: if 5%, 10% or 20% of the hour's lookups land in the first minute, the rate is 1,667, 3,333 or 6,667/s (3×, 6×, 12× the average).

CPU per request on the quiet machine (section 4.4): lookup service **0.19 ms** at 1,600 to 4,800/s (range 0.13 to 0.25), gateway **0.24 ms** (0.21 to 0.26). At 50% utilisation of a core that is about 2,600 lookups/s per lookup process (2,000 to 3,800) and 2,100/s per gateway process:

| Rate | Quiet machine: lookup / gateway processes at 50% of a core | Starved machine: lookup processes measured at p99 ≤ 1 s (400/s each) |
|---|---:|---:|
| 556/s (average) | 1 / 1 | 2 |
| 1,667/s (3×) | 1 / 1 | 5 |
| 3,333/s (6×) | 2 / 2 | 9 |
| 6,667/s (12×) | 3 / 4 | 17 |

Read it this way: **with healthy Redis and Postgres the average needs one lookup process and one gateway, and a 10% surge in the first minute (6×) two of each**, which is what the quiet-machine runs measured (one lookup process served 4,800/s at p99 227 ms; one gateway 2,400/s at p99 79 ms). The right-hand column is what the same code needed when every Redis and Postgres round trip took seconds: the processes were idle (0.1 to 0.4 cores) and the data stores were the limit, so on a deployment where those are shared or small, size them and watch their round trip (the load tool measures it beside the load), not the process count. At one process and 400/s, 20 lakh lookups would take 83 minutes; at 3,200/s, 10 minutes. Beyond the lookup tier: each lookup is one Redis write (the per-address counter) and, when not cached, one Redis read; 3,333/s is about 8,000 Redis commands/s, under a tenth of what a quiet Redis does, but it must have **a stable p99**; at the minute every candidate is cold at once, so the Postgres pool (30 connections ÷ round trip) caps the cold rate: 3,000/s at 10 ms, 300/s at 100 ms. The result cache cannot be primed before the minute (invariant 6: nothing is cached while the gate is closed).

## 6. Not measured

A dedicated host (the quiet-machine runs shared the laptop with the generator and, in the third run, with other work at load average 9 to 14); a fixture of nine lakh candidates (20,000 was measured; the cold read is an indexed lookup whose cost grows with the depth of the index, not the row count, but the hit ratio of Postgres's buffer cache at nine lakh rows is not measured); more than three replicas; gateway replicas behind a real load balancer, TLS, a CDN, real network latency or mobile clients with retries; a one-hour soak (memory of the 50,000-entry in-process cache); ingestion of 9 lakh result rows and the rebuild under load (`docs/services/lookup.md` section 9); the public gateway's per-address limit under load (section 7).

## 7. Notes

- **`--target gateway` was not run against the shared gateway.** One machine is one address there, and an anonymous caller's limit is 6,000 requests/minute (about 100/s, `RATE_LIMIT_PER_MIN`); the load would spend the budget of every local client. Above 100/s it returns `429 RATE_LIMITED`, which is a policy for a crowd behind one NAT (a mobile carrier), not capacity; the knee detector names it as such. Signed-in accounts are counted per account, not per address (`docs/operations.md`, edge limits), so a lab of candidates behind one address, or hubs sharing an uplink, do not throttle each other. Use `--target edge` or a dedicated stack.
- Run E1 (the edge) was discarded: the lookup service was restarted by someone else during it and the private gateway answered `502`. The tool now detects that and measures the step again.
- Defects of the tool found by these runs and fixed: emptying the result cache with `SCAN` over a Redis of 772,000 keys blocked it for 400–650 ms per call (now an `UNLINK` of the exact keys `res:<exam>:<roll>:<revisions>`); a wrong proof built from a 29 February date answered `400` instead of the identical `404`; connection resets on a stalled generator (prewarm, bounded pool, one retry).
- Environment findings (not changed by this work): the Redis snapshot policy above; the shared Redis answers slowly enough on this machine to make the lookup's 250 ms Redis bound trip.
