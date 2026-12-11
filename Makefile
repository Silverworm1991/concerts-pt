.PHONY: setup build test test-db up down logs migrate db-status db-shell db-reset collect runs
setup:     ; cp -n .env.example .env || true; npm install
build:     ; npm run build
test:      ; npm run build && npm test
# Includes the Postgres and RabbitMQ tests. Needs `make up` (or at least those containers) running.
test-db:   ; npm run build && TEST_DATABASE_URL=postgres://concerts:concerts@localhost:5432/postgres TEST_RABBITMQ_URL=amqp://concerts:concerts@localhost:5672 npm test
up:        ; docker compose up --build -d
down:      ; docker compose down
logs:      ; docker compose logs -f
migrate:   ; docker compose run --rm migrate node services/migrate/dist/index.js up seed
db-status: ; docker compose run --rm migrate node services/migrate/dist/index.js status
# Starts postgres first if it is not running.
db-shell:  ; docker compose up -d --wait postgres && docker compose exec postgres psql -U concerts -d concerts
# DESTROYS all local data, then rebuilds the schema from scratch.
db-reset:  ; docker compose down -v && docker compose up --build -d
# Ask the scheduler to run the fake 'demo' source right now.
collect:   ; curl -s -X POST localhost:3001/v1/trigger/demo; echo
# Latest collection runs and their outcome.
runs:      ; docker compose exec -T postgres psql -U concerts -d concerts -c "select source_id, requested_by, status, attempts, items_found, items_new, left(error, 50) as error from collect_runs order by requested_at desc limit 10"
