import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CollectRequested, RawEventCollected, envelope } from "./contracts.js";

const goodJob = () =>
  envelope("collect.requested", { runId: randomUUID(), sourceId: "ticketline", requestedBy: "scheduler" as const });

describe("contracts", () => {
  it("accepts a well-formed message", () => {
    expect(CollectRequested.safeParse(goodJob()).success).toBe(true);
  });

  it("rejects a bad source id", () => {
    const m = goodJob();
    m.payload.sourceId = "Ticket Line!";
    expect(CollectRequested.safeParse(m).success).toBe(false);
  });

  it("rejects the wrong message type or version", () => {
    expect(CollectRequested.safeParse({ ...goodJob(), type: "raw.collected" }).success).toBe(false);
    expect(CollectRequested.safeParse({ ...goodJob(), version: 2 }).success).toBe(false);
  });

  it("keeps the correlation id when one is passed", () => {
    const cid = randomUUID();
    expect(envelope("raw.collected", {}, cid).correlationId).toBe(cid);
  });

  it("requires database ids to be digit strings", () => {
    const base = envelope("raw.collected", { runId: randomUUID(), sourceId: "demo", rawEventId: "12", externalId: "x" });
    expect(RawEventCollected.safeParse(base).success).toBe(true);
    base.payload.rawEventId = "12; DROP TABLE";
    expect(RawEventCollected.safeParse(base).success).toBe(false);
  });
});
