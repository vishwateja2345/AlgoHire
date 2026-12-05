# Event & queue catalogue

> Generated from `libs/contracts` by `npm run docs:events` — do not edit by hand. The zod schemas in the contracts are the single source of truth: services validate every message they emit and every message they receive against them.

## 1. Conventions

**Envelope** (every message, event or job):

```ts
{
  id: string;            // uuid of the logical message; identical across dual-published versions and redeliveries
  type: string;          // "card.issued" for events, queue name for jobs
  version: number;       // payload schema version
  examId: string;        // exam namespace (isolates scenarios, years, tests)
  occurredAt: string;    // ISO time on the EXAM clock of the producer
  producer: string;      // service name
  traceId: string;       // one id follows a request/job/event across every service
  causationId?: string;  // id of the message whose handling produced this one
  key?: string;          // aggregate hint (candidate id, run id)
  payload: ...;          // see catalogue
}
```

**Exchanges.** `ph.events` (topic, durable): domain events, routing key `<type>.v<version>`. `ph.jobs` (direct, durable): work for workers, routing key = queue name. All queues are durable, messages persistent, publishes use broker confirms.

**Producing (transactional outbox).** A service never publishes from business code. State change and event are written in ONE database transaction (`outbox` table); a relay (one leader per service database, elected with a Postgres advisory lock, woken by `LISTEN/NOTIFY`) publishes rows and marks them published **after** the broker confirmed them. A crash between "state" and "event" is impossible; a crash after publishing causes a duplicate, never a loss.

**Consuming (inbox).** Each consumer handles a message inside a transaction that also inserts `(consumer, message id)` into its `inbox`. A redelivered or duplicated message is a no-op, so effects are exactly-once on at-least-once delivery. Handlers must additionally tolerate **late and out-of-order** messages: aggregates carry monotonic versions (`assignmentVersion`, `photo.version`, card `version`, result `revision`) and only newer ones are applied.

**Retry & dead letters.** A failing handler does not block the queue: the message is republished to a TTL tier queue `<queue>.retry.<n>` and returns to `<queue>` when the TTL expires.

| tier | wait |
|---|---|
| `.retry.1` | 1 s |
| `.retry.2` | 5 s |
| `.retry.3` | 20 s |
| `.retry.4` | 60 s |
| `.retry.5` | 300 s |

After 8 attempts — or immediately for a *permanent* error (payload fails its schema, unknown version, business rule that can never succeed) — the message is parked in `<queue>.dlq` with `x-error`, `x-attempt` and `x-original-queue` headers. Nothing is dropped. Operators inspect (`GET /api/v1/ops/dlq/:queue`) and redrive (`POST /api/v1/ops/dlq/:queue/redrive`) once the cause is fixed.

**Back-pressure.** Consumers use a bounded `prefetch` (small for heavy work, so urgent messages are picked next); vendor-bound work additionally takes tokens from a Redis token bucket shared by every replica, and waits (queued, not lost) when the vendor cap is reached.

**Priorities.** Queues marked *priority* are classic priority queues (0–9). Re-issued admit cards are published with priority 9 and overtake bulk chunks (priority 1).

**Versioning (expand / contract).** Routing keys carry the schema version. A consumer binds exactly the versions it understands and **upcasts** older payloads to the current shape. For a breaking change the producer emits the new version and — during the migration window — also **dual-publishes** the older version (downcast from the new one) so services still running old code keep working side by side with upgraded ones; the same event id travels on both routing keys, and the copy carries the AMQP header `x-downcast-from: <version of the original>`. A consumer that also binds the original version **ignores the copy** (the copy is lossy and would race the original for the inbox row of the shared id); a consumer pinned to the old version, and the ledger (which keeps every version), take it. An old producer's genuine old-version message has no such header and is upcast and processed as usual. The older version is *retired* only when no live consumer still depends on it (`POST /api/v1/ops/event-versions/retire` answers `409 VERSION_STILL_IN_USE` with the blockers). Consumers announce the versions they bind in Redis every 10 s; `GET /api/v1/ops/event-versions` shows the matrix. A producer's relay reads the dual-publish setting at most once a second, so an event published in the first second after switching it (or after retiring a version) may still follow the old setting. Worked example: `card.issued` v1 (`centre: string`, `shift: number`) → v2 (structured `centre`, `shift`, accommodations), exercised by scenario 17 with a legacy consumer pinned to v1.

**History.** The `ledger` service consumes `#` (every type, every version) into an append-only `event_log`. Read models are rebuilt by replaying it (`GET /api/v1/history/events`, upcast to the current shape, one row per logical event), and a trace id reconstructs a whole request (`GET /api/v1/history/trace/:traceId`).

## 2. Queues

