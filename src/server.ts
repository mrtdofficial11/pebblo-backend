import { buildApp } from "./app.ts";
import { loadEnv } from "./config/env.ts";
import { openDatabase } from "./db/client.ts";
import { startScheduler } from "./jobs/scheduler.ts";
import { markDraining } from "./modules/health/routes.ts";
import { whenIdle } from "./modules/scans/service.ts";

const env = loadEnv();
const database = await openDatabase({ url: env.DATABASE_URL, dataDir: env.PGLITE_DIR });
// The embedded dev database migrates itself; production runs `npm run db:migrate` (or `node dist/db/migrate-cli.js`) first.
if (!env.DATABASE_URL) await database.migrate();

const app = await buildApp({
  env,
  db: database.db,
  logger:
    env.NODE_ENV === "development"
      ? { level: env.LOG_LEVEL, redact: ["req.headers.cookie", "mail.text"], transport: { target: "pino-pretty" } }
      : undefined,
});

const stopScheduler = env.RUN_JOBS ? startScheduler(app.ctx) : () => {};

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  app.log.info(`${signal} received, shutting down`);
  // Fail readiness first so the load balancer stops sending new requests, then finish what is running.
  markDraining();
  stopScheduler();
  await new Promise((r) => setTimeout(r, env.SHUTDOWN_DRAIN_MS));
  // Checks still running after 20 seconds are left; another server marks them failed and gives the scan back.
  await Promise.race([whenIdle(), new Promise((r) => setTimeout(r, 20_000))]);
  await app.close();
  await app.ctx.errors.flush(2000);
  await database.close();
  process.exit(0);
};
process.on("unhandledRejection", (err) => app.log.error({ err }, "Unhandled promise rejection")); // Sentry also reports these
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ port: env.PORT, host: env.HOST });
