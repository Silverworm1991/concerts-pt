# concerts-pt

Microservices that collect concert data (names, venues, dates, prices) from
Portuguese ticketing sources into one searchable API.

## Quick start
```bash
make setup      # install deps, create .env
make test       # build + run tests
make up         # postgres + rabbitmq + migrations + api + scheduler + demo collector
curl localhost:3000/health
curl localhost:3000/ready
```
RabbitMQ UI: http://localhost:15672 (concerts / concerts)

## Try the pipeline
```bash
make collect    # scheduler asks the demo collector to run
make runs       # see the run: requested -> running -> succeeded
```
Then open the RabbitMQ UI (http://localhost:15672, concerts / concerts): 5 messages wait in `normalizer.raw-events`.
To watch retries, set `STUB_FAIL_FIRST_ATTEMPTS=1` in `.env`, run `make up`, then `make collect`.
How it works: [docs/messaging.md](docs/messaging.md)

## Database
```bash
make db-status   # which migrations are applied
make db-shell    # psql into the database
make test-db     # run all tests including Postgres + RabbitMQ ones (needs `make up`)
make db-reset    # DESTROYS local data and rebuilds the schema
```
Schema and design decisions: [docs/data-model.md](docs/data-model.md)

## Layout
- `packages/shared`  config validation, logging, HTTP service skeleton (health/readiness, request IDs, graceful shutdown)
- `templates/service` template for new services
- `services/migrate`  runs SQL migrations + seeds (one-shot job)
- `services/scheduler` decides when each source is collected
- `services/collector-stub` fake collector for the `demo` source
- `services/*`        one folder per microservice
- `tools/new-service.sh` scaffold a service: `npm run new-service -- scheduler`

## Conventions
- **Config:** env vars only, validated at startup (`loadConfig`).
- **Logs:** JSON to stdout, always with `service`; HTTP requests carry `x-request-id`.
- **Health:** `/health` = alive, `/ready` = dependencies reachable.
- **Docker:** single Dockerfile, `--build-arg SERVICE=<name>`.
- **CI:** build (type-check) + tests on every PR, Docker build per service.

## Adding a service
1. `npm run new-service -- <name>` then `npm install`
2. Add a block to `docker-compose.yml` (copy `api`) and the CI matrix
