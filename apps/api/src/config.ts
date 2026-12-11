import { z } from "zod";

/**
 * All configuration comes from the environment. Only ANTHROPIC_API_KEY is
 * required for a full run; everything else has a local-dev default that
 * matches docker-compose.yml. Secrets are never logged.
 */
const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  // Runtime connection: app_user (subject to RLS).
  DATABASE_URL: z.string().default("postgres://app_user:app_user_dev_password@localhost:5432/docchat"),
  // Migration connection: database owner. Used only by migrate.ts and tests.
  MIGRATION_DATABASE_URL: z.string().default("postgres://postgres:postgres_dev_password@localhost:5432/docchat"),
  // Password migrate.ts assigns to app_user (created if missing).
  APP_DB_PASSWORD: z.string().min(8).default("app_user_dev_password"),

  PORT: z.coerce.number().int().default(4000),
  WEB_ORIGIN: z.string().url().default("http://localhost:3000"),
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // "Keep me signed in" sessions slide for this many days of inactivity...
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // ...the others for this many hours, with a cookie that ends when the browser closes.
  SESSION_SHORT_TTL_HOURS: z.coerce.number().int().positive().default(12),

  // Rate limits (requests per window). In-memory store: correct for one API instance.
  RL_LOGIN_PER_IP_15M: z.coerce.number().int().positive().default(50),
  RL_LOGIN_PER_EMAIL_15M: z.coerce.number().int().positive().default(10),
  RL_SIGNUP_PER_IP_1H: z.coerce.number().int().positive().default(20),

  BLOB_DIR: z.string().default("./data/blobs"),

  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_MODEL: z.string().default("claude-sonnet-5-5"),
  // Second model pass: drop claims whose quotes don't support them (D43). "off" skips it.
  SUPPORT_CHECK: z.enum(["on", "off"]).default("on"),
  SUPPORT_CHECK_EFFORT: z.enum(["low", "medium", "high"]).default("low"),

  MAX_UPLOAD_MB: z.coerce.number().positive().default(50),
  MAX_PDF_PAGES: z.coerce.number().int().positive().default(500),
  MAX_DOCS_PER_USER: z.coerce.number().int().positive().default(200),
  RL_CHAT_PER_USER_MIN: z.coerce.number().int().positive().default(20),
  RL_UPLOAD_PER_USER_1H: z.coerce.number().int().positive().default(60),

  // Ingestion queue
  JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  JOB_LOCK_TIMEOUT_S: z.coerce.number().int().positive().default(900),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),
  // Parsing runs in a worker thread with these limits; exceeding them fails the document, not the worker.
  PARSE_TIMEOUT_S: z.coerce.number().int().positive().default(300),
  PARSE_MAX_HEAP_MB: z.coerce.number().int().positive().default(1024),
  /** Dev/eval only: a compiled parse-thread.js to use when running from TypeScript sources (built images find theirs). */
  PARSE_THREAD_JS: z.string().optional(),
  CHUNK_TARGET_TOKENS: z.coerce.number().int().positive().default(350),
  CHUNK_OVERLAP_TOKENS: z.coerce.number().int().nonnegative().default(50),
  // Embedding model files. Baked into the image; downloads are off unless explicitly allowed (dev/tests).
  EMBED_MODEL_DIR: z.string().default("./.models"),
  EMBED_ALLOW_REMOTE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  // Retrieval: candidates per arm, fused results kept, RRF constant, and the relevance gate.
  RETRIEVAL_CANDIDATES: z.coerce.number().int().positive().default(40),
  RETRIEVAL_TOP_K: z.coerce.number().int().positive().default(8),
  RRF_K: z.coerce.number().int().positive().default(60),
  RETRIEVAL_MIN_COSINE: z.coerce.number().min(0).max(1).default(0.6),
  // Cost-abuse cap: LLM tokens (input + output) one user may spend per UTC day. 0 disables the cap.
  LLM_DAILY_TOKEN_BUDGET: z.coerce.number().int().nonnegative().default(400_000),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Report which variables are wrong without echoing their values.
    const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid environment configuration: ${fields}`);
  }
  return parsed.data;
}

export const config = loadConfig();
