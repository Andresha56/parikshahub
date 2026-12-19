# ParikshaHub — solution document (in progress)

## What was built first, and why
Payments first: money mistakes are the most visible failure from last year and invariant 1 has no
"eventually" — a double charge is wrong the moment it happens. Building it forced the shared plumbing
every later service needs: transactional outbox, idempotent stream consumers, queues with back-off and
dead-letters, a clock the tests can move, and one trace id across HTTP, events and jobs.

## Derived requirements and decisions
| Question / conflict | Decision |
|---|---|
| Gateway callback and status query disagree | The status query is the truth. A callback is only a signed hint to go and ask. If the answer is not yet PAID, a reconcile job retries with back-off; a sweeper catches orders whose callback never came. |
| "Charged once" when an applicant retries after a timeout | At most one payable fee order per applicant (partial unique index). A retry gets the same order back. An expired order is cancelled at the gateway before a new one is made; if the cancel loses a race with a payment, that payment is recorded instead. |
| A second capture still happens | Defence in depth: the fee account is marked paid once (`where paid_order_id is null`); any other capture gets exactly one refund row (unique per capture), refunded through a queue with the refund id as the gateway idempotency key. |
| Rerun allocation vs. centre cancellation moving only the displaced | *(planned)* Base allocation is a pure function of its inputs; a cancellation is a logged, incremental move. |
| When must scoring wait for human review? | *(planned)* Raw scoring never waits; a shift's normalisation waits until its review queue is empty; publication waits for all shifts. |

## Architecture
- Each service owns its own Postgres database and announces changes through a **transactional outbox**,
  relayed to a per-service **Redis Stream** (`ev.<service>`) by one leader (Postgres advisory lock).
- Consumers use **consumer groups** and handle each event in one transaction with an **inbox** row, so
  duplicates are no-ops. Stuck messages are reclaimed; after 5 deliveries they go to `dlq.<group>` with an alert.
- Bulk and slow work runs on **BullMQ** queues: exponential back-off, priorities, failed set as dead-letter queue.
- **Time** is a shared offset in Redis (`POST /admin/clock`), so deadlines and the publication minute are testable.
- **Tracing**: `x-trace-id` on HTTP, `traceId` in every event envelope and job.

### Why Redis for the broker
Redis is already required. Streams give consumer groups, redelivery of unacknowledged messages and replay;
BullMQ gives priorities, back-off, rate limiting (the SMS vendor's 100/s) and a dead-letter set. Redis is less
durable than Kafka or RabbitMQ, so it is never the source of truth: the outbox in each service's database is,
and the relay re-sends anything not marked published. Redis runs with AOF (`everysec`).

## Scenario status
| # | Scenario | Status |
|---|---|---|
| 1 | Gateway timeout, duplicate and hour-late callbacks | ✅ passes (runner + test), also with a worker killed |
| 2, 4, 7, 10 | Allocation, admit-card run, uploads, revised key | next |

## Known limitations
- The gateway simulator keeps its ledger in memory; restarting it resets the ledger.
- The refund path for a genuine second capture is not yet exercised by a scenario.
- No UI yet.

## Use of AI
Code written with Claude; every scenario's checks were run against the live stack, and a failing run
(a lagging status query leaving a payment pending) led to the reconcile queue.
