# Messaging

Services never call each other directly. They publish messages to RabbitMQ and consume
the ones meant for them. Contracts live in `packages/shared/src/messaging/contracts.ts`.

```mermaid
flowchart LR
    S[scheduler] -- "collect.requested.&lt;source&gt;" --> Q1[(collector.&lt;source&gt;.jobs)]
    Q1 --> C[collector]
    C -- "stores raw listing" --> DB[(raw_events)]
    C -- "raw.collected" --> Q2[(normalizer.raw-events)]
    Q2 --> N[normalizer - Epic 5]
    N -- "event.normalized" --> X[search index, alerts... later]
```

## Messages

| Type | From -> To | Payload | Purpose |
|---|---|---|---|
| `collect.requested` | scheduler -> collector | `runId`, `sourceId`, `requestedBy` | go fetch this source |
| `raw.collected` | collector -> normalizer | `runId`, `sourceId`, `rawEventId`, `externalId` | a raw listing is stored |
| `event.normalized` | normalizer -> others | `eventId`, `offerId`, `sourceId`, `created` | a canonical event changed |

Every message is an envelope: `id`, `type`, `version`, `occurredAt`, `correlationId`, `payload`.
The `correlationId` follows one unit of work through every service; search logs for it to see the whole story.
A message carries ids, not data: the listing itself stays in Postgres.

## Delivery guarantees

- **At-least-once.** A message can arrive twice (after a crash or retry), so every handler must be idempotent.
- Messages are persistent and publishes wait for broker confirmation.
- Publishing to a routing key with no queue throws `UnroutableError` instead of silently dropping.
- A service that loses its broker connection exits; Docker restarts it (crash-only design).

## Failures: retries and the dead-letter queue

```
handler throws on attempt n:
   n <= 3  ->  <queue>.retry.n   (waits 5s / 30s / 5min, then returns to <queue>)
   n  = 4  ->  <queue>.dlq       (parked for a human; onDead hook marks the run failed)
invalid message (bad JSON or breaks the contract) -> <queue>.dlq immediately
```

Inspect parked messages in the RabbitMQ UI (http://localhost:15672, concerts / concerts) under
Queues -> `*.dlq` -> Get messages. The `x-last-error` header says why each one failed.
Change retry delays only after deleting that queue's `.retry.N` queues (RabbitMQ won't redeclare a queue with different arguments).

## Scheduling

- Each source has `collect_interval_minutes`, `next_collect_at` and `enabled` (table `sources`).
- The scheduler checks every 30s, claims due sources with `FOR UPDATE SKIP LOCKED` (safe with several scheduler instances), records a row in `collect_runs`, then publishes the job.
- Run rows are committed *before* publishing, so a fast collector always finds its run. The trade-off: a crash between commit and publish leaves a run stuck in `requested`; Epic 9 monitoring will flag stale runs.
- If no collector consumes a source's queue, the run is marked `failed` with a clear reason (not silently lost).
- Broker errors retry in 5 minutes; a missing collector keeps the normal interval.

## Adding a collector for a new source

1. Add the source id to `COLLECTOR_SOURCES` in `topology.ts`.
2. Create `services/collector-<source>` from the `collector-stub` shape: `consume(collectorJobsQueue(source), ...)`.
3. Add it to `docker-compose.yml` and the CI matrix.
4. `UPDATE sources SET enabled = true WHERE id = '<source>'`.
