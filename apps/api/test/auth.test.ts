import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { sql } from "kysely";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "../src/auth/sessions.js";
import type { Db } from "../src/db/client.js";
import { appDb, makeApp, ownerDb, PASSWORD, signUp, WEB_ORIGIN } from "./helpers.js";

const XRW = ["X-Requested-With", "test"] as const;

function sidFrom(res: request.Response): string | undefined {
  const raw = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  return raw.find((c) => c.startsWith("sid="));
}

describe("auth", () => {
  let app: Express;
  let db: Db;
  let owner: Db;

  beforeAll(() => {
    db = appDb();
    owner = ownerDb();
    app = makeApp(db);
  });
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
  });

  describe("signup", () => {
    it("creates the user, sets an httpOnly SameSite=Lax session cookie, and stores an argon2id hash", async () => {
      const email = `New-${randomUUID()}@Example.test`;
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email, password: PASSWORD });
      expect(res.status).toBe(201);
      expect(res.body.user.email).toBe(email.toLowerCase());

      const cookie = sidFrom(res)!;
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).toMatch(/Path=\//);

      const row = await owner.selectFrom("users").select("password_hash").where("id", "=", res.body.user.id).executeTakeFirstOrThrow();
      expect(row.password_hash).toMatch(/^\$argon2id\$/);
      expect(row.password_hash).not.toContain(PASSWORD);
    });

    it("stores only the sha256 of the session token, never the token itself", async () => {
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email: `t-${randomUUID()}@example.test`, password: PASSWORD });
      const token = decodeURIComponent(sidFrom(res)!.split(";")[0]!.slice(4));
      const rows = await owner.selectFrom("sessions").select("token_hash").where("user_id", "=", res.body.user.id).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.token_hash.equals(hashToken(token))).toBe(true);
      const { rows: raw } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM sessions WHERE encode(token_hash, 'escape') LIKE ${"%" + token + "%"}`.execute(owner);
      expect(raw[0]!.n).toBe("0");
    });

    it("rejects a duplicate email case-insensitively with 409", async () => {
      const email = `dup-${randomUUID()}@example.test`;
      await signUp(app, email);
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email: email.toUpperCase(), password: PASSWORD });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("email_taken");
    });

    it("validates input and never echoes the password back", async () => {
      const short = "short-pw!";
      const a = await request(app).post("/auth/signup").set(...XRW).send({ email: "not-an-email", password: PASSWORD });
      const b = await request(app).post("/auth/signup").set(...XRW).send({ email: `x-${randomUUID()}@example.test`, password: short });
      const c = await request(app).post("/auth/signup").set(...XRW).send({ email: `x-${randomUUID()}@example.test`, password: PASSWORD, admin: true });
      expect([a.status, b.status, c.status]).toEqual([400, 400, 400]);
      expect(JSON.stringify(b.body)).not.toContain(short);
    });

    it("returns 400 for malformed JSON without echoing it", async () => {
      const res = await request(app).post("/auth/signup").set(...XRW).set("Content-Type", "application/json").send('{"email": "a@b.c", "password": "secret-in-bad-json');
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("secret-in-bad-json");
    });
  });

  describe("login / me / logout", () => {
    it("logs in with the right password and /auth/me returns that user", async () => {
      const u = await signUp(app);
      const agent = request.agent(app);
      const login = await agent.post("/auth/login").set(...XRW).send({ email: u.email, password: PASSWORD });
      expect(login.status).toBe(200);
      const me = await agent.get("/auth/me");
      expect(me.status).toBe(200);
      expect(me.body.user).toEqual({ id: u.id, email: u.email });
    });

    it("gives the same 401 for a wrong password and an unknown email", async () => {
      const u = await signUp(app);
      const wrong = await request(app).post("/auth/login").set(...XRW).send({ email: u.email, password: "wrong password here" });
      const unknown = await request(app).post("/auth/login").set(...XRW).send({ email: `nobody-${randomUUID()}@example.test`, password: PASSWORD });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body).toEqual(unknown.body);
      expect(sidFrom(wrong)).toBeUndefined();
    });

    it("rejects requests with no cookie, a malformed cookie, or a random well-formed token", async () => {
      expect((await request(app).get("/auth/me")).status).toBe(401);
      expect((await request(app).get("/auth/me").set("Cookie", "sid=garbage")).status).toBe(401);
      const forged = Buffer.alloc(32, 7).toString("base64url");
      expect((await request(app).get("/auth/me").set("Cookie", `sid=${forged}`)).status).toBe(401);
    });

    it("logout revokes the session server-side, so a copied cookie stops working", async () => {
      const u = await signUp(app);
      const stolen = u.cookie;
      expect((await request(app).get("/auth/me").set("Cookie", stolen)).status).toBe(200);

      expect((await u.agent.post("/auth/logout").set(...XRW)).status).toBe(204);
      expect((await u.agent.get("/auth/me")).status).toBe(401);
      expect((await request(app).get("/auth/me").set("Cookie", stolen)).status).toBe(401);
      const left = await owner.selectFrom("sessions").select("id").where("user_id", "=", u.id).execute();
      expect(left).toHaveLength(0);
    });

    it("rejects an expired session", async () => {
      const u = await signUp(app);
      await owner.updateTable("sessions").set({ expires_at: new Date(Date.now() - 1000) }).where("user_id", "=", u.id).execute();
      expect((await u.agent.get("/auth/me")).status).toBe(401);
    });

    it("each user's /auth/me only ever returns themselves", async () => {
      const a = await signUp(app);
      const b = await signUp(app);
      expect((await a.agent.get("/auth/me")).body.user.id).toBe(a.id);
      expect((await b.agent.get("/auth/me")).body.user.id).toBe(b.id);
    });
  });

  describe("CSRF guard", () => {
    it("refuses state-changing requests without X-Requested-With", async () => {
      const res = await request(app).post("/auth/login").send({ email: "a@example.test", password: PASSWORD });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("csrf");
    });

    it("refuses a request from a foreign Origin even with the header", async () => {
      const res = await request(app).post("/auth/login").set(...XRW).set("Origin", "https://evil.example").send({ email: "a@example.test", password: PASSWORD });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("bad_origin");
    });

    it("accepts the configured web origin", async () => {
      const u = await signUp(app);
      const res = await request(app).post("/auth/login").set(...XRW).set("Origin", WEB_ORIGIN).send({ email: u.email, password: PASSWORD });
      expect(res.status).toBe(200);
    });

    it("CORS only allows the configured origin to read responses", async () => {
      const pre = await request(app).options("/auth/login").set("Origin", "https://evil.example").set("Access-Control-Request-Method", "POST").set("Access-Control-Request-Headers", "x-requested-with,content-type");
      expect(pre.headers["access-control-allow-origin"]).not.toBe("https://evil.example");
      const ok = await request(app).get("/health").set("Origin", WEB_ORIGIN);
      expect(ok.headers["access-control-allow-origin"]).toBe(WEB_ORIGIN);
      expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    });
  });

  describe("rate limiting", () => {
    it("limits login attempts per email (429 after the limit, even with the right password)", async () => {
      const limited = makeApp(db, { RL_LOGIN_PER_EMAIL_15M: 3 });
      const u = await signUp(limited);
      for (let i = 0; i < 3; i++) {
        const r = await request(limited).post("/auth/login").set(...XRW).send({ email: u.email, password: "wrong password here" });
        expect(r.status).toBe(401);
      }
      const blocked = await request(limited).post("/auth/login").set(...XRW).send({ email: u.email, password: PASSWORD });
      expect(blocked.status).toBe(429);
      // A different account is not affected by the per-email limiter.
      const other = await signUp(limited);
      const ok = await request(limited).post("/auth/login").set(...XRW).send({ email: other.email, password: PASSWORD });
      expect(ok.status).toBe(200);
    });

    it("limits signups per IP", async () => {
      const limited = makeApp(db, { RL_SIGNUP_PER_IP_1H: 2 });
      await signUp(limited);
      await signUp(limited);
      const res = await request(limited).post("/auth/signup").set(...XRW).send({ email: `x-${randomUUID()}@example.test`, password: PASSWORD });
      expect(res.status).toBe(429);
    });
  });

  it("sets security headers and hides X-Powered-By", async () => {
    const res = await request(app).get("/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBeDefined();
  });

  it("unknown routes return a JSON 404", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});
