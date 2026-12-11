import { randomUUID } from "node:crypto";
import { createDb, type Db } from "../src/db/client.js";

/** Owner connection (superuser): bypasses RLS. Use ONLY to arrange fixtures and to assert on raw state. */
export function ownerDb(): Db {
  return createDb(process.env.MIGRATION_DATABASE_URL!, 2);
}

/** Runtime connection as app_user: exactly what the API and worker use. */
export function appDb(): Db {
  return createDb(process.env.DATABASE_URL!, 4);
}

export async function insertUser(owner: Db, email = `${randomUUID()}@example.test`): Promise<string> {
  const id = randomUUID();
  await owner.insertInto("users").values({ id, email, password_hash: "x" }).execute();
  return id;
}

// ------------------------------------------------------------------ HTTP harness
import request from "supertest";
import type { Express } from "express";
import { createApp, type AppDeps } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";

export const WEB_ORIGIN = "http://localhost:3000";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig(process.env), WEB_ORIGIN, ...overrides };
}

/** The real embedding model, loaded once per test process. */
export function testEmbedder() {
  const c = testConfig();
  return sharedEmbedder({ modelDir: c.EMBED_MODEL_DIR, allowRemote: c.EMBED_ALLOW_REMOTE });
}

/**
 * The app under test. The answer model defaults to "not configured" so no test
 * can reach the real API by accident (the Docker test env may carry a key);
 * chat tests inject a ScriptedModel.
 */
export function makeApp(db: Db, overrides: Partial<Config> = {}, deps: Partial<Omit<AppDeps, "db" | "config">> = {}): Express {
  // No real model calls from tests unless a test injects one: the support check is off unless given.
  return createApp({ db, config: testConfig(overrides), embedder: testEmbedder(), answerModel: unconfiguredModel, supportChecker: null, ...deps }) as Express;
}

// Meets every sign-up rule (upper, lower, number, symbol, length, not common).
export const PASSWORD = "Correct horse battery staple 7!";

/** A signed-in user: a supertest agent that keeps the session cookie, plus the user's id and email. */
export interface TestUser {
  id: string;
  email: string;
  agent: ReturnType<typeof request.agent>;
  /** "sid=<token>": the raw session cookie, for tests that replay it from another client. */
  cookie: string;
}

/** Signs up a fresh user through the real HTTP API and returns an authenticated agent. */
export async function signUp(app: Express, email = `u-${randomUUID()}@example.test`): Promise<TestUser> {
  const agent = request.agent(app);
  const res = await agent.post("/auth/signup").set("X-Requested-With", "test").send({ email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  const setCookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const cookie = setCookie.find((c) => c.startsWith("sid="))?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  return { id: res.body.user.id, email, agent, cookie };
}

// ------------------------------------------------------------------ uploads
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sharedEmbedder } from "../src/embed/embedder.js";
import { unconfiguredModel } from "../src/chat/model.js";

export const XRW = ["X-Requested-With", "test"] as const;

export async function tempBlobDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "docchat-blobs-"));
}

export function upload(user: TestUser, filename: string, data: Buffer | string, fields: Record<string, string> = {}) {
  let req = user.agent.post("/documents").set(...XRW);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach("file", Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"), filename);
}
