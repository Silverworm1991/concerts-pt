import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CollectRequested, envelope } from "./contracts.js";
import { Publisher, UnroutableError, connectRabbit, consume, type RabbitConnection } from "./rabbit.js";
import { EXCHANGE, setupTopology, type QueueSpec } from "./topology.js";

// Integration tests: need a real RabbitMQ. Skipped unless TEST_RABBITMQ_URL is set, e.g.
//   TEST_RABBITMQ_URL=amqp://concerts:concerts@localhost:5672 npm test
const url = process.env.TEST_RABBITMQ_URL;
const log = pino({ level: "silent" });

const job = () => envelope("collect.requested", { runId: randomUUID(), sourceId: "demo", requestedBy: "manual" as const });

async function waitFor(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await sleep(20);
  }
}

describe.skipIf(!url)("rabbitmq messaging", () => {
  let rabbit: RabbitConnection;
  let publisher: Publisher;
  const created: string[] = [];

  /** A throwaway queue (with tiny retry delays) bound to its own routing key. */
  async function testQueue(retryDelaysMs = [60, 60]): Promise<QueueSpec> {
    const id = randomUUID().slice(0, 8);
    const spec: QueueSpec = { name: `test.${id}`, bindings: [`test.${id}.key`], retryDelaysMs };
    const ch = await rabbit.connection.createChannel();
    await setupTopology(ch, [spec]);
    await ch.close();
    created.push(spec.name);
    return spec;
  }

  beforeAll(async () => {
    rabbit = await connectRabbit(url!, log, { exitOnClose: false, setup: false });
    publisher = await Publisher.create(rabbit.connection);
  });

  afterAll(async () => {
    const ch = await rabbit.connection.createChannel();
    for (const name of created) {
      for (const q of [name, `${name}.dlq`, `${name}.retry.1`, `${name}.retry.2`]) await ch.deleteQueue(q);
    }
    await ch.close();
    await rabbit.close();
  });

  it("delivers a valid message to the handler", async () => {
    const q = await testQueue();
    const seen: string[] = [];
    const c = await consume(rabbit.connection, log, {
      queue: q, schema: CollectRequested,
      handler: async (m) => { seen.push(m.payload.sourceId); },
    });
    await publisher.publish(CollectRequested, q.bindings[0]!, job());
    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(["demo"]);
    await c.stop();
  });

  it("retries a failing handler and succeeds on a later attempt", async () => {
    const q = await testQueue();
    const attempts: number[] = [];
    const c = await consume(rabbit.connection, log, {
      queue: q, schema: CollectRequested,
      handler: async (_m, ctx) => {
        attempts.push(ctx.attempt);
        if (ctx.attempt < 3) throw new Error("flaky");
      },
    });
    await publisher.publish(CollectRequested, q.bindings[0]!, job());
    await waitFor(() => attempts.length === 3);
    expect(attempts).toEqual([1, 2, 3]);
    await c.stop();
  });

  it("dead-letters after the retries are exhausted and calls onDead once", async () => {
    const q = await testQueue();
    const attempts: number[] = [];
    const dead: string[] = [];
    const c = await consume(rabbit.connection, log, {
      queue: q, schema: CollectRequested,
      handler: async (_m, ctx) => { attempts.push(ctx.attempt); throw new Error("always broken"); },
      onDead: async (_m, err) => { dead.push(err.message); },
    });
    await publisher.publish(CollectRequested, q.bindings[0]!, job());
    await waitFor(() => dead.length === 1);
    expect(attempts).toEqual([1, 2, 3]); // 1 try + 2 retries
    const ch = await rabbit.connection.createChannel();
    const parked = await ch.get(`${q.name}.dlq`, { noAck: true });
    expect(parked).not.toBe(false);
    if (parked) expect(parked.properties.headers?.["x-last-error"]).toBe("always broken");
    await ch.close();
    await c.stop();
  });

  it("sends an invalid message straight to the DLQ without calling the handler", async () => {
    const q = await testQueue();
    let called = false;
    const c = await consume(rabbit.connection, log, {
      queue: q, schema: CollectRequested,
      handler: async () => { called = true; },
    });
    const ch = await rabbit.connection.createChannel();
    ch.publish(EXCHANGE, q.bindings[0]!, Buffer.from("{ not json"), { persistent: true });
    await ch.close();

    const reader = await rabbit.connection.createChannel();
    let parked: Awaited<ReturnType<typeof reader.get>> = false;
    for (let i = 0; i < 100 && !parked; i++) {
      parked = await reader.get(`${q.name}.dlq`, { noAck: true });
      if (!parked) await sleep(30);
    }
    expect(parked).not.toBe(false);
    expect(called).toBe(false);
    await reader.close();
    await c.stop();
  });

  it("throws UnroutableError when no queue is bound to the routing key", async () => {
    await expect(publisher.publish(CollectRequested, `nobody.listens.${randomUUID()}`, job())).rejects.toBeInstanceOf(
      UnroutableError,
    );
  });

  it("refuses to publish a message that breaks its contract", async () => {
    const bad = job();
    bad.payload.sourceId = "NOT VALID";
    await expect(publisher.publish(CollectRequested, "whatever", bad)).rejects.toThrow();
  });
});
