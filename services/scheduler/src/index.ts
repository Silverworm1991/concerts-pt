import pg from "pg";
import { z } from "zod";
import { Publisher, connectRabbit, createLogger, createService, loadConfig, tcpCheck } from "@concerts/shared";
import { requestManualRun, runDueSources } from "./scheduler.js";

const config = loadConfig({
  SCHEDULER_TICK_SECONDS: z.coerce.number().int().positive().default(30),
});

const log = createLogger("scheduler", config.LOG_LEVEL);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
// An idle connection dying (e.g. database restart) must be logged, not crash the process.
pool.on("error", (err) => log.error({ err }, "idle postgres client error"));
const rabbit = await connectRabbit(config.RABBITMQ_URL, log);
const publisher = await Publisher.create(rabbit.connection);

const service = await createService({
  name: "scheduler",
  port: config.PORT,
  logLevel: config.LOG_LEVEL,
  checks: [tcpCheck("postgres", config.DATABASE_URL), tcpCheck("rabbitmq", config.RABBITMQ_URL)],
  routes: (app) => {
    const deps = { pool, publisher, log };

    // Manual trigger, handy in development: curl -X POST localhost:3001/v1/trigger/demo
    // (No auth: keep this port private. Real access control arrives with the API gateway in Epic 7.)
    app.post<{ Params: { sourceId: string } }>("/v1/trigger/:sourceId", async (req, reply) => {
      const outcome = await requestManualRun(deps, req.params.sourceId);
      if (!outcome) return reply.code(404).send({ error: "unknown source" });
      if (outcome.ok) return reply.code(202).send({ runId: outcome.runId, status: "requested" });
      return reply.code(outcome.reason === "no_collector" ? 409 : 503).send({ runId: outcome.runId, error: outcome.error });
    });

    // The scheduling loop. Overlapping ticks are skipped, not queued.
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await runDueSources(deps);
      } catch (err) {
        app.log.error({ err }, "scheduler tick failed");
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(tick, config.SCHEDULER_TICK_SECONDS * 1000);
    void tick();

    app.addHook("onClose", async () => {
      clearInterval(timer);
      await rabbit.close();
      await pool.end();
    });
  },
});

await service.start();
