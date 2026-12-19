# ParikshaHub — solution document

ParikshaHub runs one recruitment exam from application to published result: fees, seat allocation,
admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications.
Target: the **Strong** level of the brief. Everything below runs from one `docker compose up`.

## 1. What I built first, and why

1. **The plumbing every invariant depends on.** Transactional outbox, idempotent stream consumers,
   queues with back-off and dead-letters, a clock the tests can move, one trace id. Built once, used by
   every service, so each new service only adds its own rules.
2. **Payments**: a double charge is wrong the moment it happens; nothing later can fix it quietly.
3. **Allocation**: seat overflow was last year's other visible failure, and every later stage
   (cards, scoring, notifications) needs seats to exist.
4. **Admit cards → scanning → scoring → results → notifications**, in the order the exam happens.

Left out on purpose (Outstanding level): department webhooks and corrected-revision fan-out (14),
offline attendance (15), event-version demo (17), merit-list rebuild demo (18). Section 8 lists exactly what
is missing.

## 2. Requirements I derived

| # | Requirement | Where it comes from |
|---|---|---|
| R1 | The gateway's **status query is the truth**; a callback only means "go and ask". | Finance: callback and status query disagree. |
| R2 | An applicant has **at most one payable fee order** at a time; a retry gets the same order. | Invariant 1 + "gateway times out". |
| R3 | Allocation is a **pure function** of (applicants, centres): no clock, no randomness, a total order. | Controller: "run again, exactly the same result". |
| R4 | Accessibility candidates are placed **first**, into ground-floor seats; a scribe takes the adjacent seat. | Controller: needs must be met. |
| R5 | A centre cancellation moves **only that centre's candidates**, preferring their own shift. | Controller + scenario 3. |
| R6 | Admit cards are generated only when **stale** (what the card should show ≠ what was generated). | Scenario 4: no gaps, no duplicates. |
| R7 | A card's QR carries its **version**; verification compares with the current version. | Invariant 8. |
| R8 | Sheets are identified by their **printed sheet id**; the upload is verified against a manifest hash. | Scanning agency: broken and duplicate uploads. |
| R9 | Keys and normalisation are **versioned data**; every score records the key version used. | Invariant 5. |
| R10 | Results come in **numbered revisions**; publication = scheduling a revision for a minute. | Chairman + invariant 7. |
| R11 | Result lookups are served by a **separate read model** that needs nothing else running. | IT cell: 20 lakh lookups, site went down. |
| R12 | Every notification goes out **at most once per channel**; unconfirmed SMS fall back to WhatsApp. | Invariant 9 + SMS drops 2% silently. |

## 3. Conflicts and open questions, and what I decided

