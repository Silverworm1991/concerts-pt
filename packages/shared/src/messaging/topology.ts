import type { Channel } from "amqplib";

/**
 * RabbitMQ layout (declared centrally, idempotently, by every service at startup):
 *
 *   exchange "concerts" (topic)
 *     └─ routing key ──► queue <name>
 *                          ├─ <name>.retry.1  (waits d1 ms, then returns to <name>)
 *                          ├─ <name>.retry.2  (waits d2 ms, then returns to <name>)
 *                          └─ <name>.dlq      (parked for a human after all retries fail)
 *
 * NOTE: RabbitMQ refuses to re-declare a queue with different arguments. If you change
 * retry delays for an existing queue, delete that queue's retry queues first.
 */
export const EXCHANGE = "concerts";

/** 5s, 30s, 5min: a failing message gets 4 attempts in total, then goes to the DLQ. */
export const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 300_000];

export interface QueueSpec {
  name: string;
  /** Routing-key patterns (topic syntax) delivered to this queue. */
  bindings: string[];
  /** One delay per retry; the message is attempted retryDelaysMs.length + 1 times. */
  retryDelaysMs: number[];
}

/** Sources that have a collector service consuming their jobs. Add one per collector. */
export const COLLECTOR_SOURCES = ["demo"];

export const collectorJobsQueue = (sourceId: string): QueueSpec => ({
  name: `collector.${sourceId}.jobs`,
  bindings: [`collect.requested.${sourceId}`],
  retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
});

/** Consumed by the normalizer (Epic 5). Declared now so messages are kept until it exists. */
export const normalizerQueue: QueueSpec = {
  name: "normalizer.raw-events",
  bindings: ["raw.collected"],
  retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
};

export const allQueues = (): QueueSpec[] => [...COLLECTOR_SOURCES.map(collectorJobsQueue), normalizerQueue];

export async function setupTopology(ch: Channel, specs: QueueSpec[] = allQueues()) {
  await ch.assertExchange(EXCHANGE, "topic", { durable: true });
  for (const spec of specs) {
    await ch.assertQueue(spec.name, { durable: true });
    await ch.assertQueue(`${spec.name}.dlq`, { durable: true });
    for (const [i, delay] of spec.retryDelaysMs.entries()) {
      await ch.assertQueue(`${spec.name}.retry.${i + 1}`, {
        durable: true,
        arguments: {
          "x-message-ttl": delay,
          // Expired messages are re-routed through the default exchange straight back to the main queue.
          "x-dead-letter-exchange": "",
          "x-dead-letter-routing-key": spec.name,
        },
      });
    }
    for (const key of spec.bindings) await ch.bindQueue(spec.name, EXCHANGE, key);
  }
}
