# notifications + sms-vendor, whatsapp-vendor, legacy-consumer simulators

Ports 8111 · 8202 · 8203 · 8206 · [`services/notifications`](../../services/notifications) · [`sms-vendor`](../../simulators/sms-vendor), [`whatsapp-vendor`](../../simulators/whatsapp-vendor) (shared [`vendor-sim.ts`](../../libs/sim/vendor-sim.ts)), [`legacy-consumer`](../../simulators/legacy-consumer) · terms: [dev-guide](../dev-guide.md), [events](../events.md)

## 1. Purpose and boundary

**Owns:** telling people once per channel: result campaigns (9 lakh in 30 minutes, [solution](../solution.md) D9), admit-card re-issue, refund and operator-alert messages; the capacity planner ([`capacity.ts`](../../services/notifications/capacity.ts), pure), sends, receipt reconciliation, the in-app inbox. **Never touches:** other databases; vendor internals. **Simulators** (dev, no auth, outside the gateway): `POST /v1/messages` answers 202 `{id}`, 429 over the cap, 503 in outage, and the same `clientRef` gets the same id; also `/_control`, `/_reset`, `/_stats`. SMS 100/s, 2 % silent drops, receipts 0.3–2 s; WhatsApp 500/s, 0.1 % drops, receipts 3–20 s. The legacy consumer is an old build that reads only `card.issued` v1 (scenario 17; `GET /state`).

## 2. API

Prefix `/api/v1/exams/:examId/notifications`; officer = results_officer; admin and service tokens always pass.

| Route — who | Behaviour | Idempotency / errors |
|---|---|---|
| `GET /me` — candidate | Own inbox, status per channel | Own only: no id |
| `GET /campaigns[/:id]`, `…/unreached`, `/summary`, `/settings` — officer, helpdesk | Plan vs actual, fallbacks, cost, 429s | 404 |
| `POST /campaigns`, `POST /campaigns/:id/reconcile`, `PUT /settings` — officer | Configure a revision (never sends); reconcile now; settings | 201 then 200; 404 |
| `GET /alerts` — staff; `POST /alerts/:id/ack` — controller, finance, scanning_ops, results_officer, key_expert | Stored `ops.alert`s | Second ack `alreadyAcked` |
| `POST /api/v1/webhooks/sms`, `/whatsapp` — public, HMAC | Receipt by `clientRef` | 401 signature; unknown, late: 200 |
| `GET /internal/exams/:examId/invariants` — service | NOTIF-1..7 | — |

## 3. Events and jobs

Retry waits 1 s, 5 s, 20 s, 60 s, 300 s; 8 attempts; then `<queue>.dlq`; an unknown-version, unparseable or wrong-lane message goes there at once.

| Consumed (`q.notifications.inputs`, `.results`) | Twice / late / reordered / old version |
|---|---|
| `exam.created`, `application.completed`, `seat.assigned` | Upsert; an older contact record never overwrites; `seat.assigned` acknowledged, no effect |
| `card.issued` (v1 upcast) | One SMS per (candidate, card version): high-water mark plus unique key; stale version silent; a queued notice a newer card supersedes is suppressed; first issue silent unless `notifyCardReady` |
| `payment.refunded`, `ops.alert` | One notice per `refundRef`; alert stored once, critical also one SMS to on-call (≤ 30 per 10 exam-minutes) |
| `result.rows` | Idempotent per page; no notification yet; a late page re-opens planning; later revisions keep changed candidates |
| `result.published`, `result.revision_withdrawn` | Publication is the only trigger (repeat: no-op); withdrawal drops unpublished targets, after publication only a warning |

Emits `campaign.completed` (once), `ops.alert` (`NOTIFY_CAPACITY_SHORTFALL`, `NOTIFY_WITHDRAWAL_AFTER_PUBLISH`). Jobs (worker, no inbox; send jobs have deterministic ids): `jobs.notify.plan` (2,000 targets a chunk), `jobs.notify.sms`, `jobs.notify.whatsapp` (prefetch 50; cards and alerts priority 9, bulk 1). Vendor refusal, or no token in 30 s: republished (confirmed) to a retry tier of max(Retry-After, lane pause, 1 s) ≤ 20 s, then acked.

## 4. Data and DB-enforced invariants

