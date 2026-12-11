import type pg from "pg";
import type { Logger } from "pino";
import {
  CollectRequested,
  RoutingKeys,
  UnroutableError,
  envelope,
  type MessagePublisher,
} from "@concerts/shared";

export interface SchedulerDeps {
  pool: pg.Pool;
  publisher: MessagePublisher;
  log: Logger;
}

interface ClaimedRun {
  runId: string;
  sourceId: string;
}

export type RunOutcome =
  | { ok: true; runId: string }
  | { ok: false; runId: string; reason: "no_collector" | "broker_error"; error: string };

/**
 * Step 1 (one transaction): claim sources that are due, record a run for each, and move
 * their next_collect_at forward. FOR UPDATE SKIP LOCKED means several scheduler instances
 * can run side by side without ever claiming the same source twice.
 */
async function claimDueSources(pool: pg.Pool): Promise<ClaimedRun[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const due = await client.query<{ id: string }>(
      `SELECT id FROM sources
        WHERE enabled AND (next_collect_at IS NULL OR next_collect_at <= now())
        ORDER BY next_collect_at NULLS FIRST
        LIMIT 20
        FOR UPDATE SKIP LOCKED`,
    );
    const claimed: ClaimedRun[] = [];
    for (const { id } of due.rows) {
      const run = await client.query<{ id: string }>(
        "INSERT INTO collect_runs (source_id, requested_by) VALUES ($1, 'scheduler') RETURNING id",
        [id],
      );
      await client.query(
        `UPDATE sources
            SET last_collect_requested_at = now(),
                next_collect_at = now() + make_interval(mins => collect_interval_minutes)
          WHERE id = $1`,
        [id],
      );
      claimed.push({ runId: run.rows[0]!.id, sourceId: id });
    }
    await client.query("COMMIT");
    return claimed;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Step 2 (after the claim is committed): publish the job. The run row is committed first so
 * a fast collector can never receive a job whose run it can't see yet.
 */
async function publishRun(
  { pool, publisher, log }: SchedulerDeps,
  run: ClaimedRun,
  requestedBy: "scheduler" | "manual",
): Promise<RunOutcome> {
  try {
    await publisher.publish(
      CollectRequested,
      RoutingKeys.collectRequested(run.sourceId),
      envelope("collect.requested", { runId: run.runId, sourceId: run.sourceId, requestedBy }, run.runId),
    );
    log.info({ runId: run.runId, sourceId: run.sourceId, requestedBy }, "collection requested");
    return { ok: true, runId: run.runId };
  } catch (err) {
    const noCollector = err instanceof UnroutableError;
    const error = noCollector ? "no collector is consuming jobs for this source" : (err as Error).message;
    await pool.query(
      "UPDATE collect_runs SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1",
      [run.runId, error],
    );
    // Broker trouble is temporary: look again soon. A missing collector is a config problem:
    // keep the normal interval instead of failing every few minutes.
    if (!noCollector && requestedBy === "scheduler") {
      await pool.query("UPDATE sources SET next_collect_at = now() + interval '5 minutes' WHERE id = $1", [run.sourceId]);
    }
    log.warn({ runId: run.runId, sourceId: run.sourceId, error }, "could not request collection");
    return { ok: false, runId: run.runId, reason: noCollector ? "no_collector" : "broker_error", error };
  }
}

/** One scheduler tick. Returns how many sources were due. */
export async function runDueSources(deps: SchedulerDeps): Promise<number> {
  const claimed = await claimDueSources(deps.pool);
  for (const run of claimed) await publishRun(deps, run, "scheduler");
  return claimed.length;
}

/** Run a source now, regardless of schedule or `enabled`. Does not move next_collect_at. */
export async function requestManualRun(deps: SchedulerDeps, sourceId: string): Promise<RunOutcome | null> {
  const exists = await deps.pool.query("SELECT 1 FROM sources WHERE id = $1", [sourceId]);
  if (exists.rowCount === 0) return null;
  const run = await deps.pool.query<{ id: string }>(
    "INSERT INTO collect_runs (source_id, requested_by) VALUES ($1, 'manual') RETURNING id",
    [sourceId],
  );
  return publishRun(deps, { runId: run.rows[0]!.id, sourceId }, "manual");
}
