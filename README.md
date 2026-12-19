# ParikshaHub

An exam platform from application to published result, built around invariants that must survive retries,
crashes, duplicates and reordering. Design, decisions and the scenario table: [docs/solution.md](docs/solution.md).
Events and queues: [docs/events.md](docs/events.md). API: [docs/openapi.yaml](docs/openapi.yaml).
Measured numbers: [docs/operations.md](docs/operations.md).

## Run everything (needs only a container runtime)

Give Docker at least 6 GB of memory (Colima's default 2 GB is too small) and keep ports 8080, 4001–4008
and 4100–4103 free.

```bash
docker compose up -d --build
```

The stack starts empty. Run the scenarios once to fill it, then open http://localhost:8080:

```bash
docker compose run --rm --build runner npm run scenario -- all --seed 42
```

Staff sign in with a role (`admin` sees everything) and password `demo`. Candidates sign in with an application number and date
of birth; list a few with:

```bash
docker compose exec postgres psql -U pk -d pk_applicant -c "select app_no, dob from applicants order by app_no limit 5"
```

| Component | Port | What it is |
|---|---|---|
| ui | 8080 | candidate portal, staff dashboard, public QR check (staff password `demo`) |
| applicant | 4001 | registration, photo |
| payments (+worker) | 4002 | fee and objection orders, gateway callbacks, reconcile, refunds |
| allocation (+worker) | 4003 | centres, deterministic allocation runs, centre cancellation |
| admitcard (+worker ×2) | 4004 | admit-card PDFs in S3, public QR check |
| scanning (+worker) | 4005 | resumable sheet uploads, sheet reading |
| scoring (+worker ×2) | 4006 | keys, scores, objections, result revisions, publication |
| results-read | 4007 | result lookups, Redis only (keeps working with scoring down) |
| notification (+worker) | 4008 | result and card SMS, WhatsApp fallback |
| sim-gateway / sim-hub / sim-sms / sim-whatsapp | 4100–4103 | simulators with fault switches |
| postgres, redis, s3 (SeaweedFS) | – | one database per service; Redis = events (Streams) + queues (BullMQ) |

## Tests and scenarios

Everything runs inside the `runner` container against the live stack:

```bash
docker compose run --rm --build runner npm test
```
```bash
docker compose run --rm runner npm run scenario -- all --seed 42
```
```bash
docker compose run --rm runner npm run scenario -- 3 13 --seed 7
```

Sizes are scaled down by default; raise them with env vars on the runner (`-e S2_COUNT=900000`,
`S8_UNREADABLE`, `S9_COUNT`, `S10_SHEETS`, `P4_SEQUENCES`). The runner mounts the Docker socket for the chaos steps. Chaos: `docker compose kill scoring-worker`, `docker compose up -d --scale admitcard-worker=4`.

Benchmarks: `npm run bench:allocation` (9 lakh, in-process) and `npm run loadtest` (result lookups).

## Local development without Docker

Needs Postgres on 5432 and Redis on 6390: `npm install`, `npm run dev`, then `npm test` in another terminal.
UI: `cd ui && npm install && npm run dev` (http://localhost:5173, proxies to the local services).