| Mechanism ([`schema.ts`](../../services/notifications/schema.ts)) | Makes impossible |
|---|---|
| Unique `dedupe_key` (`result:<rev>:<cand>`, `card:<cand>:v<n>`, `refund:<ref>`); unique (campaign, candidate) | Two notifications for one fact |
| `deliveries` PK (notification, channel); unique (channel, vendor id) | Two sends on a channel; a shared vendor id (reuse is stored suffixed) |
| Reserve-first insert; only `REJECTED` re-reserves (D9 says "releases"; the row is kept to count attempts) | A second send after an ambiguous outcome |
| CHECKs: SENT needs vendor id; DELIVERED needs receipt time; INAPP always DELIVERED; ACTIVE or COMPLETE needs `published_at` | Delivery without evidence; an unpublished campaign running |
| Conditional UPDATEs along [`ladder.ts`](../../services/notifications/ladder.ts) | Illegal states; two `campaign.completed` |

## 5. Failure behaviour

| Failure | Behaviour |
|---|---|
| Crash after reserving; reply lost after the vendor accepted | RESERVED/UNKNOWN, never re-sent on that channel; a receipt or the time-out settles it |
| Silent SMS drop | After the time-out (exam clock; SMS 120 s, WhatsApp 600 s): WhatsApp, then the inbox, each step committed with the state change; a late receipt still upgrades |
| Vendor 429, 503, refused | REJECTED, requeued; a Redis circuit pauses the lane for all replicas (≤ 10 s); Redis down: no token, no call |
| Redelivery, killed or racing replicas; early, twice or unknown receipt | Reserve-first, deterministic job ids, `SKIP LOCKED`, sweeper for lost escalations; receipts matched by `clientRef` |
| Missing pages; planner crash | Completion waits for all pages or 20 s after publication; one transaction per chunk |

## 6. Invariant checks

| Check (assessment invariant) | Proof |
|---|---|
| NOTIF-1 one notification per fact, ≤ 1 send row per channel (9: not twice on a channel) | [flows](../../tests/integration/notifications-flows.test.ts) "the database refuses", "notified exactly once" |
| NOTIF-2 every target of a COMPLETE campaign DELIVERED or INAPP (9: at least one channel) | flows "a silently dropped SMS is found"; [pipeline](../../tests/integration/notifications-pipeline.test.ts) "every candidate is reached" |
| NOTIF-3 no duplicate channel row or vendor id (9) | [property](../../tests/property/notifications-delivery.test.ts); pipeline "a worker replica dying" |
| NOTIF-4 SMS ≤ cap in any sliding second (scenario 13) | [limiter](../../tests/integration/notifications-limiter.test.ts) "three replicas"; [sms-sim](../../tests/integration/sms-sim-vendor.test.ts) "never accepts more than the cap" |
| NOTIF-5 nothing before `result.published` (6) | flows "rows alone create no notification" |
| NOTIF-6 `campaign.completed` once; NOTIF-7 REACHED ⇔ evidence | flows "a page arriving after completion", "turn red on corrupted data" |
| Revision notice to changed candidates only (7); superseded card notice suppressed, the new text says the earlier card is invalid (8); own inbox only (10) | flows "notifies ONLY candidates whose outcome changed", "newer card supersedes", "see only their own" |

Property: fast-check (35 histories, `NOTIF_PROP_RUNS`; 400 passed): random sequences of 1–22 actions on 1–5 notifications against a real database and a fake-vendor oracle: sends, redeliveries, racing replicas, crashes before and after the vendor call, refusals, lost and timed-out calls, odd receipts, clock ticks, sweeps. Per step: ≤ 1 accepted send per channel, legal transitions, NOTIF-1/3/7; at the end all reached. Three injected bugs made it fail. 98 tests in 11 files, incl. [legacy](../../tests/integration/notifications-legacy-consumer.test.ts) (strict v1 parser, v2 dead-lettered).

## 7. Measured numbers

Test runs, Apple M5 (16 GB), Postgres, RabbitMQ, Redis in Docker; service, three replicas and simulators share one Node 20 loop on a shared machine (load 17–27): ranges read idle to loaded.

