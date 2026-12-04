# Public deployment (single VM)

The assessment asks for a public URL with demo data and a login for each role. The whole platform runs from one compose file, so a single VM is enough for the demo dataset (4 vCPU / 8 GB RAM / 40 GB disk; see `docs/operations.md` for the cost estimate and for what a real exam-day deployment would need).

## One-time setup

```bash
# on a fresh Ubuntu 22.04/24.04 VM with a DNS A record (e.g. parikshahub.example.com) pointing at it
curl -fsSL https://get.docker.com | sh
git clone <your fork of this repository> parikshahub && cd parikshahub

cp deploy/.env.example deploy/.env
# edit deploy/.env: DOMAIN, PUBLIC_BASE_URL (https://<DOMAIN>) and the four secrets (openssl rand -hex 32)

docker compose -f compose.yaml -f deploy/compose.prod.yaml --env-file deploy/.env up -d --build
```

What the overlay (`deploy/compose.prod.yaml`) changes:

* adds Caddy, which obtains and renews a Let's Encrypt certificate and proxies everything to the gateway (the gateway also serves the web app);
* publishes only ports 80/443; Postgres, Redis, RabbitMQ, the object store and every service stay on the private compose network;
* requires real secrets (`JWT_SECRET`, `SERVICE_TOKEN`, `QR_SECRET`, `WEBHOOK_SECRET`) instead of the development defaults.

The `seed` service loads the demo data once (`SEED_CANDIDATES`, default 3000 in `deploy/.env.example`). Demo logins for every role are listed in the README and on the portal's login page.

## Keeping the public demo safe

The demo keeps the simulators, fault injection and demo logins switched on because reviewers need them (`DEMO_MODE=true`, `CHAOS_ENABLED=true`). Fault injection and the exam clock are only reachable with an `admin` token; the admin demo password is published, so treat the public instance as disposable: do not put real data on it, and rebuild it (`docker compose down -v && docker compose up -d --build`) after a review window. For anything real, set `DEMO_MODE=false` and `CHAOS_ENABLED=false`, change every credential and remove the demo accounts.

## Other platforms

Any host that can run Docker Compose works (a VPS, a cloud VM, a home server behind a tunnel). Managed container platforms need the same pieces: one image (`parikshahub/app`) started with different commands (see `compose.yaml`), PostgreSQL 16, Redis 7, RabbitMQ 3.13 and an S3-compatible store; the compose file is the executable description of that topology.
