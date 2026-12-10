import { setTimeout as sleep } from "node:timers/promises";
import { db } from "./db/client.js";
import { logger } from "./logger.js";

/**
 * Ingestion worker entrypoint. Milestone (a) only proves the process boots and
 * can reach the database; the DB-backed job queue arrives in milestone (c).
 */
let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));

async function main() {
  logger.info("worker started");
  while (!stopping) {
    await sleep(1000);
  }
  await db.destroy();
  logger.info("worker stopped");
}

main().catch((err) => {
  logger.error({ err: { message: (err as Error).message } }, "worker crashed");
  process.exit(1);
});
