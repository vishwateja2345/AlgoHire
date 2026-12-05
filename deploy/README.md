# Public deployment (single VM)

The assessment asks for a public URL with demo data and a login for each role. The whole platform runs from one compose file, so a single VM is enough for the demo dataset (4 vCPU / 8 GB RAM / 40 GB disk; see `docs/operations.md` for the cost estimate and for what a real exam-day deployment would need).

## One-time setup

```bash
# on a fresh Ubuntu 22.04/24.04 VM with a DNS A record (e.g. parikshahub.example.com) pointing at it
curl -fsSL https://get.docker.com | sh
git clone <your fork of this repository> parikshahub && cd parikshahub

cp deploy/.env.example deploy/.env
# edit deploy/.env: DOMAIN and the four secrets (openssl rand -hex 32)

docker compose -f compose.yaml -f deploy/compose.prod.yaml --env-file deploy/.env up -d --build
```

What the overlay (`deploy/compose.prod.yaml`) changes:

* adds Caddy, which obtains and renews a Let's Encrypt certificate and proxies everything to the gateway (the gateway also serves the web app);
* publishes only ports 80/443; Postgres, Redis, RabbitMQ, the object store and every service stay on the private compose network;
* requires values for `JWT_SECRET`, `SERVICE_TOKEN`, `QR_SECRET` and `WEBHOOK_SECRET` instead of falling back to the development defaults;
* uses `https://<DOMAIN>` for new admit-card QR links and notification links. Keep `QR_SECRET` consistent across services and stable across deployments so issued cards continue to verify.

The overlay keeps `DEMO_MODE` and `CHAOS_ENABLED` off unless the environment file turns them on, and `deploy/.env.example` turns both on because this installation is the assessment demo. With demo mode enabled, the `seed` service loads the demo data once (`SEED_CANDIDATES`, default 3000 in `deploy/.env.example`). Demo logins for every role are listed in the README and on the portal's login page.

## Keeping the public demo safe

The demo keeps the simulators, fault injection and demo logins switched on because reviewers need them (`DEMO_MODE=true`, `CHAOS_ENABLED=true`). Fault injection and the exam clock are only reachable with an `admin` token; the admin demo password is published, so treat the public instance as disposable: do not put real data on it, and rebuild it (`docker compose down -v && docker compose up -d --build`) after a review window. For anything real, set `DEMO_MODE=false` and `CHAOS_ENABLED=false`, change every credential and remove the demo accounts.

**Production mode refuses unsafe configuration.** With `DEMO_MODE` off, every process checks its secrets before it opens a connection and exits with a non-zero status, naming each offender, if `JWT_SECRET`, `SERVICE_TOKEN`, `QR_SECRET` or `WEBHOOK_SECRET` is still the published development value or shorter than 16 characters. A forgotten secret therefore shows up as a container that will not start, never as an instance whose administrator tokens anyone who has read the repository can sign. Check it with `docker compose logs gateway | head`. The compose overlay already fails earlier, while the file is interpolated, if `DOMAIN` or a secret is missing.

## Data stores and backups

* **Postgres** holds every service's state, in one database and one role per service. Back it up with `pg_dump` per database (or a volume snapshot taken while it is quiet). After restoring a volume run `infra/postgres-permissions.sql` (see `docs/operations.md`) to reapply the isolation rules.
* **Object storage** holds admit-card PDFs, photos and sheet images. Back up the `seaweedfs` volume with the database taken at the same time: a row without its object, or an object without its row, is what the integrity checks look for.
* **Redis** holds caches, the exam clock offsets, locks and rate counters. It runs with the append-only file and no RDB snapshots (a background save of a large dataset stalled the lookup under load); only the clock offsets and locks matter after a restart and the append-only file restores them. Treat everything else in it as disposable.
* **RabbitMQ** queues are durable and publishers wait for the broker's confirmation, so messages not yet consumed survive a broker restart. If the broker's volume is lost, the messages that were still waiting are lost with it. The ledger service keeps every event ever announced, and the lookup read model can be rebuilt from it (`docs/services/lookup.md`); the other services' state is in their own databases and does not depend on the broker.

## Other platforms

Any host that can run Docker Compose works (a VPS, a cloud VM, a home server behind a tunnel). Managed container platforms need the same pieces: one image (`parikshahub/app`) started with different commands (see `compose.yaml`), PostgreSQL 16, Redis 7, RabbitMQ 3.13 and an S3-compatible store; the compose file is the executable description of that topology.

## A temporary public address without a server

For a short review window the platform can also be exposed from the machine it runs on, through any HTTPS tunnel to port 8080 (the example uses Cloudflare's free quick tunnel; ngrok works the same way).

```bash
docker compose up -d --build && docker compose wait seed
cloudflared tunnel --url http://localhost:8080          # prints https://<random-words>.trycloudflare.com
# make new admit-card QR codes and notification links use that address
PUBLIC_BASE_URL=https://<random-words>.trycloudflare.com docker compose up -d admitcards cards-worker notifications notify-worker
```

The address changes every time the tunnel restarts and the machine has to stay on, so a phone camera scanning a card issued before a change opens the older address. The verification code inside that link still checks out when it is pasted or scanned in the verifier at the new address. Use the VM setup above for anything that must stay reachable.