| queue | owner | kind | prefetch | priority | binds | purpose |
|---|---|---|---|---|---|---|
| `q.applications.payments` | applications | events | 20 | — | `payment.captured.v1` `payment.waived.v1` | Marks applications complete when the fee is captured or waived. |
| `q.payments.inputs` | payments | events | 20 | — | `exam.created.v1` `application.submitted.v1` `objection.batch_submitted.v1` `objection.decided.v1` | Opens fee obligations, waivers and refunds. |
| `q.allocation.inputs` | allocation | events | 10 | — | `exam.created.v1` `application.completed.v1` `application.withdrawn.v1` | Allocation keeps its own copy of eligible applicants. |
| `q.admitcards.inputs` | admitcards | events | 10 | — | `exam.created.v1` `application.completed.v1` `application.photo_updated.v1` `application.withdrawn.v1` `seat.assigned.v1` `seat.released.v1` `centre.upserted.v1` | Admit card inputs: candidate data, photo changes, seat changes. |
| `q.scanning.inputs` | scanning | events | 10 | — | `exam.created.v1` `seat.assigned.v1` `seat.released.v1` | Roll number to candidate/centre/shift map used to validate attendance and sheets. |
| `q.keys.inputs` | keys | events | 20 | — | `exam.created.v1` `payment.captured.v1` `seat.assigned.v1` | Objection fee confirmations and the roll number -> shift map objections need. |
| `q.scoring.keys` | scoring | events | 1 | — | `exam.created.v1` `key.version_published.v1` `key.finalised.v1` | Key versions (ordered handling; starts the re-score saga). |
| `q.scoring.sheets` | scoring | events | 20 | — | `sheet.read.v1` `sheet.flagged.v1` `sheet.cleared.v1` `sheet.voided.v1` | Sheets to score; scoring workers scale on this queue. |
| `q.scoring.results` | scoring | events | 5 | — | `result.revision_staged.v1` `result.published.v1` | Which normalisation runs results published: a candidate sees the normalised marks of a FINAL run only once it is published. |
| `q.results.inputs` | results | events | 10 | — | `exam.created.v1` `application.completed.v1` `post.defined.v1` `marks.published.v1` `norm.completed.v1` `key.version_published.v1` `key.finalised.v1` `lookup.revision_ready.v1` | Marks, candidates and posts used to build merit lists. |
| `q.lookup.cards` | lookup | events | 20 | — | `card.queued.v1` `card.issued.v1` `card.issued.v2` `card.invalidated.v1` `cards.run_progress.v1` `cards.run_completed.v1` `centre.upserted.v1` | Admit card status + QR verification read model. |
| `q.lookup.results` | lookup | events | 10 | — | `exam.created.v1` `application.completed.v1` `result.revision_staged.v1` `result.rows.v1` `result.published.v1` `result.revision_withdrawn.v1` | Result lookup read model (staged sealed until publishAt). |
| `q.lookup.timeline` | lookup | events | 20 | — | `application.submitted.v1` `application.completed.v1` `payment.captured.v1` `payment.waived.v1` `payment.refunded.v1` `seat.assigned.v1` `card.issued.v1` `card.issued.v2` `card.invalidated.v1` `attendance.recorded.v1` `sheet.read.v1` `sheet.flagged.v1` `sheet.cleared.v1` `sheet.voided.v1` `sheet.unreadable.v1` `objection.filed.v1` `objection.decided.v1` `result.published.v1` | Per-candidate timeline for the helpdesk ("where is my admit card", "why did my marks change"). |
| `q.notifications.inputs` | notifications | events | 20 | — | `exam.created.v1` `application.completed.v1` `card.issued.v1` `card.issued.v2` `payment.refunded.v1` `ops.alert.v1` `seat.assigned.v1` | Contacts and triggers for candidate notifications and operator alerts. |
| `q.notifications.results` | notifications | events | 10 | — | `result.rows.v1` `result.published.v1` `result.revision_withdrawn.v1` | Result campaign targets and the publication trigger. |
| `q.departments.inputs` | departments | events | 10 | — | `exam.created.v1` `selection.revised.v1` | Selection lists to deliver to departments. |
| `q.ledger.all` | ledger | events | 100 | — | `#` | Every event of every version: the append-only history used for audit, trace and read-model rebuilds. |
| `q.legacy.cards` | legacy-consumer | events | 10 | — | `card.issued.v1` | Simulates a not-yet-upgraded consumer pinned to card.issued v1. |
| `jobs.allocation.run` | allocation | jobs | 1 | — | `jobs.allocation.run` (direct) | Full / top-up / cancel-move allocation operations. |
| `jobs.cards.plan` | admitcards | jobs | 1 | — | `jobs.cards.plan` (direct) | Plans a bulk card run into chunks. |
| `jobs.cards.render` | admitcards | jobs | 2 | yes (0–9) | `jobs.cards.render` (direct) | Renders admit card PDFs. Reissues use a higher priority than bulk chunks and overtake them. |
| `jobs.scan.read` | scanning | jobs | 4 | — | `jobs.scan.read` (direct) | Decode one uploaded sheet image (OMR). |
| `jobs.scoring.rescore` | scoring | jobs | 1 | — | `jobs.scoring.rescore` (direct) | Score a chunk of sheets against a key version. |
| `jobs.scoring.normalise` | scoring | jobs | 1 | — | `jobs.scoring.normalise` (direct) | Compute normalised marks for a run. |
| `jobs.payments.verify` | payments | jobs | 10 | — | `jobs.payments.verify` (direct) | Ask the gateway for the authoritative status of an intent. |
| `jobs.payments.refund` | payments | jobs | 10 | — | `jobs.payments.refund` (direct) | Execute one refund (idempotent on its reference). |
| `jobs.notify.plan` | notifications | jobs | 1 | — | `jobs.notify.plan` (direct) | Expand a campaign into per-candidate sends. |
| `jobs.notify.sms` | notifications | jobs | 50 | yes (0–9) | `jobs.notify.sms` (direct) | Send via the SMS vendor (rate limited to the vendor cap). |
| `jobs.notify.whatsapp` | notifications | jobs | 50 | yes (0–9) | `jobs.notify.whatsapp` (direct) | Send via WhatsApp. |
| `jobs.results.stage` | results | jobs | 1 | — | `jobs.results.stage` (direct) | Compute and stage a result revision. |