| Conflict / gap | Decision |
|---|---|
| "Run allocation again → same result" vs "move only the cancelled centre's candidates" | Base allocation is pure and repeatable. A cancellation is a separate, logged, deterministic **relocation** on top of it. Re-running base allocation still gives the identical base. |
| "Allocate by application time" vs "accessibility must be met" | Accessibility candidates go first. Otherwise a late applicant needing a ground-floor seat could find none. |
| All 3 preferred districts full | Nearest district with room (district-number distance stands in for geography, which we were not given). If nothing fits: an explicit unallocated list, never an overfilled centre. |
| Who picks the shift? | The allocator, so load spreads across shifts. |
| Does a scribe use a seat? | Yes: the next ground-floor seat. |
| When must scoring wait for human review? | Per-sheet raw scoring never waits. **A results revision waits** until no sheet is unscored, none is scored against an old key, and no review is open (one shift's mean/SD needs every sheet of that shift). A provisional-key revision can be computed but can never be published. |
| "Results live at the exact minute" vs 20 lakh visitors | Results are computed ahead into the read model. Publication is a scheduled event; every lookup asks "is the minute here and is the revision fully loaded?" against the same shared clock, so all flip together, and a partially loaded revision is never shown. |
| Correcting a published result | Never overwritten: a new revision with its reason. A candidate sees every published revision, and per question why their marks changed. |
| 9 lakh SMS at 100/s takes 2.5 h; the brief wants 30 min | SMS for as many as fit the window (90/s × 30 min × 90% ≈ 1.46 lakh); the rest go to WhatsApp first (costs more). Unconfirmed SMS fall back to WhatsApp. Stated in operations.md. |
| "Charged once" when the gateway may still capture twice | Prevented at source (one live order, cancel-before-replace). If a second capture still arrives it gets exactly one refund (unique per capture). |
| Ties after DOB | Application number, so the order is total. |
| What does a public QR check reveal? | Valid/invalid, centre, shift, initials. No photo, no full name (invariant 10). |

## 4. Architecture

```mermaid
flowchart LR
  subgraph Candidates & staff
    UI[Web UI / API clients]
  end
  subgraph Services["Services (each owns its Postgres database)"]
    AP[applicant]
    PY[payments]
    AL[allocation]
    AC[admitcard]
    SC[scanning]
    SO[scoring]
    NO[notification]
  end
  subgraph Workers["Workers (BullMQ queues)"]
    PW[payments-worker<br/>refunds, reconcile]
    AW[allocation-worker<br/>runs, relocation]
    CW[admitcard-worker ×2<br/>PDF generation]
    SW[scanning-worker<br/>sheet reading]
    OW[scoring-worker ×2<br/>scoring, revisions]
    NW[notification-worker<br/>SMS / WhatsApp]
  end
  RR[results-read<br/>Redis-only read model]
  R[(Redis<br/>Streams = events<br/>BullMQ = queues<br/>clock)]
  S3[(S3 object storage<br/>photos, cards, sheets)]
  UI --> AP & PY & AC & SO & RR
  AP & PY & AL & AC & SC & SO & NO -- outbox relay --> R
  R -- consumer groups --> AP & PY & AL & AC & SO & NO & RR
  R -- jobs --> PW & AW & CW & SW & OW & NW
  AC & SC & AP --> S3
  subgraph Simulators
    GW[gateway] ; HUB[scan hub] ; SMS[SMS vendor] ; WA[WhatsApp vendor]
  end
  PY <--> GW
  HUB --> SC
  NW --> SMS & WA
```

**How one candidate flows through it**: `POST /applicants` → `applicant.registered` → payments opens a fee
account, allocation and scoring record the candidate → fee paid at the gateway → status query confirms →
`payment.fee_paid` → allocation run (worker) → `allocation.seat_assigned` → admit-card worker renders the PDF to
S3 → `admitcard.issued` → hub uploads the sheet → `scan.sheet_received` → read worker → `scan.sheet_read` →
scoring worker scores against the latest key → revision computed → `result.candidate_computed` →
`result.publication_scheduled` → at the minute, results-read serves it and the notification worker sends SMS.

### Service and worker boundaries

| Service | Owns | Why it is separate |
|---|---|---|
| applicant | applicant identity, photo | The only place personal data is edited. |
| payments (+worker) | orders, captures, refunds | Money has its own invariant and its own failure modes (gateway). |
| allocation (+worker) | centres, runs, seats, relocations | Runs are heavy and must be repeatable; isolated from everything that reads seats. |
| admitcard (+worker ×2) | cards, versions, PDFs | 9 lakh PDFs in 48 h is bulk work with an urgent lane. |
| scanning (+worker) | batches, sheets, images | Poor networks and duplicates are an ingestion problem, kept away from scoring. |
| scoring (+worker ×2) | keys, scores, objections, revisions | Marks must trace to key + sheet + normalisation; heavy rescoring. |
| results-read | nothing durable (Redis) | Must survive scoring being down and take the result-day peak. |
| notification (+worker) | contacts, notifications, deliveries | Vendor limits and receipts are their own world. |

No service reads another's database; everything crosses on events or the service's own HTTP API.

## 5. Key decisions (short records)

**D1. Redis Streams for events, BullMQ for queues.** Redis is already required, so nothing new to run.
Streams give consumer groups, redelivery of unacknowledged messages and replay; BullMQ gives priorities,
back-off, rate limiting and a failed set (our dead-letter queue). *Trade-off*: Redis is less durable than
Kafka/RabbitMQ, so it is never the source of truth: the **outbox table in each service's database is**, and
the relay re-sends anything not marked published. Redis runs with AOF (`everysec`).

**D2. Transactional outbox + inbox.** State and the event announcing it are written in one transaction; a
single relay per service (Postgres advisory lock) copies them to the stream. Consumers record each event id in
an inbox table in the same transaction as their change, so duplicates and redeliveries are no-ops. Messages
that fail 5 times go to `dlq.<group>` with an alert log.

**D3. Idempotency by state, not by job.** Bulk workers (cards, scoring) only act on rows that are *stale*
compared with what they should be, and write with a compare-and-set. A killed worker's chunk is simply re-run by
another worker; the second run finds less to do. No job-level bookkeeping needed for "exactly once".

**D4. A clock the system can be told.** A shared offset in Redis (`POST /admin/clock`), read by every service.
The publication minute, receipt windows and order expiry are tested by moving time, not waiting.

**D5. One trace id.** `x-trace-id` on every request, copied into every outbox event and every job, and into
every log line (`traceId`). Searching the logs for one id shows the request, the events and the jobs it caused.

**D6. SeaweedFS for S3.** MinIO no longer publishes container images; SeaweedFS is open source and speaks S3.
The code uses the standard AWS S3 client, so any S3 store works.

**D7. Containers run TypeScript through `tsx`.** One image for every service, worker, simulator and the test
runner; the image type-checks at build time. Avoids a separate build output drifting from source.

**D8. The runner can stop containers.** It mounts the Docker socket, so chaos scenarios (scoring stopped
during result lookups) run the same way from any machine with Docker.

## 6. Scenarios

All scenarios run through `npm run scenario -- <ids|all> --seed N` against the live stack, and as automated
tests (`npm test`). Sizes are scaled down by default and configurable (see README).

| # | Scenario | Status | Notes |
|---|---|---|---|
| 1 | Gateway timeout, duplicate callback, one an hour late | ✅ | Also: callbacks dropped + status query down → found by sweep. |
| 2 | Allocation: no overfill, accessibility met, rerun identical | ✅ | 30,000 in the suite; algorithm benchmarked at 9 lakh (2.1 s). |
| 3 | Centre cancels: only its candidates move, cards reissued, notified once | ✅ | Fullest centre of the scaled data. |
| 4 | Admit-card run, worker killed halfway | ✅ | Worker SIGKILLs itself mid-chunk via a fault switch. |
| 5 | Photo change: only that card, ahead of the bulk run | ✅ | |
| 6 | Lookups while generation runs | ✅ | Inside scenario 4: 2,000 lookups, "N cards ahead of yours". |
| 7 | Upload breaks and resumes; same batch twice | ✅ | |
| 8 | 3,000 unreadable sheets → review queue | ✅ | 300 in the suite (`S8_UNREADABLE=3000` for full); readable sheets keep scoring; compute refused until reviewed. |
| 9 | Objections paid; upheld refunded exactly once | ✅ | 1,200 in the suite (`S9_COUNT=12000` for full); gateway fakes refund timeouts. |
| 10 | Revised key: 3 answers changed, 1 dropped | ✅ | Per-question explanation; deltas sum to the mark change. |
| 11 | Scoring worker crashes mid-rescore | ✅ | |
| 12 | Results live at the minute; lookups with scoring stopped | ✅ | Scoring containers really stopped. |
| 13 | SMS 100/s, 2% silent drops → WhatsApp, no duplicates | ✅ | |
| 14 | Corrected revision → departments notified | ❌ | Revisions exist; department webhooks not built. |
| 15 | Late, out-of-order attendance | ❌ | |
| 16 | Corrupt sheet blocks nothing, someone is told | ✅ | Straight to dead-letter set, listed for a person. |
| 17 | Event shape changes, old and new side by side | ⚠️ partial | Envelope has versions and an upcaster hook; no live demo. |
| 18 | Merit list deleted and rebuilt | ⚠️ partial | Read model rebuild endpoint replays history; no scenario. |

**Invariants under random sequences**: invariants 2 and 3 by a property test over 500 random allocations and
200 random cancellations (`test/allocate.test.ts`, mutation-checked); invariant 4 by scenario 104 (random
uploads, breaks, resumes, duplicates and truncations against the live system).

## 7. Invariants, and what enforces each

| Invariant | Enforced by |
|---|---|
| 1 Charged once; refund once | Partial unique index (one open fee order), `paid_order_id` set once, capture PK = gateway payment id, refund unique per capture, gateway idempotency key. |
| 2 No overfill | Seat numbers drawn from bounded counters; unique (run, centre, shift, seat); SQL check endpoint. |
| 3 One seat each; rerun identical | PK (run, applicant); pure allocation with a total order; input/result hashes stored per run. |
| 4 No sheet lost or scored twice | PK = printed sheet id; manifest hash check; compare-and-set scoring per key version; sweeper for unread sheets. |
| 5 Marks traceable | Score stores key id; result row stores sheet id + key id + revision; `/admin/results/trace/:id`. |
| 6 Publish only when complete; nobody early | Readiness check; provisional revisions unpublishable; read model gates on minute + full load. |
| 7 No silent change | Revisions are append-only; candidates see every published revision and per-question changes. |
| 8 Replaced/withdrawn shows invalid | QR carries version; verify compares with current version and the withdrawn flag. |
| 9 Notified at least once; no duplicate per channel | Delivery PK (notification, channel); vendor client-ref dedupe; receipt-window fallback. |
| 10 No one sees another's data | Candidate endpoints take identity from the signed token, never from the URL. |

## 8. Known bugs and limitations

- Scenarios 14 and 15 are not implemented, and 17 and 18 only partly (table above).
- Admit-card PDFs show the photo as a reference (version + key), not the embedded image.
- Simulators keep state in memory; restarting one resets its ledger or stats.
- Delivery receipts and gateway callbacks from the simulators are signed only for the gateway; real vendors' signatures are not modelled.
- The scaled default sizes (30k applicants, 3k sheets) are for test speed; full-size numbers come from the
  allocation benchmark and the operations document.
- The web UI (http://localhost:8080) is deliberately minimal: candidate portal, one staff dashboard, public QR check. Candidate sign-in is application number + date of birth (a real system adds an OTP); staff share one demo password.
- Not deployed to a public URL yet.

## 9. Where I used AI, and how I checked it

The code was written with Claude (Anthropic) as a pair programmer. Checks I relied on rather than trusting output:
- Every scenario runs against the live stack and checks invariants through public APIs, from a clean volume.
- The allocation property test was **mutation-checked**: I removed "accessibility first" and confirmed the test
  failed; an earlier, weaker version of the test did *not* fail, which is how the gap was found.
- Real bugs found this way and fixed: a lagging status query left payments pending (→ reconcile queue);
  a slow scoring job overwrote a newer key's score (→ latest-key guard + sweep); a fixed-window rate
  limiter exceeded the SMS vendor's sliding limit (→ 9 per 100 ms); a card rendered while its seat
  changed was saved stale and never regenerated (→ re-check after save).
