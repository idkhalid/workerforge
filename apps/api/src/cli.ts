import { loadConfig } from "@workerforge/config";
import { buildApiServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const ctx = await buildApiServer({ config, logger: true });

  await ctx.app.listen({
    host: config.API_HOST,
    port: config.API_PORT
  });

  console.log(
    `[WorkerForge API] Listening on http://${config.API_HOST}:${config.API_PORT} (db=${ctx.dbConnection.driver}, storage=${ctx.storage.driver}, queue=${ctx.queue.driver})`
  );

  const shutdown = async () => {
    await ctx.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[WorkerForge API] Startup error:", err);
  process.exit(1);
});