Every queue above also has `<queue>.retry.1..5` and `<queue>.dlq`. Job payloads are private to the owning service (they carry ids, not data; the data lives in the owner's database).

## 3. Event catalogue

| event | current version | producer | bulk (`items[]`) | consumers |
|---|---|---|---|---|
| [`exam.created`](#examcreated) | v1 | applications | — | `q.payments.inputs`, `q.allocation.inputs`, `q.admitcards.inputs`, `q.scanning.inputs`, `q.keys.inputs`, `q.scoring.keys`, `q.results.inputs`, `q.lookup.results`, `q.notifications.inputs`, `q.departments.inputs`, `q.ledger.all` |
| [`application.submitted`](#applicationsubmitted) | v1 | applications | — | `q.payments.inputs`, `q.lookup.timeline`, `q.ledger.all` |
| [`application.completed`](#applicationcompleted) | v1 | applications | yes | `q.allocation.inputs`, `q.admitcards.inputs`, `q.results.inputs`, `q.lookup.results`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all` |
| [`application.photo_updated`](#applicationphoto_updated) | v1 | applications | — | `q.admitcards.inputs`, `q.ledger.all` |
| [`application.withdrawn`](#applicationwithdrawn) | v1 | applications | — | `q.allocation.inputs`, `q.admitcards.inputs`, `q.ledger.all` |
| [`payment.captured`](#paymentcaptured) | v1 | payments | — | `q.applications.payments`, `q.keys.inputs`, `q.lookup.timeline`, `q.ledger.all` |
| [`payment.waived`](#paymentwaived) | v1 | payments | — | `q.applications.payments`, `q.lookup.timeline`, `q.ledger.all` |
| [`payment.failed`](#paymentfailed) | v1 | payments | — | `q.ledger.all` |
| [`payment.refunded`](#paymentrefunded) | v1 | payments | — | `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all` |
| [`payment.disputed`](#paymentdisputed) | v1 | payments | — | `q.ledger.all` |
| [`centre.upserted`](#centreupserted) | v1 | allocation | yes | `q.admitcards.inputs`, `q.lookup.cards`, `q.ledger.all` |
| [`seat.assigned`](#seatassigned) | v1 | allocation | yes | `q.admitcards.inputs`, `q.scanning.inputs`, `q.keys.inputs`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all` |
| [`seat.released`](#seatreleased) | v1 | allocation | yes | `q.admitcards.inputs`, `q.scanning.inputs`, `q.ledger.all` |
| [`centre.cancelled`](#centrecancelled) | v1 | allocation | — | `q.ledger.all` |
| [`allocation.run_completed`](#allocationrun_completed) | v1 | allocation | — | `q.ledger.all` |
| [`card.queued`](#cardqueued) | v1 | admitcards | yes | `q.lookup.cards`, `q.ledger.all` |
| [`card.issued`](#cardissued) | v2 | admitcards | yes | `q.lookup.cards`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all` |
| [`card.invalidated`](#cardinvalidated) | v1 | admitcards | yes | `q.lookup.cards`, `q.lookup.timeline`, `q.ledger.all` |
| [`cards.run_progress`](#cardsrun_progress) | v1 | admitcards | — | `q.lookup.cards`, `q.ledger.all` |
| [`cards.run_completed`](#cardsrun_completed) | v1 | admitcards | — | `q.lookup.cards`, `q.ledger.all` |
| [`batch.completed`](#batchcompleted) | v1 | scanning | — | `q.ledger.all` |
| [`sheet.read`](#sheetread) | v1 | scanning | — | `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all` |
| [`sheet.unreadable`](#sheetunreadable) | v1 | scanning | — | `q.lookup.timeline`, `q.ledger.all` |
| [`sheet.corrupt`](#sheetcorrupt) | v1 | scanning | — | `q.ledger.all` |
| [`sheet.flagged`](#sheetflagged) | v1 | scanning | — | `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all` |
| [`sheet.cleared`](#sheetcleared) | v1 | scanning | — | `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all` |
| [`sheet.voided`](#sheetvoided) | v1 | scanning | — | `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all` |
| [`attendance.recorded`](#attendancerecorded) | v1 | scanning | yes | `q.lookup.timeline`, `q.ledger.all` |
| [`key.version_published`](#keyversion_published) | v1 | keys | — | `q.scoring.keys`, `q.results.inputs`, `q.ledger.all` |
| [`key.finalised`](#keyfinalised) | v1 | keys | — | `q.scoring.keys`, `q.results.inputs`, `q.ledger.all` |
| [`objection.batch_submitted`](#objectionbatch_submitted) | v1 | keys | — | `q.payments.inputs`, `q.ledger.all` |
| [`objection.filed`](#objectionfiled) | v1 | keys | yes | `q.lookup.timeline`, `q.ledger.all` |
| [`objection.decided`](#objectiondecided) | v1 | keys | yes | `q.payments.inputs`, `q.lookup.timeline`, `q.ledger.all` |
| [`rescore.started`](#rescorestarted) | v1 | scoring | — | `q.ledger.all` |
| [`rescore.completed`](#rescorecompleted) | v1 | scoring | — | `q.ledger.all` |
| [`norm.completed`](#normcompleted) | v1 | scoring | — | `q.results.inputs`, `q.ledger.all` |
| [`marks.published`](#markspublished) | v1 | scoring | yes | `q.results.inputs`, `q.ledger.all` |
| [`post.defined`](#postdefined) | v1 | departments | yes | `q.results.inputs`, `q.ledger.all` |
| [`result.revision_staged`](#resultrevision_staged) | v1 | results | — | `q.scoring.results`, `q.lookup.results`, `q.ledger.all` |
| [`result.rows`](#resultrows) | v1 | results | yes | `q.lookup.results`, `q.notifications.results`, `q.ledger.all` |
| [`result.published`](#resultpublished) | v1 | results | — | `q.scoring.results`, `q.lookup.results`, `q.lookup.timeline`, `q.notifications.results`, `q.ledger.all` |
| [`result.revision_withdrawn`](#resultrevision_withdrawn) | v1 | results | — | `q.lookup.results`, `q.notifications.results`, `q.ledger.all` |
| [`selection.revised`](#selectionrevised) | v1 | results | — | `q.departments.inputs`, `q.ledger.all` |
| [`lookup.revision_ready`](#lookuprevision_ready) | v1 | lookup | — | `q.results.inputs`, `q.ledger.all` |
| [`campaign.completed`](#campaigncompleted) | v1 | notifications | — | `q.ledger.all` |
| [`ops.alert`](#opsalert) | v1 | any | — | `q.notifications.inputs`, `q.ledger.all` |

### exam.created

A new exam cycle exists. Every service creates its exam-scoped state from this event.

*Producer:* applications · *Routing key:* `exam.created.v1` · *Consumers:* `q.payments.inputs`, `q.allocation.inputs`, `q.admitcards.inputs`, `q.scanning.inputs`, `q.keys.inputs`, `q.scoring.keys`, `q.results.inputs`, `q.lookup.results`, `q.notifications.inputs`, `q.departments.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  name: string;
  shortName: string;
  year: int;
  shifts: {
    id: int;
    label: string;
    date: string;
    startTime: string;
    endTime: string;
  }[];
  applicationOpensAt: string;
  applicationClosesAt: string;
  feePaise: int;
  objectionFeePaise: int;
  questionsPerShift: int;
  options: string[];
  marking: {
    correct: int;
    wrong: int;
    blank: int;
  };
}
```

### application.submitted

A candidate submitted an application and now owes the fee (or claims a waiver).

*Producer:* applications · *Routing key:* `application.submitted.v1` · *Consumers:* `q.payments.inputs`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  candidateId: string;
  rollNo: string;
  name: string;
  submittedAt: string;
  waiverClaim: {
    category: string;
    certificateNo: string;
  } | null;
}
```

### application.completed

Application is complete (fee paid or waived). Carries everything downstream services need about the candidate.

*Producer:* applications · *Routing key:* `application.completed.v1` · *Consumers:* `q.allocation.inputs`, `q.admitcards.inputs`, `q.results.inputs`, `q.lookup.results`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  items: {
    candidateId: string;
    rollNo: string;
    name: string;
    dob: string;
    phone: string;
    email: string;
    category: string;
    needs: {
      groundFloor: boolean;
      scribe: boolean;
    };
    districtPrefs: string[];
    postPrefs: string[];
    submittedAt: string;
    photo: {
      key: string;
      version: int;
      sha256: string;
    };
    waived: boolean;
  }[];
}
```

### application.photo_updated

A candidate replaced their photo; any admit card built from the old photo must be replaced.

*Producer:* applications · *Routing key:* `application.photo_updated.v1` · *Consumers:* `q.admitcards.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  candidateId: string;
  rollNo: string;
  photo: {
    key: string;
    version: int;
    sha256: string;
  };
  updatedAt: string;
}
```

### application.withdrawn

An application was withdrawn or disqualified; its seat and admit card must be released.

*Producer:* applications · *Routing key:* `application.withdrawn.v1` · *Consumers:* `q.allocation.inputs`, `q.admitcards.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  candidateId: string;
  rollNo: string;
  reason: string;
}
```

### payment.captured

Money was captured for an intent. Emitted exactly once per intent.

*Producer:* payments · *Routing key:* `payment.captured.v1` · *Consumers:* `q.applications.payments`, `q.keys.inputs`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  intentId: string;
  purpose: "EXAM_FEE" | "OBJECTION_FEE";
  candidateId: string;
  refId: string | null;
  amountPaise: int;
  gatewayRef: string;
  capturedAt: string;
}
```

### payment.waived

The exam fee was waived for an eligible applicant.

*Producer:* payments · *Routing key:* `payment.waived.v1` · *Consumers:* `q.applications.payments`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  candidateId: string;
  reason: string;
  policyVersion: int;
  waivedAt: string;
}
```

### payment.failed

The gateway reported a definitive failure for an intent; the candidate may start a new attempt.

*Producer:* payments · *Routing key:* `payment.failed.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  intentId: string;
  candidateId: string;
  purpose: "EXAM_FEE" | "OBJECTION_FEE";
  reason: string;
}
```

### payment.refunded

A refund was issued. Emitted exactly once per refund reference.

*Producer:* payments · *Routing key:* `payment.refunded.v1` · *Consumers:* `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  refundRef: string;
  candidateId: string;
  refId: string | null;
  reason: "OBJECTION_UPHELD" | "DUPLICATE_CHARGE";
  amountPaise: int;
  gatewayRef: string;
  refundedAt: string;
}
```

### payment.disputed

Callback and status query disagree in a way that cannot be resolved automatically; finance must review.

*Producer:* payments · *Routing key:* `payment.disputed.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  intentId: string;
  candidateId: string;
  detail: string;
}
```

### centre.upserted

Centres were created or changed (capacity, status).

*Producer:* allocation · *Routing key:* `centre.upserted.v1` · *Consumers:* `q.admitcards.inputs`, `q.lookup.cards`, `q.ledger.all`

```ts
// v1 (current)
{
  items: {
    centreId: string;
    name: string;
    district: string;
    address: string;
    seatsPerShift: int;
    groundSeats: int;
    scribeSlots: int;
    status: "ACTIVE" | "CANCELLED";
  }[];
}
```

### seat.assigned

Candidates hold a seat (new or moved). assignmentVersion increases on every move.

*Producer:* allocation · *Routing key:* `seat.assigned.v1` · *Consumers:* `q.admitcards.inputs`, `q.scanning.inputs`, `q.keys.inputs`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  kind: "FULL" | "TOPUP" | "CANCEL_MOVE" | "MANUAL";
  items: {
    candidateId: string;
    rollNo: string;
    centreId: string;
    shift: int;
    seatNo: int;
    ground: boolean;
    scribe: boolean;
    assignmentVersion: int;
    fallback: boolean;
    previous: {
      centreId: string;
      shift: int;
      seatNo: int;
    } | null;
  }[];
}
```

### seat.released

A seat was freed (withdrawal, or the candidate could not be re-seated after a centre cancellation / full replacement).

*Producer:* allocation · *Routing key:* `seat.released.v1` · *Consumers:* `q.admitcards.inputs`, `q.scanning.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  items: {
    candidateId: string;
    rollNo: string;
    centreId: string;
    shift: int;
    seatNo: int;
    reason: string;
    assignmentVersion?: int;
  }[];
}
```

### centre.cancelled

A centre cancelled; its candidates are being moved by a CANCEL_MOVE operation.

*Producer:* allocation · *Routing key:* `centre.cancelled.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  centreId: string;
  reason: string;
  operationId: string;
  affected: int;
}
```

### allocation.run_completed

An allocation operation finished. Digests make runs comparable: same input => same output digest.

*Producer:* allocation · *Routing key:* `allocation.run_completed.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  kind: "FULL" | "TOPUP" | "CANCEL_MOVE";
  seed: string;
  inputDigest: string;
  outputDigest: string;
  assigned: int;
  unallocated: int;
  fallbackCount: int;
  moved: int;
  durationMs: int;
}
```

### card.queued

Cards are waiting for generation; ordinal is the candidate position in the run (for "where is mine").

*Producer:* admitcards · *Routing key:* `card.queued.v1` · *Consumers:* `q.lookup.cards`, `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  items: {
    candidateId: string;
    rollNo: string;
    ordinal: int;
  }[];
}
```

### card.issued

Admit cards were generated and stored. v2 carries structured centre and shift (v1: plain strings).

*Producer:* admitcards · *Routing key:* `card.issued.v2` · *Consumers:* `q.lookup.cards`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all`

```ts
// v2 (current)
{
  items: {
    candidateId: string;
    rollNo: string;
    version: int;
    token: string;
    objectKey: string;
    runId: string | null;
    centre: {
      id: string;
      name: string;
      district: string;
      address: string;
    };
    shift: {
      id: int;
      label: string;
      date: string;
      startTime: string;
      endTime: string;
    };
    seatNo: int;
    accommodations: {
      groundFloor: boolean;
      scribe: boolean;
    };
    photoVersion: int;
    urgent: boolean;
    issuedAt: string;
  }[];
}
```

Older version v1 — upcast to v2 by the consumer, downcast by the producer while dual-publishing; consumers bound: `q.lookup.cards`, `q.lookup.timeline`, `q.notifications.inputs`, `q.ledger.all`, `q.legacy.cards`:

```ts
{
  items: {
    candidateId: string;
    rollNo: string;
    version: int;
    token: string;
    objectKey: string;
    centre: string;
    shift: int;
    seatNo: int;
    issuedAt: string;
  }[];
}
```

### card.invalidated

A card version is no longer valid (replaced or withdrawn). Its QR code must show invalid everywhere.

*Producer:* admitcards · *Routing key:* `card.invalidated.v1` · *Consumers:* `q.lookup.cards`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  items: {
    candidateId: string;
    rollNo: string;
    version: int;
    token: string;
    reason: "SEAT_CHANGED" | "PHOTO_UPDATED" | "WITHDRAWN" | "REISSUED";
    invalidatedAt: string;
  }[];
}
```

### cards.run_progress

Throttled progress of a bulk card run (lookup shows "your card is N-th in the queue").

*Producer:* admitcards · *Routing key:* `cards.run_progress.v1` · *Consumers:* `q.lookup.cards`, `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  total: int;
  done: int;
  failed: int;
  ratePerSec: number;
  state: "RUNNING" | "COMPLETED";
}
```

### cards.run_completed

Every candidate of the run has a valid card.

*Producer:* admitcards · *Routing key:* `cards.run_completed.v1` · *Consumers:* `q.lookup.cards`, `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  total: int;
  done: int;
  failed: int;
  durationMs: int;
}
```

### batch.completed

A hub batch has every declared sheet stored.

*Producer:* scanning · *Routing key:* `batch.completed.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  hubId: string;
  batchId: string;
  expected: int;
  stored: int;
  duplicatesIgnored: int;
}
```

### sheet.read

A sheet was decoded by machine or transcribed by a human. Source of truth for scoring. `rev` (optional) is the per-sheet revision shared with sheet.flagged/cleared/voided: apply an event only if its rev is higher than the last one applied for that sheet.

*Producer:* scanning · *Routing key:* `sheet.read.v1` · *Consumers:* `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  sheetId: string;
  candidateId: string;
  rollNo: string;
  shift: int;
  responses: string;
  imageKey: string;
  imageSha256: string;
  readBy: "OMR" | "HUMAN";
  hubId: string;
  reviewId: string | null;
  rev?: int;
}
```

### sheet.unreadable

Machine reading failed; the sheet is in the human review queue.

*Producer:* scanning · *Routing key:* `sheet.unreadable.v1` · *Consumers:* `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  sheetId: string;
  rollNo: string;
  reviewId: string;
  reason: string;
}
```

### sheet.corrupt

The uploaded bytes are not a valid image; quarantined and a rescan is requested.

*Producer:* scanning · *Routing key:* `sheet.corrupt.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  sheetId: string;
  rollNo: string;
  hubId: string;
  batchId: string;
  reason: string;
  imageKey: string;
}
```

### sheet.flagged

A sheet must not be scored until a human decides (absent candidate, conflicting upload...).

*Producer:* scanning · *Routing key:* `sheet.flagged.v1` · *Consumers:* `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  sheetId: string;
  candidateId: string;
  rollNo: string;
  reason: "ABSENT_CONFLICT" | "CONFLICTING_UPLOAD" | "NOT_ALLOCATED";
  detail: string;
  rev?: int;
}
```

### sheet.cleared

A flag was resolved in favour of the sheet; it may be scored again.

*Producer:* scanning · *Routing key:* `sheet.cleared.v1` · *Consumers:* `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  sheetId: string;
  candidateId: string;
  rollNo: string;
  rev?: int;
}
```

### sheet.voided

A sheet is permanently excluded from scoring.

*Producer:* scanning · *Routing key:* `sheet.voided.v1` · *Consumers:* `q.scoring.sheets`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  sheetId: string;
  candidateId: string;
  rollNo: string;
  reason: string;
  rev?: int;
}
```

### attendance.recorded

Effective attendance changed. Last write wins by recordedAt (device time), not by arrival.

*Producer:* scanning · *Routing key:* `attendance.recorded.v1` · *Consumers:* `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  centreId: string;
  items: {
    candidateId: string;
    rollNo: string;
    shift: int;
    status: "PRESENT" | "ABSENT";
    recordedAt: string;
  }[];
}
```

### key.version_published

A full answer key set (all shifts) became available. answers[q-1] is the accepted options joined ("B", "AC") or "!" for a dropped question.

*Producer:* keys · *Routing key:* `key.version_published.v1` · *Consumers:* `q.scoring.keys`, `q.results.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  version: int;
  status: "PROVISIONAL" | "REVISED";
  basedOn: int | null;
  shifts: Record<string, string[]>;
  changes: {
    shift: int;
    q: int;
    before: string;
    after: string;
  }[];
  reason: string;
  publishedAt: string;
}
```

### key.finalised

This key version is final: results may be published against it and no further revision is expected.

*Producer:* keys · *Routing key:* `key.finalised.v1` · *Consumers:* `q.scoring.keys`, `q.results.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  version: int;
  finalisedAt: string;
}
```

### objection.batch_submitted

A candidate filed objections to N questions and owes N x objection fee.

*Producer:* keys · *Routing key:* `objection.batch_submitted.v1` · *Consumers:* `q.payments.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  batchId: string;
  candidateId: string;
  rollNo: string;
  shift: int;
  questions: int[];
  amountPaise: int;
}
```

### objection.filed

Objection fees were paid; the objections are now open for expert review.

*Producer:* keys · *Routing key:* `objection.filed.v1` · *Consumers:* `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  batchId: string;
  items: {
    objectionId: string;
    candidateId: string;
    rollNo: string;
    shift: int;
    q: int;
    claimed: string;
  }[];
}
```

### objection.decided

Objections were decided against a key version. An upheld objection earns exactly one refund.

*Producer:* keys · *Routing key:* `objection.decided.v1` · *Consumers:* `q.payments.inputs`, `q.lookup.timeline`, `q.ledger.all`

```ts
// v1 (current)
{
  keyVersion: int;
  items: {
    objectionId: string;
    batchId: string;
    candidateId: string;
    shift: int;
    q: int;
    upheld: boolean;
    refundPaise: int;
    note: string;
  }[];
}
```

### rescore.started

Scoring against a key version started (initial or because the key changed).

*Producer:* scoring · *Routing key:* `rescore.started.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  keyVersion: int;
  total: int;
  reason: string;
}
```

### rescore.completed

Every eligible sheet has a score for the key version.

*Producer:* scoring · *Routing key:* `rescore.completed.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  runId: string;
  keyVersion: int;
  scored: int;
  durationMs: int;
}
```

### norm.completed

A normalisation run finished for (key version, normalisation spec version).

*Producer:* scoring · *Routing key:* `norm.completed.v1` · *Consumers:* `q.results.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  normRunId: string;
  keyVersion: int;
  specVersion: int;
  final: boolean;
  inputDigest: string;
  eligible: int;
  stats: {
    overall: {
      n: int;
      mean: number;
      sd: number;
    };
    shifts: Record<string, {
      n: int;
      mean: number;
      sd: number;
    }>;
  };
}
```

### marks.published

Per-candidate marks for a normalisation run. Every mark names its sheet image, key version and spec version.

*Producer:* scoring · *Routing key:* `marks.published.v1` · *Consumers:* `q.results.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  normRunId: string;
  keyVersion: int;
  specVersion: int;
  final: boolean;
  items: {
    candidateId: string;
    rollNo: string;
    shift: int;
    sheetId: string;
    imageKey: string;
    imageSha256: string;
    rawX100: int;
    correct: int;
    wrong: int;
    blank: int;
    bonus: int;
    normalisedX100: int;
    explain: {
      prev: {
        keyVersion: int;
        specVersion: int;
        rawX100: int;
        normalisedX100: int;
      };
      rawDeltaX100: int;
      normalisedDeltaX100: int;
      reasons: {
        q: int;
        kind: "ANSWER_CHANGED" | "ALTERNATE_ACCEPTED" | "DROPPED";
        before: string;
        after: string;
        yourAnswer: string;
        deltaX100: int;
      }[];
      normalisation: {
        shift: int;
        prevShiftMean: number;
        prevShiftSd: number;
        shiftMean: number;
        shiftSd: number;
        prevOverallMean: number;
        prevOverallSd: number;
        overallMean: number;
        overallSd: number;
      } | null;
    } | null;
  }[];
}
```

### post.defined

Posts (vacancies) of a department.

*Producer:* departments · *Routing key:* `post.defined.v1` · *Consumers:* `q.results.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  items: {
    postId: string;
    deptId: string;
    deptName: string;
    title: string;
    vacancies: int;
  }[];
}
```

### result.revision_staged

A numbered result revision was computed and sealed. It is invisible until publishAt.

*Producer:* results · *Routing key:* `result.revision_staged.v1` · *Consumers:* `q.scoring.results`, `q.lookup.results`, `q.ledger.all`

```ts
// v1 (current)
{
  revision: int;
  previousRevision: int | null;
  kind: "INITIAL" | "CORRECTION";
  publishAt: string;
  normRunId: string;
  keyVersion: int;
  specVersion: int;
  count: int;
  digest: string;
  reason: string;
  changedCount: int;
}
```

### result.rows

A page of rows of a staged revision (merit rank, marks, selection, explanation).

*Producer:* results · *Routing key:* `result.rows.v1` · *Consumers:* `q.lookup.results`, `q.notifications.results`, `q.ledger.all`

```ts
// v1 (current)
{
  revision: int;
  page: int;
  items: {
    candidateId: string;
    rollNo: string;
    name: string;
    shift: int;
    rank: int;
    position: int;
    normalisedX100: int;
    rawX100: int;
    correct: int;
    wrong: int;
    blank: int;
    sheetId: string;
    imageKey: string;
    keyVersion: int;
    specVersion: int;
    selection: {
      deptId: string;
      postId: string;
      postTitle: string;
    } | null;
    change: {
      prevRevision: int;
      prevRank: int | null;
      prevNormalisedX100: int | null;
      prevSelection: {
        deptId: string;
        postId: string;
        postTitle: string;
      } | null;
    } | null;
    explain: {
      prev: {
        keyVersion: int;
        specVersion: int;
        rawX100: int;
        normalisedX100: int;
      };
      rawDeltaX100: int;
      normalisedDeltaX100: int;
      reasons: {
        q: int;
        kind: "ANSWER_CHANGED" | "ALTERNATE_ACCEPTED" | "DROPPED";
        before: string;
        after: string;
        yourAnswer: string;
        deltaX100: int;
      }[];
      normalisation: {
        shift: int;
        prevShiftMean: number;
        prevShiftSd: number;
        shiftMean: number;
        shiftSd: number;
        prevOverallMean: number;
        prevOverallSd: number;
        overallMean: number;
        overallSd: number;
      } | null;
    } | null;
  }[];
}
```

### result.published

A revision went live. Emitted at the announced minute; lookups flip on the time itself, not on this event.

*Producer:* results · *Routing key:* `result.published.v1` · *Consumers:* `q.scoring.results`, `q.lookup.results`, `q.lookup.timeline`, `q.notifications.results`, `q.ledger.all`

```ts
// v1 (current)
{
  revision: int;
  kind: "INITIAL" | "CORRECTION";
  publishAt: string;
  publishedAt: string;
  count: int;
  digest: string;
  reason: string;
  changedCount: int;
}
```

### result.revision_withdrawn

A staged (never published) revision was withdrawn; it must never become visible.

*Producer:* results · *Routing key:* `result.revision_withdrawn.v1` · *Consumers:* `q.lookup.results`, `q.notifications.results`, `q.ledger.all`

```ts
// v1 (current)
{
  revision: int;
  reason: string;
}
```

### selection.revised

Selected candidates of one department for a published revision, with the delta against the previous revision.

*Producer:* results · *Routing key:* `selection.revised.v1` · *Consumers:* `q.departments.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  revision: int;
  deptId: string;
  kind: "INITIAL" | "REVISION";
  reason: string;
  digest: string;
  publishedAt?: string;
  posts: {
    postId: string;
    title: string;
    vacancies: int;
    selected: {
      rollNo: string;
      candidateId: string;
      name: string;
      rank: int;
      normalisedX100: int;
    }[];
    added: string[];
    removed: string[];
  }[];
}
```

### lookup.revision_ready

The read model holds every row of a staged revision and can serve it at publishAt.

*Producer:* lookup · *Routing key:* `lookup.revision_ready.v1` · *Consumers:* `q.results.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  revision: int;
  count: int;
  digest: string;
}
```

### campaign.completed

Every target of a notification campaign was reached on at least one channel.

*Producer:* notifications · *Routing key:* `campaign.completed.v1` · *Consumers:* `q.ledger.all`

```ts
// v1 (current)
{
  campaignId: string;
  kind: string;
  targets: int;
  byChannel: Record<string, int>;
  fallbacks: int;
  durationMs: int;
}
```

### ops.alert

Somebody must look at this (corrupt sheet, DLQ growth, payment dispute, capacity shortfall...).

*Producer:* any · *Routing key:* `ops.alert.v1` · *Consumers:* `q.notifications.inputs`, `q.ledger.all`

```ts
// v1 (current)
{
  kind: string;
  severity: "info" | "warning" | "critical";
  service: string;
  subject: string;
  message: string;
  ref: Record<string, unknown>;
}
```

## 4. How a department verifies a notification

Departments (about 40) receive selection lists and changes as **signed webhooks**, and can always **pull** the same notifications from a feed (so a department whose server was down when a selection changed loses nothing).

Headers on every delivery: `x-ph-event-id` (stable across retries), `x-ph-seq` (per-department sequence, gap-free), `x-ph-timestamp` (unix seconds), `x-ph-signature: v1=<hex>`.

```
signature = HMAC-SHA256(secret, timestamp + "." + rawBody)       // secret issued per department
```

1. Recompute the HMAC over `timestamp + "." + <raw request body>` with your secret and compare in constant time.
2. Reject if `|now − timestamp| > 5 min` (replay protection).
3. De-duplicate on `x-ph-event-id`; apply in `x-ph-seq` order; if you see a gap (or were down), call `GET /api/v1/exams/{examId}/departments/{deptId}/feed?afterSeq=<last seq>` — entries carry the same body and are authenticated by your department token.
4. Answer `2xx` to acknowledge. Anything else (or a timeout) is retried with back-off (5 s, 30 s, 2 min, 10 min, 1 h, then every 6 h) for about three days; the feed stays available after that.

A browser-side verifier is built into the department portal (`/dept`) so the scheme can be checked by hand.

## 5. Internal service endpoints

Services expose `GET /internal/exams/:examId/invariants` (and a few read-only `coverage` queries used as fail-closed publication gates) on their own port with the internal service token; they are not routed through the gateway.

| service | port |
|---|---|
| gateway | 8080 |
| identity | 8101 |
| applications | 8102 |
| payments | 8103 |
| allocation | 8104 |
| admitcards | 8105 |
| scanning | 8106 |
| keys | 8107 |
| scoring | 8108 |
| results | 8109 |
| lookup | 8110 |
| notifications | 8111 |
| departments | 8112 |
| ledger | 8113 |
