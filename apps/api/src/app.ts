import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { sql } from "kysely";
import type { HealthResponse } from "@app/shared";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { logger } from "./logger.js";

export interface AppDeps {
  db: Db;
  config: Config;
}

/** Builds the Express app. Kept free of side effects (no listen) so tests can mount it. */
export function createApp({ db, config }: AppDeps) {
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

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "Not found" } });
  });

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    // Log the class and message only; never request bodies (they may contain document text).
    logger.error({ err: { name: (err as Error)?.name, message: (err as Error)?.message } }, "unhandled error");
    res.status(500).json({ error: { code: "internal", message: "Something went wrong" } });
  };
  app.use(onError);

  return app;
}
