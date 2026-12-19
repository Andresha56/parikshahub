# Operations: measured numbers, limits, and how to run it

All numbers below were measured on one laptop: Docker in a Colima VM with **4 vCPU, 8 GB RAM** (Apple
Silicon), everything in one `docker compose` stack. Measured on 19 Dec 2026, seed 42. They are a floor, not a target.

## Measured

| What | Result | How measured |
|---|---|---|
| Allocation algorithm, **9 lakh applicants**, 450 centres, 9.49 lakh seats | **2.1 s**, 0 unallocated; rerun on reversed input identical; 726 MB heap | `npm run bench:allocation` (in-process, the same `allocate()` the worker runs) |
| Allocation run end to end, 30,002 candidates (read, compute, write seats, emit events) | 2.6 s | scenario 2 |
| Admit cards, full regeneration of **30,002 PDFs** to S3 | **32 s ≈ 940 cards/s** with 2 workers × concurrency 4 | `POST /admin/admitcards/runs {regenerateAll}` timed until `pending = 0` |
| → projected 9 lakh cards | ≈ 16 min at that rate (the 48-hour target leaves ~180× headroom) | arithmetic |
| Urgent card (photo change) during a bulk run | finished while ~25,800 bulk cards were still queued | scenario 5 |
| Result lookups, **one** results-read container | plateau **≈ 7,800 req/s**; p99 20 ms at 100 concurrent, 77 ms at 400; 0 errors | `npm run loadtest` (below) |
| Result lookups with **scoring stopped** | all 500 answered at the publication minute | scenario 12 |
| Result SMS | 3,000 in 66 s ≈ 46/s, **0** vendor 429s, 59 silent drops all reached on WhatsApp | scenario 13 |
| Full scenario suite (3–13, 16, 8, 104) | all pass | `npm run scenario -- all` |

### Result lookup load test

```
concurrency  req/s    p50 ms  p95 ms  p99 ms  errors
         10    6412      1.3     2.9     5.5  0
         25    7331      3.1     5.0     7.2  0
         50    7725      6.2     9.0    11.2  0
        100    7834     12.4    16.1    19.8  0
        200    7652     25.4    32.7    42.0  0
        400    7467     51.7    61.3    76.6  0
```

**Where it bends**: throughput is flat from ~50 concurrent requests. Beyond that, extra load only adds
latency, because one Node process is CPU-bound (JSON and token checks). The load generator shares the same 4 vCPUs.

**What it means for result day**: 20 lakh lookups in the first minutes averages 3,300–5,500 req/s over
6–10 minutes. The first minute will be spikier. results-read is stateless (it reads Redis only), so the
answer is more replicas: `docker compose up -d --scale results-read=4` behind a load balancer. Redis itself
answers a single `HGET` in microseconds and is not the limit at this scale.

## Known limits and their next step

| Limit | Ceiling | Next step |
|---|---|---|
| SMS throughput | 46/s measured (limiter allows 90/s; per-send DB round-trips cap it at concurrency 20) | Raise worker concurrency. The rate limiter keeps the vendor limit safe regardless. |
| SMS window | 100/s × 30 min = 1.8 lakh max; we plan 1.46 lakh | The rest go to WhatsApp first (it costs more). The only alternative is a second SMS vendor. |
| Allocation runs in one worker, in memory | 9 lakh uses ~0.7 GB; fine up to several million | Shard by district if it ever stops fitting. |
| Single Postgres, single Redis | Measured numbers above | Managed Postgres with a replica; Redis with AOF plus a replica (Sentinel). The outbox makes Redis loss recoverable (re-relay). |
| Simulators keep state in memory | Restarting one resets its ledger or stats | Fine for tests only. |

## How to run, observe, recover

- **Start**: `docker compose up -d --build`. UI at http://localhost:8080 (staff password from `STAFF_PASSWORD`, default `demo`).
- **Health**: every service has `GET /health`. Invariant checks are at `GET /admin/invariants` (payments),
  `/admin/allocation/invariants?runId=`, `/admin/admitcards/invariants` and `/admin/scoring/status`.
- **Follow one request**: send `x-trace-id: <uuid>` (or read it from the response), then
  `docker compose logs | grep <uuid>`. Every event and job it caused logs the same id.
- **Dead letters**:
  - Stream messages that failed 5 times are in `dlq.<group>` (`redis-cli XRANGE dlq.scoring - +`).
  - Jobs are in each queue's failed set (`redis-cli ZRANGE bull:<queue>:failed 0 -1`).
  - Both log `alert: true`.
- **A worker dies**: nothing to do. Its job stalls and another worker takes it within ~10 s. Bulk work is
  idempotent by state (scenarios 4 and 11).
- **Redis lost**: restart it. Each relay re-sends unpublished outbox rows. Then rebuild the results read model:
  `POST /admin/results/rebuild` on results-read.
- **Move the clock (tests, rehearsals)**: `POST /admin/clock {"advanceMs": 3600000}` on any service.
