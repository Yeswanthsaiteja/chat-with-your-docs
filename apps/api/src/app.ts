import cors from "cors";
import express from "express";
import helmet from "helmet";
import { sql } from "kysely";
import type { HealthResponse } from "@app/shared";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { csrfGuard } from "./http/csrf.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { authRouter } from "./routes/auth.js";
import { documentsRouter } from "./routes/documents.js";
import { LocalBlobStore, type BlobStore } from "./storage/blobStore.js";

export interface AppDeps {
  db: Db;
  config: Config;
  blobs?: BlobStore;
}

/** Builds the Express app. Kept free of side effects (no listen) so tests can mount it. */
export function createApp({ db, config, blobs = new LocalBlobStore(config.BLOB_DIR) }: AppDeps) {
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

  app.use("/auth", authRouter(db, config));
  app.use("/documents", documentsRouter(db, config, blobs));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
