import { pino } from "pino";
import { config } from "./config.js";

/**
 * Structured logger. RULE: log ids, counts, timings and error classes only.
 * Never log document text, chunk content, quotes, user questions, cookies or secrets.
 */
export const logger = pino({
  level: config.NODE_ENV === "test" ? "silent" : config.LOG_LEVEL,
  redact: {
    paths: [
      "req.headers.cookie",
      "req.headers.authorization",
      'res.headers["set-cookie"]',
      "password",
      "*.password",
    ],
    remove: true,
  },
});
