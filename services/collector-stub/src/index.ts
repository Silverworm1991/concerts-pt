import pg from "pg";
import { z } from "zod";
import {
  CollectRequested,
  Publisher,
  collectorJobsQueue,
  connectRabbit,
  consume,
  createLogger,
  createService,
  loadConfig,
  tcpCheck,
} from "@concerts/shared";
import { handleCollectJob, markRunFailed } from "./collector.js";

// Stand-in collector for the 'demo' source. Real collectors (Epic 4) follow this exact shape:
// consume jobs for one source, store raw listings, announce them.
const config = loadConfig({
  STUB_FAIL_FIRST_ATTEMPTS: z.coerce.number().int().min(0).default(0),
});

const log = createLogger("collector-stub", config.LOG_LEVEL);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
// An idle connection dying (e.g. database restart) must be logged, not crash the process.
pool.on("error", (err) => log.error({ err }, "idle postgres client error"));
const rabbit = await connectRabbit(config.RABBITMQ_URL, log);
const publisher = await Publisher.create(rabbit.connection);

const consumer = await consume(rabbit.connection, log, {
  queue: collectorJobsQueue("demo"),
  schema: CollectRequested,
  handler: (msg, ctx) => handleCollectJob({ pool, publisher, failFirstAttempts: config.STUB_FAIL_FIRST_ATTEMPTS }, msg, ctx),
  onDead: (msg, err) => markRunFailed(pool, msg.payload.runId, err),
  prefetch: 1,
});

const service = await createService({
  name: "collector-stub",
  port: config.PORT,
  logLevel: config.LOG_LEVEL,
  checks: [tcpCheck("postgres", config.DATABASE_URL), tcpCheck("rabbitmq", config.RABBITMQ_URL)],
  routes: (app) => {
    app.addHook("onClose", async () => {
      await consumer.stop();
      await rabbit.close();
      await pool.end();
    });
  },
});

await service.start();
