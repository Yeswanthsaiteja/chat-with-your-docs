import { pino } from "pino";
import { config } from "./config.js";

/**
 * Structured logger. RULE: log ids, counts, timings and error classes only.
 * Never log document text, chunk content, quotes, user questions, cookies or secrets.
 * (test/logging.test.ts enforces this by capturing every line of a full run.)
 */

// Lines go through this indirection so a test can capture them. Production writes to stdout.
let write: (line: string) => void = (line) => process.stdout.write(line);

export const logger = pino(
  {
    level: config.NODE_ENV === "test" ? "silent" : config.LOG_LEVEL,
    redact: {
      paths: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]', "password", "*.password"],
      remove: true,
    },
  },
  { write: (line: string) => write(line) },
);

/** Test-only: capture every log line at the most verbose level until stop() is called. */
export function captureLogs(): { lines: string[]; stop: () => void } {
  const lines: string[] = [];
  const prevWrite = write;
  const prevLevel = logger.level;
  write = (line) => void lines.push(line);
  logger.level = "trace";
  return {
    lines,
    stop: () => {
      write = prevWrite;
      logger.level = prevLevel;
    },
  };
}
