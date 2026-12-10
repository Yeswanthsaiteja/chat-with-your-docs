import { createApp } from "./app.js";
import { config } from "./config.js";
import { db } from "./db/client.js";
import { sharedEmbedder } from "./embed/embedder.js";
import { logger } from "./logger.js";

const embedder = sharedEmbedder({ modelDir: config.EMBED_MODEL_DIR, allowRemote: config.EMBED_ALLOW_REMOTE });
// Load the query embedder at boot so the first question isn't slow (and a missing model is loud).
embedder.ready().then(
  () => logger.info({ model: embedder.modelId }, "embedding model loaded"),
  (err) => logger.error({ error: (err as Error)?.name }, "embedding model failed to load"),
);
const app = createApp({ db, config, embedder });
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, model: config.CLAUDE_MODEL, llm: Boolean(config.ANTHROPIC_API_KEY) }, "api listening");
  if (!config.ANTHROPIC_API_KEY) logger.warn("ANTHROPIC_API_KEY is not set: chat will be unavailable");
});

function shutdown() {
  server.close(() => void db.destroy().then(() => process.exit(0)));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
