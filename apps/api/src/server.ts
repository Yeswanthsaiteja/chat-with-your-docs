import { createApp } from "./app.js";
import { config } from "./config.js";
import { db } from "./db/client.js";
import { logger } from "./logger.js";

const app = createApp({ db, config });
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, model: config.CLAUDE_MODEL, llm: Boolean(config.ANTHROPIC_API_KEY) }, "api listening");
  if (!config.ANTHROPIC_API_KEY) logger.warn("ANTHROPIC_API_KEY is not set: chat will be unavailable");
});

function shutdown() {
  server.close(() => void db.destroy().then(() => process.exit(0)));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
