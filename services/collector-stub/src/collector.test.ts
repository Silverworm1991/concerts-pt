import { randomUUID } from "node:crypto";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { envelope } from "@concerts/shared";
import { createTestDatabase, type TestDatabase } from "@concerts/test-utils";
import { fakeListings, handleCollectJob, markRunFailed } from "./collector.js";

const adminUrl = process.env.TEST_DATABASE_URL;
const log = pino({ level: "silent" });

function fakePublisher() {
  const sent: any[] = [];
  return { sent, publish: async (_s: unknown, routingKey: string, message: any) => { sent.push({ routingKey, message }); return message; } };
}

describe("fakeListings", () => {
  it("is stable within a day and changes the next day", () => {
    const a = fakeListings(new Date("2027-03-01T08:00:00Z"));
    const b = fakeListings(new Date("2027-03-01T23:00:00Z"));
    const c = fakeListings(new Date("2027-03-02T08:00:00Z"));
    expect(b).toEqual(a);
    expect(c).not.toEqual(a);
  });
});

describe.skipIf(!adminUrl)("collector (demo)", () => {
  let db: TestDatabase;
  beforeAll(async () => { db = await createTestDatabase(adminUrl!); });
  afterAll(async () => { await db.drop(); });

  async function newRun() {
    const r = await db.pool.query("INSERT INTO collect_runs (source_id, requested_by) VALUES ('demo','manual') RETURNING id");
    return r.rows[0].id as string;
  }
  const job = (runId: string) => envelope("collect.requested", { runId, sourceId: "demo", requestedBy: "manual" as const }) as any;
  const ctx = (attempt = 1) => ({ attempt, log });

  it("stores raw listings, announces each one, and completes the run", async () => {
    const runId = await newRun();
    const pub = fakePublisher();
    await handleCollectJob({ pool: db.pool, publisher: pub }, job(runId), ctx());

    expect((await db.pool.query("SELECT count(*)::int n FROM raw_events WHERE source_id='demo'")).rows[0].n).toBe(5);
    expect(pub.sent).toHaveLength(5);
    expect(pub.sent[0].routingKey).toBe("raw.collected");
    const run = (await db.pool.query("SELECT status, items_found, items_new, attempts FROM collect_runs WHERE id=$1", [runId])).rows[0];
    expect(run).toEqual({ status: "succeeded", items_found: 5, items_new: 5, attempts: 1 });
  });

  it("is idempotent: a repeat run stores nothing new but still announces unprocessed rows", async () => {
    const runId = await newRun();
    const pub = fakePublisher();
    await handleCollectJob({ pool: db.pool, publisher: pub }, job(runId), ctx());
    expect((await db.pool.query("SELECT count(*)::int n FROM raw_events WHERE source_id='demo'")).rows[0].n).toBe(5);
    const run = (await db.pool.query("SELECT items_new FROM collect_runs WHERE id=$1", [runId])).rows[0];
    expect(run.items_new).toBe(0);
    expect(pub.sent).toHaveLength(5); // nobody processed them yet, so they're announced again
  });

  it("stops announcing rows once they are processed", async () => {
    await db.pool.query("UPDATE raw_events SET processed_at = now()");
    const pub = fakePublisher();
    await handleCollectJob({ pool: db.pool, publisher: pub }, job(await newRun()), ctx());
    expect(pub.sent).toHaveLength(0);
  });

  it("can simulate failures for the first N attempts", async () => {
    const runId = await newRun();
    const deps = { pool: db.pool, publisher: fakePublisher(), failFirstAttempts: 2 };
    await expect(handleCollectJob(deps, job(runId), ctx(1))).rejects.toThrow(/simulated/);
    await expect(handleCollectJob(deps, job(runId), ctx(2))).rejects.toThrow(/simulated/);
    await handleCollectJob(deps, job(runId), ctx(3));
    const run = (await db.pool.query("SELECT status, attempts FROM collect_runs WHERE id=$1", [runId])).rows[0];
    expect(run).toEqual({ status: "succeeded", attempts: 3 });
  });

  it("records a dead-lettered run as failed", async () => {
    const runId = await newRun();
    await markRunFailed(db.pool, runId, new Error("gave up"));
    const run = (await db.pool.query("SELECT status, error FROM collect_runs WHERE id=$1", [runId])).rows[0];
    expect(run).toEqual({ status: "failed", error: "gave up" });
  });

  it("tolerates a job whose run row doesn't exist", async () => {
    await handleCollectJob({ pool: db.pool, publisher: fakePublisher() }, job(randomUUID()), ctx());
  });
});
