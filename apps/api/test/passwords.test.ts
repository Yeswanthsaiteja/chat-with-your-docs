import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PASSWORD_RULES, passwordProblems } from "@app/shared";
import { hashPassword } from "../src/auth/passwords.js";
import type { Db } from "../src/db/client.js";
import { appDb, makeApp, ownerDb, PASSWORD, signUp } from "./helpers.js";

const XRW = ["X-Requested-With", "test"] as const;
const STRONG = "Blue-Kettle 42 rivers";
const DAY = 86_400_000;
const HOUR = 3_600_000;

function sidFrom(res: request.Response): string | undefined {
  return ([] as string[]).concat(res.headers["set-cookie"] ?? []).find((c) => c.startsWith("sid="));
}

describe("password rules and sessions", () => {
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

  describe("sign-up password rules", () => {
    it.each([
      ["too short", "Ab1!xyz", "length"],
      ["no uppercase", "blue-kettle 42 rivers", "upper"],
      ["no lowercase", "BLUE-KETTLE 42 RIVERS", "lower"],
      ["no number", "Blue-Kettle rivers!", "number"],
      ["no symbol", "BlueKettle42rivers", "symbol"],
      ["a common base", "MyPassword-2024", "common"],
    ])("rejects a password with %s, naming the rule, without echoing it", async (_why, password, rule) => {
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email: `r-${randomUUID()}@example.test`, password });
      expect(res.status).toBe(400);
      const expected = PASSWORD_RULES.find((r) => r.id === rule)!.message;
      expect(res.body.error.details.fields.map((f: { message: string }) => f.message)).toContain(expected);
      expect(JSON.stringify(res.body)).not.toContain(password);
    });

    it("rejects a password that contains the email name", async () => {
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email: "bluekettle@example.test", password: "BlueKettle-42 rivers" });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe("Password must not contain your email name");
    });

    it("rejects passwords over the maximum length before checking anything else", () => {
      expect(passwordProblems(`Aa1!${"x".repeat(300)}`)).toEqual(["Password must be at most 256 characters"]);
    });

    it("accepts a password that meets every rule, including non-ASCII letters", async () => {
      expect(passwordProblems(STRONG)).toEqual([]);
      expect(passwordProblems("Écrit à Bergen 7 fois")).toEqual([]);
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email: `ok-${randomUUID()}@example.test`, password: STRONG });
      expect(res.status).toBe(201);
    });

    it("login does not apply the sign-up rules, so older accounts can still sign in", async () => {
      const email = `legacy-${randomUUID()}@example.test`;
      await owner.insertInto("users").values({ id: randomUUID(), email, password_hash: await hashPassword("old weak password") }).execute();
      const res = await request(app).post("/auth/login").set(...XRW).send({ email, password: "old weak password" });
      expect(res.status).toBe(200);
    });
  });

  describe("remember me", () => {
    async function sessionRow(userId: string) {
      return owner.selectFrom("sessions").select(["remember", "expires_at"]).where("user_id", "=", userId).orderBy("created_at", "desc").executeTakeFirstOrThrow();
    }

    it("without remember: a browser-session cookie and a short server-side session", async () => {
      const res = await request(app).post("/auth/signup").set(...XRW).send({ email: `s-${randomUUID()}@example.test`, password: PASSWORD });
      const cookie = sidFrom(res)!;
      expect(cookie).not.toMatch(/Max-Age|Expires/i);
      const row = await sessionRow(res.body.user.id);
      expect(row.remember).toBe(false);
      const left = row.expires_at.getTime() - Date.now();
      expect(left).toBeGreaterThan(11 * HOUR);
      expect(left).toBeLessThanOrEqual(12 * HOUR + 60_000);
    });

    it("with remember: a persistent cookie and a 30-day server-side session", async () => {
      const u = await signUp(app);
      const res = await request(app).post("/auth/login").set(...XRW).send({ email: u.email, password: PASSWORD, remember: true });
      expect(res.status).toBe(200);
      expect(sidFrom(res)).toMatch(new RegExp(`Max-Age=${30 * 24 * 3600}`));
      const row = await sessionRow(u.id);
      expect(row.remember).toBe(true);
      expect(row.expires_at.getTime() - Date.now()).toBeGreaterThan(29 * DAY);
    });

    it("rejects a non-boolean remember value", async () => {
      const u = await signUp(app);
      const res = await request(app).post("/auth/login").set(...XRW).send({ email: u.email, password: PASSWORD, remember: "yes" });
      expect(res.status).toBe(400);
    });

    it("activity extends each session by its own lifetime", async () => {
      const short = await signUp(app);
      const longLogin = request.agent(app);
      await longLogin.post("/auth/login").set(...XRW).send({ email: short.email, password: PASSWORD, remember: true }).expect(200);
      // Pretend both sessions were last used two hours ago and are about to expire.
      await owner
        .updateTable("sessions")
        .set({ last_seen_at: new Date(Date.now() - 2 * HOUR), expires_at: new Date(Date.now() + 60_000) })
        .where("user_id", "=", short.id)
        .execute();
      await short.agent.get("/auth/me").expect(200);
      await longLogin.get("/auth/me").expect(200);
      const rows = await owner.selectFrom("sessions").select(["remember", "expires_at"]).where("user_id", "=", short.id).execute();
      const byKind = Object.fromEntries(rows.map((r) => [String(r.remember), r.expires_at.getTime() - Date.now()]));
      expect(byKind.false).toBeGreaterThan(11 * HOUR);
      expect(byKind.false).toBeLessThan(13 * HOUR);
      expect(byKind.true).toBeGreaterThan(29 * DAY);
    });

    it("an idle short session expires", async () => {
      const u = await signUp(app);
      await owner.updateTable("sessions").set({ expires_at: new Date(Date.now() - 1000) }).where("user_id", "=", u.id).execute();
      expect((await u.agent.get("/auth/me")).status).toBe(401);
    });
  });

  describe("change password", () => {
    const change = (agent: ReturnType<typeof request.agent>, body: object) => agent.post("/auth/password").set(...XRW).send(body);

    it("needs a session", async () => {
      const res = await request(app).post("/auth/password").set(...XRW).send({ currentPassword: PASSWORD, newPassword: STRONG });
      expect(res.status).toBe(401);
    });

    it("refuses a wrong current password", async () => {
      const u = await signUp(app);
      const res = await change(u.agent, { currentPassword: "Wrong password 1!", newPassword: STRONG });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("wrong_password");
    });

    it("applies the sign-up rules to the new password, and it must differ", async () => {
      const u = await signUp(app);
      expect((await change(u.agent, { currentPassword: PASSWORD, newPassword: "alllowercase only" })).status).toBe(400);
      expect((await change(u.agent, { currentPassword: PASSWORD, newPassword: PASSWORD })).status).toBe(400);
      const named = await change(u.agent, { currentPassword: PASSWORD, newPassword: `${u.email.split("@")[0]}-X9!` });
      expect(named.status).toBe(400);
      expect(named.body.error.message).toBe("Password must not contain your email name");
    });

    it("changes the password, keeps this session, and signs out every other session", async () => {
      const u = await signUp(app);
      const other = request.agent(app);
      await other.post("/auth/login").set(...XRW).send({ email: u.email, password: PASSWORD, remember: true }).expect(200);

      expect((await change(u.agent, { currentPassword: PASSWORD, newPassword: STRONG })).status).toBe(204);

      expect((await u.agent.get("/auth/me")).status).toBe(200);
      expect((await other.get("/auth/me")).status).toBe(401);
      expect((await request(app).post("/auth/login").set(...XRW).send({ email: u.email, password: PASSWORD })).status).toBe(401);
      expect((await request(app).post("/auth/login").set(...XRW).send({ email: u.email, password: STRONG })).status).toBe(200);
      const row = await owner.selectFrom("users").select("password_hash").where("id", "=", u.id).executeTakeFirstOrThrow();
      expect(row.password_hash).toMatch(/^\$argon2id\$/);
    });

    it("changing one user's password leaves other users' passwords and sessions alone", async () => {
      const a = await signUp(app);
      const b = await signUp(app);
      expect((await change(b.agent, { currentPassword: PASSWORD, newPassword: STRONG })).status).toBe(204);
      expect((await a.agent.get("/auth/me")).status).toBe(200);
      expect((await request(app).post("/auth/login").set(...XRW).send({ email: a.email, password: PASSWORD })).status).toBe(200);
    });
  });
});
