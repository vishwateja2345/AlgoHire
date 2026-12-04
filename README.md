# ParikshaHub

ParikshaHub runs the fictional Saptagiri State Recruitment Board exam, from online applications and fee payments to seat allocation, admit cards, sheet scanning, scoring, result revisions and department selections. The gateway serves the React app and the API. PostgreSQL keeps each service’s state, RabbitMQ connects services and workers, Redis supports read paths and rate limits, and SeaweedFS stores photos, PDFs and sheet images.

## Start the demo

From the repository root, with Docker Compose available, run:

```sh
docker compose up -d --build && docker compose wait seed
```

Open [ParikshaHub](http://localhost:8080/?exam=ssrb-demo). The demo starts with an open examination and synthetic applications. The candidate account can submit a new application and pay through the simulator. For a separate exam with published results, run scenario 12 and use the exam ID printed in its report.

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

## Verify and operate

```sh
docker compose run --rm --build tests
docker compose run --rm --build scenario list
docker compose run --rm scenario run 4 --seed 7 --scale tiny
docker compose run --rm scenario run 12 --seed 7 --scale tiny
docker compose run --rm --build scenario-tests
docker compose run --rm --build loadtest --exam <published-exam-id>
```

The scenario runner prints a separate exam ID for each run and exits nonzero on failure. Fault scenarios change the local demo clock, workers or vendor settings. Run them serially on a dedicated stack. The benchmark writes its JSON report to `loadtest/results/`.

```sh
docker compose up -d --no-recreate --scale cards-worker=3 cards-worker
docker compose logs -f --tail=100 cards-worker
docker compose restart cards-worker
```

For a load test of service capacity from a single client, raise both per-address rate limits on a dedicated local stack. See [Operations](docs/operations.md) for the command and how to interpret the results.

## Submission links and documentation

Public deployment and walkthrough video links are pending. The deployment configuration is documented in [Public deployment](deploy/README.md).

- [Solution and decisions](docs/solution.md)
- [Public and department API](docs/openapi.yaml)
- [Event and queue catalogue](docs/events.md)
- [Operations and capacity](docs/operations.md)
- [Developer guide](docs/dev-guide.md)
