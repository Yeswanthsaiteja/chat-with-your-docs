import cors from "cors";
import express from "express";
import helmet from "helmet";
import { sql } from "kysely";
import type { HealthResponse } from "@app/shared";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { csrfGuard } from "./http/csrf.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { AnthropicAnswerModel, AnthropicSupportChecker } from "./chat/anthropic.js";
import { unconfiguredModel, type AnswerModel, type SupportChecker } from "./chat/model.js";
import { sharedEmbedder, type Embedder } from "./embed/embedder.js";
import { authRouter } from "./routes/auth.js";
import { citationsRouter, conversationsRouter } from "./routes/conversations.js";
import { documentsRouter } from "./routes/documents.js";
import { LocalBlobStore, type BlobStore } from "./storage/blobStore.js";

export interface AppDeps {
  db: Db;
  config: Config;
  blobs?: BlobStore;
  embedder?: Embedder;
  /** Defaults to Claude when ANTHROPIC_API_KEY is set; tests inject a scripted fake. */
  answerModel?: AnswerModel;
  /** Defaults to Claude when ANTHROPIC_API_KEY is set and SUPPORT_CHECK=on; null skips the check. */
  supportChecker?: SupportChecker | null;
}

export function defaultAnswerModel(config: Config): AnswerModel {
  return config.ANTHROPIC_API_KEY ? new AnthropicAnswerModel(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL) : unconfiguredModel;
}

export function defaultSupportChecker(config: Config): SupportChecker | null {
  if (!config.ANTHROPIC_API_KEY || config.SUPPORT_CHECK === "off") return null;
  return new AnthropicSupportChecker(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL, config.SUPPORT_CHECK_EFFORT);
}

/** Builds the Express app. Kept free of side effects (no listen) so tests can mount it. */
export function createApp({
  db,
  config,
  blobs = new LocalBlobStore(config.BLOB_DIR),
  embedder = sharedEmbedder({ modelDir: config.EMBED_MODEL_DIR, allowRemote: config.EMBED_ALLOW_REMOTE }),
  answerModel = defaultAnswerModel(config),
  supportChecker = defaultSupportChecker(config),
}: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);

  app.use(helmet());
  app.use(
    cors({
      origin: config.WEB_ORIGIN, // exactly one allowed origin
      credentials: true,
      methods: ["GET", "POST", "PATCH", "DELETE"],
      allowedHeaders: ["Content-Type", "X-Requested-With"],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: "100kb" }));
  app.use(csrfGuard(config.WEB_ORIGIN));

  app.get("/health", async (_req, res) => {
    let dbOk: HealthResponse["db"] = "ok";
    try {
      await sql`SELECT 1`.execute(db);
    } catch {
      dbOk = "error";
    }
    const body: HealthResponse = { status: "ok", db: dbOk };
    res.status(dbOk === "ok" ? 200 : 503).json(body);
  });

  app.use("/auth", authRouter(db, config, blobs));
  app.use("/documents", documentsRouter(db, config, blobs));
  app.use("/conversations", conversationsRouter(db, config, embedder, answerModel, supportChecker));
  app.use("/citations", citationsRouter(db, config));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
