import { setTimeout as sleep } from "node:timers/promises";
import amqp, { type ConfirmChannel, type ConsumeMessage } from "amqplib";
import type { Logger } from "pino";
import type { z } from "zod";
import type { EnvelopeBase } from "./contracts.js";
import { EXCHANGE, setupTopology, type QueueSpec } from "./topology.js";

export type AmqpConnection = Awaited<ReturnType<typeof amqp.connect>>;

export interface RabbitConnection {
  connection: AmqpConnection;
  /** Closes cleanly without triggering the exit-on-close safety net. */
  close(): Promise<void>;
}

/**
 * Connects (retrying while the broker boots) and declares the topology.
 * Crash-only: if the connection drops later, the process exits and Docker restarts it,
 * which is far more reliable than hand-written reconnect logic.
 */
export async function connectRabbit(
  url: string,
  log: Logger,
  opts: { exitOnClose?: boolean; setup?: boolean } = {},
): Promise<RabbitConnection> {
  const { exitOnClose = true, setup = true } = opts;
  let connection: AmqpConnection | undefined;
  for (let attempt = 1; !connection; attempt++) {
    try {
      connection = await amqp.connect(url);
    } catch (err) {
      if (attempt >= 15) throw err;
      log.warn({ attempt }, "rabbitmq not reachable yet, retrying");
      await sleep(2000);
    }
  }

  let closing = false;
  connection.on("error", (err: Error) => log.error({ err }, "rabbitmq connection error"));
  connection.on("close", () => {
    if (closing) return;
    log.error("rabbitmq connection closed unexpectedly");
    if (exitOnClose) process.exit(1);
  });

  if (setup) {
    const ch = await connection.createChannel();
    await setupTopology(ch);
    await ch.close();
  }

  return {
    connection,
    close: async () => {
      closing = true;
      await connection!.close();
    },
  };
}

export class UnroutableError extends Error {
  constructor(public readonly routingKey: string) {
    super(`No queue is bound for routing key "${routingKey}"`);
    this.name = "UnroutableError";
  }
}

/**
 * Publishes validated, persistent messages and waits for the broker's confirmation.
 * Throws UnroutableError if no queue would receive the message (instead of silently dropping it).
 */
export class Publisher {
  private constructor(
    private readonly channel: ConfirmChannel,
    private readonly returned: Set<string>,
  ) {}

  static async create(connection: AmqpConnection): Promise<Publisher> {
    const channel = await connection.createConfirmChannel();
    const returned = new Set<string>();
    channel.on("return", (msg) => {
      if (msg.properties.messageId) returned.add(msg.properties.messageId);
    });
    channel.on("error", () => {}); // surfaced through the connection's close handler
    return new Publisher(channel, returned);
  }

  async publish<T extends EnvelopeBase>(
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    routingKey: string,
    message: unknown,
  ): Promise<T> {
    const parsed = schema.parse(message); // never send a message that breaks its contract
    await new Promise<void>((resolve, reject) => {
      this.channel.publish(
        EXCHANGE,
        routingKey,
        Buffer.from(JSON.stringify(parsed)),
        {
          persistent: true,
          mandatory: true,
          contentType: "application/json",
          messageId: parsed.id,
          correlationId: parsed.correlationId,
          type: parsed.type,
          headers: { "x-attempt": 1 },
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    if (this.returned.delete(parsed.id)) throw new UnroutableError(routingKey);
    return parsed;
  }
}
export type MessagePublisher = Pick<Publisher, "publish">;

export interface HandlerContext {
  /** 1 on first delivery, 2 on the first retry, and so on. */
  attempt: number;
  log: Logger;
}

export interface ConsumeOptions<T extends EnvelopeBase> {
  queue: QueueSpec;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  handler: (message: T, ctx: HandlerContext) => Promise<void>;
  /** Called once, after the final failed attempt, when the message is moved to the DLQ. */
  onDead?: (message: T, error: Error, ctx: HandlerContext) => Promise<void>;
  prefetch?: number;
}

/**
 * Consumes a queue with: schema validation, delayed retries, and a dead-letter queue.
 *  - invalid message (bad JSON / breaks the contract) -> DLQ immediately; retrying can't fix it
 *  - handler throws -> retry after queue.retryDelaysMs[attempt-1]; after the last retry -> DLQ
 * Handlers must be idempotent: delivery is at-least-once.
 */
export async function consume<T extends EnvelopeBase>(
  connection: AmqpConnection,
  log: Logger,
  opts: ConsumeOptions<T>,
) {
  const { queue, schema, handler, onDead } = opts;
  const ch = await connection.createConfirmChannel();
  ch.on("error", () => {});
  await ch.prefetch(opts.prefetch ?? 5);
  await setupTopology(ch, [queue]);

  const forward = (to: string, msg: ConsumeMessage, headers: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      ch.sendToQueue(
        to,
        msg.content,
        {
          persistent: true,
          contentType: msg.properties.contentType,
          messageId: msg.properties.messageId,
          correlationId: msg.properties.correlationId,
          type: msg.properties.type,
          headers: { ...msg.properties.headers, ...headers },
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });

  const { consumerTag } = await ch.consume(queue.name, async (raw) => {
    if (!raw) return;
    const attempt = Number(raw.properties.headers?.["x-attempt"] ?? 1);
    const mlog = log.child({
      queue: queue.name,
      messageId: raw.properties.messageId,
      correlationId: raw.properties.correlationId,
      attempt,
    });

    let message: T;
    try {
      message = schema.parse(JSON.parse(raw.content.toString("utf8")));
    } catch (err) {
      mlog.error({ err }, "invalid message, moving to dead-letter queue");
      try {
        await forward(`${queue.name}.dlq`, raw, { "x-last-error": `invalid message: ${(err as Error).message}`.slice(0, 500) });
        ch.ack(raw);
      } catch {
        ch.nack(raw, false, true);
      }
      return;
    }

    const ctx: HandlerContext = { attempt, log: mlog };
    try {
      await handler(message, ctx);
      ch.ack(raw);
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      const lastError = error.message.slice(0, 500);
      try {
        if (attempt <= queue.retryDelaysMs.length) {
          mlog.warn({ err: error, retryInMs: queue.retryDelaysMs[attempt - 1] }, "handler failed, scheduling retry");
          await forward(`${queue.name}.retry.${attempt}`, raw, { "x-attempt": attempt + 1, "x-last-error": lastError });
        } else {
          mlog.error({ err: error }, "handler failed, retries exhausted, moving to dead-letter queue");
          await forward(`${queue.name}.dlq`, raw, { "x-last-error": lastError });
          await onDead?.(message, error, ctx).catch((hookErr) => mlog.error({ err: hookErr }, "onDead hook failed"));
        }
        ch.ack(raw);
      } catch (forwardErr) {
        // Couldn't park the message safely: give it back to the broker rather than lose it.
        mlog.error({ err: forwardErr }, "could not reschedule message, requeueing");
        ch.nack(raw, false, true);
      }
    }
  });

  return { stop: async () => { await ch.cancel(consumerTag); await ch.close(); } };
}
