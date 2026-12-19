# ParikshaHub

Exam platform from application to final selection, built around invariants that must survive retries,
crashes, duplicates and reordering. Work in progress: see the scenario table in [docs/solution.md](docs/solution.md).

## Run everything (needs only a container runtime)

```bash
docker compose up -d --build
```

| Component | Port | What it is |
|---|---|---|
| applicant | 4001 | registration, candidate profile |
| payments | 4002 | fee orders, gateway callbacks, refunds |
| payments-worker | – | refund queue, reconcile queue, sweeper |
| sim-gateway | 4100 | payment gateway simulator with fault switches |
| postgres, redis | – | one database per service; Redis = broker (Streams) + queues (BullMQ) |

## Tests, scenarios, scaling

```bash
docker compose run --rm --build runner npm test
```
```bash
docker compose run --rm --build runner npm run scenario -- 1 --seed 42
```
```bash
docker compose up -d --scale payments-worker=3
```
```bash
docker compose kill payments-worker
```

## Local development without Docker

Needs Postgres on 5432 and Redis on 6390: `npm install`, `npm run dev`, then `npm test` in another terminal.
