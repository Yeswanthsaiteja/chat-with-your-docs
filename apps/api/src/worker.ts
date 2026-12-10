import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { config } from "./config.js";
import { db } from "./db/client.js";
import { sharedEmbedder } from "./embed/embedder.js";
import { createIngestProcessor } from "./ingest/processor.js";
import { drainBlobDeletions, runOneJob } from "./jobs/runner.js";
import { logger } from "./logger.js";
import { LocalBlobStore } from "./storage/blobStore.js";

/**
 * Ingestion worker: polls the DB-backed queue, one job at a time (parsing and
 * embedding are CPU-bound, so concurrency comes from running more workers).
 */
let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));

async function main() {
  const blobs = new LocalBlobStore(config.BLOB_DIR);
  const workerId = `${hostname()}:${process.pid}`;
  const embedder = sharedEmbedder({ modelDir: config.EMBED_MODEL_DIR, allowRemote: config.EMBED_ALLOW_REMOTE });
  const t0 = Date.now();
  await embedder.ready(); // fail fast if the model is missing from the image
  logger.info({ model: embedder.modelId, ms: Date.now() - t0 }, "embedding model loaded");
  const processor = createIngestProcessor({ embedder });
  logger.info({ workerId }, "worker started");

  while (!stopping) {
    try {
      await drainBlobDeletions(db, blobs);
      const worked = await runOneJob({ db, blobs, config, processor, workerId });
      if (!worked) await sleep(config.WORKER_POLL_MS);
    } catch (err) {
      logger.error({ error: (err as Error)?.name }, "worker loop error");
      await sleep(config.WORKER_POLL_MS * 5);
    }
  }
  await db.destroy();
  logger.info("worker stopped");
}

main().catch((err) => {
  logger.error({ error: (err as Error)?.name }, "worker crashed");
  process.exit(1);
});
