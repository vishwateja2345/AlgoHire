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
