import { createHash } from "node:crypto";
import type pg from "pg";
import {
  RawEventCollected,
  RoutingKeys,
  envelope,
  type CollectRequestedMessage,
  type HandlerContext,
  type MessagePublisher,
} from "@concerts/shared";

export interface CollectorDeps {
  pool: pg.Pool;
  publisher: MessagePublisher;
  /** Development aid: fail the first N attempts of every job to watch retries happen. */
  failFirstAttempts?: number;
  now?: () => Date;
}

const ACTS = ["Demo Quartet", "The Placeholders", "DJ Mock", "Fictional Orchestra", "Lorem Ipsum Trio"];
const VENUES = [
  { venue: "MEO Arena", city: "Lisboa" },
  { venue: "Coliseu dos Recreios", city: "Lisboa" },
  { venue: "Casa da Música", city: "Porto" },
  { venue: "Coliseu Porto Ageas", city: "Porto" },
  { venue: "Super Bock Arena", city: "Porto" },
];

/**
 * Fake listings, shaped like what a real collector would store. Dates are relative to the
 * current UTC day, so re-running on the same day yields identical payloads (-> deduplicated by
 * payload_hash) and running the next day yields "changed" listings.
 */
export function fakeListings(now: Date) {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return ACTS.map((act, i) => ({
    externalId: `demo-${i + 1}`,
    payload: {
      title: `${act} live`,
      artist: act,
      venue: VENUES[i]!.venue,
      city: VENUES[i]!.city,
      startsAt: new Date(day + (i + 1) * 7 * 86_400_000 + 21 * 3_600_000).toISOString(),
      priceMinCents: 1500 + i * 500,
      priceMaxCents: 3500 + i * 1000,
      currency: "EUR",
      url: `https://example.invalid/demo/${i + 1}`,
    },
  }));
}

/**
 * Handles one collection job. Must be idempotent: the broker delivers at least once, and a
 * retry runs this again from the top.
 */
export async function handleCollectJob(deps: CollectorDeps, msg: CollectRequestedMessage, ctx: HandlerContext) {
  const { pool, publisher } = deps;
  const { runId, sourceId } = msg.payload;

  await pool.query(
    `UPDATE collect_runs
        SET status = 'running', attempts = attempts + 1, started_at = COALESCE(started_at, now())
      WHERE id = $1`,
    [runId],
  );

  if ((deps.failFirstAttempts ?? 0) >= ctx.attempt) {
    throw new Error(`simulated failure on attempt ${ctx.attempt}`);
  }

  const listings = fakeListings(deps.now?.() ?? new Date());
  let inserted = 0;
  for (const l of listings) {
    const hash = createHash("sha256").update(JSON.stringify(l.payload)).digest("hex");
    const res = await pool.query(
      `INSERT INTO raw_events (source_id, external_id, payload, payload_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (source_id, external_id, payload_hash) DO NOTHING`,
      [sourceId, l.externalId, l.payload, hash],
    );
    inserted += res.rowCount ?? 0;
  }

  // Publish for everything not yet processed, not just rows inserted now: if an earlier attempt
  // stored rows and then crashed before publishing, this run still announces them.
  const pending = await pool.query<{ id: string; external_id: string }>(
    `SELECT id, external_id FROM raw_events
      WHERE source_id = $1 AND external_id = ANY($2) AND processed_at IS NULL
      ORDER BY id`,
    [sourceId, listings.map((l) => l.externalId)],
  );
  for (const row of pending.rows) {
    await publisher.publish(
      RawEventCollected,
      RoutingKeys.rawCollected,
      envelope(
        "raw.collected",
        { runId, sourceId, rawEventId: row.id, externalId: row.external_id },
        msg.correlationId,
      ),
    );
  }

  await pool.query(
    `UPDATE collect_runs
        SET status = 'succeeded', finished_at = now(), items_found = $2, items_new = $3, error = NULL
      WHERE id = $1`,
    [runId, listings.length, inserted],
  );
  ctx.log.info({ runId, found: listings.length, new: inserted, announced: pending.rowCount }, "collection finished");
}

/** Called after the last retry fails. */
export async function markRunFailed(pool: pg.Pool, runId: string, error: Error) {
  await pool.query(
    "UPDATE collect_runs SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1",
    [runId, error.message.slice(0, 500)],
  );
}
