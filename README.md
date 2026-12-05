# ParikshaHub

ParikshaHub runs the fictional Saptagiri State Recruitment Board exam, from online applications and fee payments to seat allocation, admit cards, sheet scanning, scoring, result revisions and department selections. The gateway serves the React app and the API. PostgreSQL keeps each service’s state, RabbitMQ connects services and workers, Redis supports read paths and rate limits, and SeaweedFS stores photos, PDFs and sheet images.

## Watch the walkthrough

[Watch on Google Drive (2:27)](https://drive.google.com/file/d/1PhAWEfcbao6sCSrrhP_X1dGwTDFY6nsv/view?usp=drivesdk). See the architecture, follow one candidate from application to result, and watch the admit-card worker recover after three terminations in scenario 4.

[![ParikshaHub walkthrough preview](docs/walkthrough-preview.jpg)](https://drive.google.com/file/d/1PhAWEfcbao6sCSrrhP_X1dGwTDFY6nsv/view?usp=drivesdk)

## Start the demo

Run this command from the repository root with Docker Compose available.

```sh
docker compose up -d --build && docker compose wait seed
```

Open [ParikshaHub](http://localhost:8080/?exam=ssrb-demo). The demo starts with an open examination and synthetic applications. The candidate account can submit a new application and pay through the simulator. For a separate exam with published results, run scenario 12 and use the exam ID printed in its report.

The public [admit card verifier](http://localhost:8080/verify) accepts a camera scan, a QR image or a pasted link or code. Camera access requires browser permission and an HTTPS or localhost address. The browser reads the QR on the device and sends the verification code to the public lookup API.

For testing links from a second device, set `PUBLIC_BASE_URL` to the HTTPS address that device can reach before generating the cards. The printed QR links use the address configured when the PDF was issued.

If startup fails, inspect `docker compose ps -a` and `docker compose logs seed gateway`. Use `docker compose down` to stop the stack and keep its data.

## Demo accounts

Use these accounts on the local simulator. Use the staff sign-in option for officials and departments.

| Role | Email | Demo password |
| --- | --- | --- |
| Candidate | `candidate@ssrb.demo` | `demo-candidate-2026` |
| Administrator | `admin@ssrb.demo` | `demo-admin-2026` |
| Controller | `controller@ssrb.demo` | `demo-controller-2026` |
| Finance | `finance@ssrb.demo` | `demo-finance-2026` |
| Scanning supervisor | `scanning_ops@ssrb.demo` | `demo-scanning_ops-2026` |
| Sheet reviewer | `reviewer@ssrb.demo` | `demo-reviewer-2026` |
| Subject expert | `key_expert@ssrb.demo` | `demo-key_expert-2026` |
| Results officer | `results_officer@ssrb.demo` | `demo-results_officer-2026` |
| Helpdesk | `helpdesk@ssrb.demo` | `demo-helpdesk-2026` |
| Department | `dept01@ssrb.demo` | `demo-dept-2026` |
| Scanning hub | `hub01@ssrb.demo` | `demo-hub-2026` |
| Exam centre | `centre001@ssrb.demo` | `demo-centre-2026` |

### Exam day at a centre

The exam centre account opens the **Exam-day check-in** desk (`/console/checkin`), the screen an invigilator uses at the door. Scan the QR code on an admit card with the camera, open a QR image, or type the roll number of a card that cannot be scanned: the desk says whether to admit the holder (right centre, right shift, card still valid) and records the candidate present. A replaced or withdrawn card is refused the moment the platform has seen the replacement, a card for another centre or shift says so, and nothing about the holder beyond the roll number and seat is shown. A desk that loses its connection keeps its check-ins on the device with the time they happened and sends them when the connection returns; at the end of a shift the candidates not checked in are recorded absent. To try it: sign in as `centre001@ssrb.demo`, then open the candidate's admit card (`candidate@ssrb.demo`, roll `SG26000001`, centre C-001, Shift 2) and scan or paste it. Scenario 22 runs this end to end, with the faults, against the live system.

## Verify and operate

```sh
docker compose run --rm --build tests
docker compose run --rm --build scenario list
docker compose run --rm scenario run 4 --seed 7 --scale tiny
docker compose run --rm scenario run 12 --seed 7 --scale tiny
docker compose run --rm --build loadtest --exam <published-exam-id> --target gateway --phases ramp --rates 25,100,250,500
make loadtest exam=<published-exam-id>        # result lookup load test: open-loop ramp, knee and limiting component (docs/loadtest.md)
```

The scenario runner prints a separate exam ID for each run and exits nonzero on failure. Fault scenarios change the local demo clock, workers or vendor settings. Run them serially on a dedicated stack. The benchmark writes its JSON report to `loadtest/results/`; scenario 12 leaves a published exam behind that can serve as its fixture.

Run scenario 17 from the Compose host so it can stop and restart the v1 consumer and verify version retirement. The host runner also works for `run all`.

```sh
npm ci
SCENARIO_PROCESS_CONTROL=compose npm run scenario -- run 17 --seed 7 --scale tiny
make scenario-tests
```

When using a custom gateway URL for scenario 12, set `REDIS_URL` to the same stack's Redis instance so the runner can verify cache visibility before and after release.

```sh
docker compose up -d --no-recreate --scale cards-worker=3 cards-worker
docker compose logs -f --tail=100 cards-worker
docker compose restart cards-worker
```

For a load test of service capacity from a single client, raise both per-address rate limits on a dedicated local stack, or use `--target edge` (a private gateway with the limit lifted). See [Load test](docs/loadtest.md) for the method, the measured numbers and the extrapolation to 20 lakh lookups in the first hour, and [Operations](docs/operations.md) for how to read the results.

## Submission links and documentation

**Run the app locally.** Use the [Docker Compose quick start](#start-the-demo). The repository includes [deployment configuration](deploy/README.md).

- [Solution and decisions](docs/solution.md)
- [Per-service documents](docs/services/): one for each of the twelve domain services (boundary, API, events, failure behaviour, measured numbers); the gateway and the ledger are described in the solution document, section 4.2
- [Walkthrough video: what it shows and how it is made](docs/walkthrough.md), and [the demo folder](demo/README.md)
- [Public and department API](docs/openapi.yaml)
- [Event and queue catalogue](docs/events.md)
- [Operations and capacity](docs/operations.md)
- [Result lookup load test](docs/loadtest.md)
- [Scenario run logs](docs/scenario-runs/): the final pass of all twenty-two scenarios, and the larger runs of scenarios 15 and 22
- [Developer guide](docs/dev-guide.md)
