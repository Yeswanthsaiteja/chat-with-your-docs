import type { ErrorRequestHandler, RequestHandler } from "express";
import { logger } from "../logger.js";

/** An error whose status, code and message are safe to show to the client. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const notFound = () => new HttpError(404, "not_found", "Not found");
export const unauthorized = () => new HttpError(401, "unauthorized", "Please sign in");

export const notFoundHandler: RequestHandler = (_req, _res, next) => next(notFound());

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    return;
  }
  // body-parser errors: report the kind, never echo the body.
  const type = (err as { type?: string })?.type;
  if (type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "invalid_json", message: "Request body is not valid JSON" } });
    return;
  }
  if (type === "entity.too.large") {
    res.status(413).json({ error: { code: "too_large", message: "Request body is too large" } });
    return;
  }
  // Unknown error: log class + message + route only (never bodies; they can contain document text).
  logger.error({ err: { name: (err as Error)?.name, message: (err as Error)?.message }, method: req.method, path: req.route?.path ?? "?" }, "unhandled error");
  res.status(500).json({ error: { code: "internal", message: "Something went wrong" } });
};
