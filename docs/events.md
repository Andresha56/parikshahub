# Events and queues

## Transport

- **Events**: each service writes events to its own `outbox` table in the same transaction as its change.
  One relay per service (leader via Postgres advisory lock) copies them, in order, to the Redis Stream
  `ev.<service>`. The outbox is kept: it is the service's history.
- **Consumers**: Redis Streams consumer groups, one group per consuming service. Each event is applied in one
  database transaction together with an `inbox` row (event id), so duplicates are ignored. Unacknowledged
  messages idle for 15 s are reclaimed by another consumer; after **5 deliveries** a message moves to
  `dlq.<group>` and an `alert: true` error is logged. Batches of up to 200 are applied in one transaction, falling
  back to one by one if any fails.
- **Ordering**: in order per producer stream; consumers still guard with versions (seat versions, photo
  versions) because streams from different producers interleave.

## Envelope (all events)

```json
{ "id": "uuid", "type": "allocation.seat_assigned", "version": 1, "occurredAt": "ISO-8601 (system clock)",
  "traceId": "uuid", "producer": "allocation", "data": { } }
```

**Versioning rule**: `version` is the shape of `data`. A breaking change adds a new version; the consumer
library upcasts older versions step by step (`src/lib/events.ts`, `upcasters[type][fromVersion]`). A newer,
unknown version passes through untouched, and consumers read only fields they know. Additive changes keep the
version. All events below are version 1.

## Catalogue

| Event | Producer → stream | Consumers | Data |
|---|---|---|---|
| `applicant.registered` | applicant → `ev.applicant` | payments, allocation, admitcard, scoring, notification | applicantId, appNo, name, dob, phone, districtPrefs[3], needsGroundFloor, needsScribe, feeWaiver, appliedAt |
| `applicant.photo_updated` | applicant | admitcard | applicantId, photoVersion, photoKey |
| `payment.fee_paid` | payments → `ev.payments` | applicant, allocation | applicantId, orderId, paymentId, amount |
| `payment.order_paid` | payments | scoring (objections) | orderId, applicantId, purpose, refId, paymentId, amount |
| `payment.duplicate_charge_detected` | payments | (audit) | applicantId, orderId, paymentId, amount, refundId |
| `payment.refunded` | payments | (audit) | refundId, applicantId, paymentId, amount, reason |
| `allocation.run_completed` | allocation → `ev.allocation` | (audit) | runId, activated, seated, unallocated |
| `allocation.seat_assigned` | allocation | admitcard, scoring | applicantId, runId, centreId, centreName, district, shift, seatNo, scribeSeatNo, groundFloor, **seatVersion** (ms, only grows), reason? |
| `allocation.unallocated` | allocation | admitcard (withdraws the card) | applicantId, runId, seatVersion?, reason? |
| `allocation.centre_cancelled` | allocation | (audit) | centreId, reason |
| `admitcard.issued` | admitcard → `ev.admitcard` | notification (if it replaces a card) | applicantId, cardVersion, replacesVersion, centreId, shift |
| `scan.sheet_received` | scanning → `ev.scanning` | (audit) | sheetId, batchId, objectKey, sha256 |
| `scan.sheet_read` | scanning | scoring | sheetId, appNo, shift, answers (150 chars A–D, `-` blank, `?` unreadable), objectKey, sha256 |
| `scan.sheet_corrupt` | scanning | scoring (opens a review) | sheetId, batchId, objectKey, error |
| `scan.sheet_resolved` | scanning | scoring (closes the review) | sheetId, decision |
| `scoring.key_published` | scoring → `ev.scoring` | (audit) | keyId, shift, version, kind (PROVISIONAL/FINAL), reason |
| `objection.filed` | scoring | payments (creates a payable) | objectionId, applicantId, shift, question, amount |
| `objection.decided` | scoring | payments (refund if upheld) | objectionId, applicantId, upheld |
| `result.candidate_computed` | scoring | results-read, notification | revision, applicantId, appNo, shift, raw, correct, wrong, normalised, rank, keyVersion, previous {revision, raw, normalised, rank}, changes [{question, yourAnswer, before, after, delta}] |
| `result.revision_computed` | scoring | results-read | revision, reason, final, candidates, keyIds, stats {shifts, overall} |
| `result.publication_scheduled` | scoring | results-read, notification | revision, at, reason, candidates |

## Queues (BullMQ)

Default for all: exponential back-off from 1 s; failed jobs kept in the queue's **failed set** (dead-letter
queue, never auto-removed); job ids are deterministic so re-enqueueing collapses into the existing job; a
killed worker's job is detected as stalled within ~10 s and handed to another worker.

| Queue | Producer | Worker | Attempts | Priority | Notes |
|---|---|---|---|---|---|
| `payments.reconcile` | payments (callback status ≠ PAID) | payments-worker | 8 | – | Throws while still open, so it keeps asking (1 s … ~2 min). Plus a 5 s sweep of open orders > 1 min old. |
| `payments.refunds` | payments (duplicate capture, upheld objection) | payments-worker | 8 | 1 | Refund id is the gateway idempotency key. Sweep re-queues PENDING refunds. |
| `allocation.run` | allocation | allocation-worker (concurrency 1) | 3 | – | Allocation runs and centre relocations; one transaction each. |
| `admitcard.generate` | admitcard | admitcard-worker ×N | 10 | 1 urgent / 10 bulk | Bulk = chunks of 500 by application number; urgent = one card (photo change, reissue). |
| `scan.read` | scanning | scanning-worker | 8 | – | Corrupt image → `UnrecoverableError` → straight to the failed set + `scan.sheet_corrupt`. Sweep re-queues unread sheets. |
| `scoring.score` | scoring | scoring-worker ×N | 10 | 5 single / 10 chunk | Chunks of 1,000 sheets per key version; 30 s sweep re-queues stale sheets. |
| `scoring.results` | scoring | scoring-worker | 3 | – | Computes one revision in one transaction. |
| `notify.sms` | notification | notification-worker | 20 | 1 results / 2 other | Rate limit 9 per 100 ms (≤ 99 in any second; vendor limit 100/s). 429 → back off. |
| `notify.whatsapp` | notification | notification-worker | 20 | 1 / 2 | 1,000/s. Used for overflow beyond the SMS window and for unconfirmed SMS. |

## How a department verifies a notification (planned, scenario 14)

Not built yet. The design: each department has a shared secret; every POST carries
`X-ParikshaHub-Signature: sha256=<hex HMAC of the raw body>` and `X-ParikshaHub-Delivery: <event id>`. The
department recomputes the HMAC over the exact bytes, rejects a mismatch, and ignores a delivery id it has seen.
Deliveries are retried with back-off for at least 48 h, and a department can also pull everything after a
cursor (`GET /departments/:id/events?after=`), so a day of downtime loses nothing. The gateway callback in the
payments service already uses this exact verification scheme.
