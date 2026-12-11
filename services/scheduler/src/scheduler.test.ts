import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UnroutableError } from "@concerts/shared";
import { createTestDatabase, type TestDatabase } from "@concerts/test-utils";
import { requestManualRun, runDueSources } from "./scheduler.js";

const adminUrl = process.env.TEST_DATABASE_URL;
const log = pino({ level: "silent" });

/** Records what would have been published; can be told to fail like a broker would. */
function fakePublisher(failWith?: Error) {
  const sent: { routingKey: string; message: any }[] = [];
  return {
    sent,
    publish: async (_schema: unknown, routingKey: string, message: unknown) => {
      if (failWith) throw failWith;
      sent.push({ routingKey, message });
      return message as any;
    },
  };
}

describe.skipIf(!adminUrl)("scheduler", () => {
  let db: TestDatabase;
  beforeAll(async () => { db = await createTestDatabase(adminUrl!); });
  afterAll(async () => { await db.drop(); });
  beforeEach(async () => {
    await db.pool.query("DELETE FROM collect_runs");
    await db.pool.query("UPDATE sources SET enabled = false, next_collect_at = NULL");
  });

  const enable = (id: string, nextCollectAt: string | null = null) =>
    db.pool.query("UPDATE sources SET enabled = true, next_collect_at = $2 WHERE id = $1", [id, nextCollectAt]);

  it("requests a due source, records a run, and schedules the next collection", async () => {
    await enable("ticketline");
    const pub = fakePublisher();
    expect(await runDueSources({ pool: db.pool, publisher: pub, log })).toBe(1);

    expect(pub.sent).toHaveLength(1);
    expect(pub.sent[0]!.routingKey).toBe("collect.requested.ticketline");
    expect(pub.sent[0]!.message.payload.requestedBy).toBe("scheduler");

    const run = (await db.pool.query("SELECT * FROM collect_runs")).rows[0];
    expect(run.status).toBe("requested");
    expect(run.source_id).toBe("ticketline");
    expect(pub.sent[0]!.message.payload.runId).toBe(run.id);

    const src = (await db.pool.query("SELECT next_collect_at > now() + interval '23 hours' AS later FROM sources WHERE id='ticketline'")).rows[0];
    expect(src.later).toBe(true); // default interval is 24h
  });

  it("does not run it again until the interval has passed", async () => {
    await enable("ticketline");
    const pub = fakePublisher();
    await runDueSources({ pool: db.pool, publisher: pub, log });
    expect(await runDueSources({ pool: db.pool, publisher: pub, log })).toBe(0);
    expect(pub.sent).toHaveLength(1);
  });

  it("skips disabled sources and sources scheduled for later", async () => {
    await db.pool.query("UPDATE sources SET enabled = false WHERE id = 'bol'");
    await enable("blueticket", new Date(Date.now() + 3_600_000).toISOString());
    const pub = fakePublisher();
    expect(await runDueSources({ pool: db.pool, publisher: pub, log })).toBe(0);
    expect(pub.sent).toHaveLength(0);
  });

  it("runs sources whose time has come", async () => {
    await enable("bol", new Date(Date.now() - 60_000).toISOString());
    const pub = fakePublisher();
    expect(await runDueSources({ pool: db.pool, publisher: pub, log })).toBe(1);
  });

  it("two schedulers at once never claim the same source twice", async () => {
    await enable("ticketline");
    await enable("bol");
    const pub = fakePublisher();
    const results = await Promise.all([
      runDueSources({ pool: db.pool, publisher: pub, log }),
      runDueSources({ pool: db.pool, publisher: pub, log }),
      runDueSources({ pool: db.pool, publisher: pub, log }),
    ]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(2);
    expect(pub.sent).toHaveLength(2);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM collect_runs")).rows[0].n).toBe(2);
  });

  it("marks the run failed (and keeps the normal schedule) when no collector listens", async () => {
    await enable("ticketline");
    const pub = fakePublisher(new UnroutableError("collect.requested.ticketline"));
    await runDueSources({ pool: db.pool, publisher: pub, log });
    const run = (await db.pool.query("SELECT status, error FROM collect_runs")).rows[0];
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/no collector/);
    const src = (await db.pool.query("SELECT next_collect_at > now() + interval '23 hours' AS later FROM sources WHERE id='ticketline'")).rows[0];
    expect(src.later).toBe(true);
  });

  it("retries soon (5 min) when the broker itself is failing", async () => {
    await enable("ticketline");
    const pub = fakePublisher(new Error("connection reset"));
    await runDueSources({ pool: db.pool, publisher: pub, log });
    const run = (await db.pool.query("SELECT status FROM collect_runs")).rows[0];
    expect(run.status).toBe("failed");
    const src = (await db.pool.query("SELECT next_collect_at < now() + interval '6 minutes' AS soon FROM sources WHERE id='ticketline'")).rows[0];
    expect(src.soon).toBe(true);
  });

  it("manual runs work for disabled sources and leave the schedule alone", async () => {
    const pub = fakePublisher();
    const outcome = await requestManualRun({ pool: db.pool, publisher: pub, log }, "demo");
    expect(outcome?.ok).toBe(true);
    expect(pub.sent[0]!.message.payload.requestedBy).toBe("manual");
    const src = (await db.pool.query("SELECT next_collect_at FROM sources WHERE id='demo'")).rows[0];
    expect(src.next_collect_at).toBeNull();
  });

  it("returns null for an unknown source", async () => {
    expect(await requestManualRun({ pool: db.pool, publisher: fakePublisher(), log }, "nope")).toBeNull();
  });
});
