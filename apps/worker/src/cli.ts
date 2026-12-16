import { loadConfig } from "@workerforge/config";
import { createJobQueueService } from "./index.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const queue = await createJobQueueService(config);
  console.log(`[WorkerForge Worker] Queue initialized using driver: ${queue.driver}`);

  process.on("SIGINT", async () => {
    await queue.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("[WorkerForge Worker] Fatal startup error:", err);
  process.exit(1);
});