| What | Result |
|---|---|
| **20,000 targets, real pipeline** (5 Dec, the fixture of the load test: publication, planner, both vendor simulators, receipts, escalation) | window scaled to 40 s: 3,600 SMS (100/s cap) and 16,400 WhatsApp planned; planning done 12 s after publication; **all 20,000 reached, 74 s after publication** (the 34 s beyond the window are the receipt time-outs); 83 SMS and 15 WhatsApp sends got no receipt (2.3% and 0.1%, the vendors' configured drop rates) and were reached another way; no open alert |
| 1 lakh targets, no broker | ingest 8.9–21.7k rows/s; plan 3.2–6.7k notifications/s, first send 0.3–0.6 s; reconciler 3.1–7.7k escalations/s; 9 lakh extrapolated: plan 135–281 s |
| 600 targets, 5 s window, 3 replicas | SMS 94/s idle, 58–82/s loaded, vendor peak ≤ 100/s, 429s 5–32; fallbacks = drops (9–18; one starved run +16 late receipts); 0 duplicates |
| 1,500 targets, 2 s window | SMS 97/s; WhatsApp 280–293/s idle, 62–148/s loaded (one CPU-bound process) |
| Back-pressure; outage; dedupe | 9–26 × 429, none lost; all reached ≈ 4 s after recovery; 100 card announcements → 25 SMS; killed replica: 350–364 runs → 300 accepts, 0 duplicates |
| One worker; simulators alone | 216–650 sends/s (vendor in-process); simulators ≈ 2.6–3.4k accepted req/s (ad-hoc Go generator) |

Unmeasured: a 9-lakh run, separate worker and vendor processes, real vendor latency.

## 8. Operations

Env: kernel (`ROLE`, `PORT`, `DATABASE_URL`, `REDIS_URL`, `AMQP_URL`, `PUBLIC_BASE_URL`, `SERVICE_URL_<SERVICE>`, `WEBHOOK_SECRET` shared with the simulators); `SMS_RATE` 100, `WA_RATE` 500, `SMS_BUCKET_FACTOR`, `WA_BUCKET_FACTOR`, `SMS_PRICE_PAISE` 18, `WA_PRICE_PAISE` 55, `SMS_RECEIPT_TIMEOUT_SEC` 120, `WA_RECEIPT_TIMEOUT_SEC` 600, `VENDOR_TIMEOUT_MS`, `MAX_TOKEN_WAIT_MS`, `RESULT_WINDOW_SECONDS` (1,800), `PLAN_CHUNK`, `ROWS_GRACE_SEC`, `ALERT_SMS_BUDGET`, `ONCALL_PHONE`, `SMS_VENDOR_URL`, `WHATSAPP_VENDOR_URL`, `WEBHOOK_CALLBACK_BASE`; simulators `NOTIFICATIONS_WEBHOOK_URL`.

Scale: `notifications` (api) serves HTTP and inputs; `notify-worker` runs results, planner, sends and the reconciler (1 s, Redis-exclusive, exam clock; sweeper every 30 ticks). N copies are safe; the bucket is shared (95/s + burst 5 = 100).

**First to break at 9 lakh in 30 minutes:** (1) arithmetic: 100/s × 1,800 s = 1,80,000, a fifth; all-SMS takes 2.5 h (₹1,62,000), so everyone past ⌊100 × window × 0.9⌋ = 1,62,000 goes to WhatsApp: 7,38,000 ÷ 475/s ≈ 1,554 s, the SMS lane 1,705 s at 95/s, ₹4,35,060 in all; (2) worker CPU: 475/s needs about 3 `notify-worker` copies at the loaded rate; (3) receipt time-outs: the SMS lane's last drops are noticed 120 s later, ≈ 30 s past the window (`smsReceiptTimeoutSec` 60: ≈ 1,765 s), each fallback ₹0.55 dearer; (4) an infeasible window raises `NOTIFY_CAPACITY_SHORTFALL`.

Watch: `ph_notify_*` counters (sends, receipts, escalations, completed campaigns), `ph_messages_total`; `.dlq` of `jobs.notify.*` and `q.notifications.*`; `GET /campaigns/:id`; simulator `/_stats`. Critical alerts from any service SMS the on-call phone.

## 9. Known limits and next steps

- A lost primary send job is repaired only by `reconcile {requeueUnsent}`; the sweeper covers lost escalations only.
- A contact must exist before the send, else inbox only; a receipt lost in downtime becomes a costly fallback (no vendor status API).
- Staff views scan the campaign, uncached. Contract additions: none.
- Next: a 9-lakh run with separate workers and vendors.
