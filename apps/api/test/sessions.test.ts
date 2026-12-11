import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionDto } from "@app/shared";
import { deviceLabel } from "../src/auth/device.js";
import type { Db } from "../src/db/client.js";
import { appDb, makeApp, ownerDb, PASSWORD, signUp } from "./helpers.js";

const XRW = ["X-Requested-With", "test"] as const;

const UA = {
  chromeMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  edgeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  safariIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
};

describe("device labels", () => {
  it.each([
    [UA.chromeMac, "Chrome on macOS"],
    [UA.edgeWindows, "Edge on Windows"],
    [UA.safariIphone, "Safari on iPhone"],
    [UA.firefoxLinux, "Firefox on Linux"],
    [UA.chromeAndroid, "Chrome on Android"],
    ["curl/8.7.1", null],
    ["", null],
    [undefined, null],
  ])("%s → %s", (ua, label) => {
    expect(deviceLabel(ua)).toBe(label);
  });

  it("never keeps version numbers or the raw header", () => {
    const label = deviceLabel(UA.chromeMac)!;
    expect(label).not.toMatch(/\d/);
    expect(label.length).toBeLessThanOrEqual(64);
  });
});

describe("active sessions", () => {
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

  /** A second browser for the same account. */
  async function signIn(email: string, ua: string, remember = false) {
    const agent = request.agent(app);
    await agent.post("/auth/login").set(...XRW).set("User-Agent", ua).send({ email, password: PASSWORD, remember }).expect(200);
    return agent;
  }

  async function list(agent: ReturnType<typeof request.agent>): Promise<SessionDto[]> {
    const res = await agent.get("/auth/sessions").expect(200);
    return res.body.sessions as SessionDto[];
  }

  it("lists each browser with its device, flags the current one, and exposes no token data", async () => {
    const alice = await signUp(app);
    const laptop = await signIn(alice.email, UA.chromeMac, true);
    const phone = await signIn(alice.email, UA.safariIphone);

    const fromLaptop = await list(laptop);
    expect(fromLaptop).toHaveLength(3); // sign-up + two sign-ins
    expect(fromLaptop.filter((s) => s.current)).toHaveLength(1);
    expect(fromLaptop.find((s) => s.current)).toMatchObject({ device: "Chrome on macOS", remember: true });
    expect(fromLaptop.map((s) => s.device)).toContain("Safari on iPhone");
    expect(Object.keys(fromLaptop[0]!).sort()).toEqual(["createdAt", "current", "device", "id", "lastSeenAt", "remember"]);

    // Each browser sees itself as current.
    expect((await list(phone)).find((s) => s.current)?.device).toBe("Safari on iPhone");

    // Only the label is stored, never the raw User-Agent.
    const stored = await owner.selectFrom("sessions").select("device").where("user_id", "=", alice.id).execute();
    expect(stored.map((s) => s.device)).not.toContain(UA.chromeMac);
  });

  it("signs out one other browser: its cookie stops working, this one keeps working", async () => {
    const alice = await signUp(app);
    const laptop = await signIn(alice.email, UA.chromeMac);
    const phone = await signIn(alice.email, UA.safariIphone);

    const phoneSession = (await list(laptop)).find((s) => s.device === "Safari on iPhone")!;
    const res = await laptop.delete(`/auth/sessions/${phoneSession.id}`).set(...XRW).expect(204);
    expect(res.headers["set-cookie"]).toBeUndefined(); // not this browser's session, so its cookie is untouched

    await phone.get("/auth/me").expect(401);
    await laptop.get("/auth/me").expect(200);
    expect((await list(laptop)).map((s) => s.id)).not.toContain(phoneSession.id);
  });

  it("signing out the current session from the list clears its cookie", async () => {
    const alice = await signUp(app);
    const current = (await list(alice.agent)).find((s) => s.current)!;
    const res = await alice.agent.delete(`/auth/sessions/${current.id}`).set(...XRW).expect(204);
    expect(([] as string[]).concat(res.headers["set-cookie"] ?? []).some((c) => c.startsWith("sid=;"))).toBe(true);
    await alice.agent.get("/auth/me").expect(401);
  });

  it("signs out every other browser at once", async () => {
    const alice = await signUp(app);
    const laptop = await signIn(alice.email, UA.chromeMac);
    const phone = await signIn(alice.email, UA.safariIphone);

    await laptop.delete("/auth/sessions").set(...XRW).expect(204);
    await alice.agent.get("/auth/me").expect(401);
    await phone.get("/auth/me").expect(401);
    const left = await list(laptop);
    expect(left).toHaveLength(1);
    expect(left[0]!.current).toBe(true);
  });

  it("can't see or end another user's sessions: 404, never 403", async () => {
    const alice = await signUp(app);
    const bob = await signUp(app);
    const aliceSession = (await list(alice.agent))[0]!;

    expect((await list(bob.agent)).map((s) => s.id)).not.toContain(aliceSession.id);
    const res = await bob.agent.delete(`/auth/sessions/${aliceSession.id}`).set(...XRW);
    expect(res.status).toBe(404);
    await bob.agent.delete(`/auth/sessions/${randomUUID()}`).set(...XRW).expect(404);
    await bob.agent.delete("/auth/sessions/not-a-uuid").set(...XRW).expect(404);
    await alice.agent.get("/auth/me").expect(200);

    // "Sign out everywhere else" for Bob leaves Alice alone.
    await bob.agent.delete("/auth/sessions").set(...XRW).expect(204);
    await alice.agent.get("/auth/me").expect(200);
  });

  it("leaves out expired sessions", async () => {
    const alice = await signUp(app);
    const old = await signIn(alice.email, UA.firefoxLinux);
    await owner.updateTable("sessions").set({ expires_at: new Date(Date.now() - 1000) }).where("user_id", "=", alice.id).where("device", "=", "Firefox on Linux").execute();

    await old.get("/auth/me").expect(401);
    expect((await list(alice.agent)).map((s) => s.device)).not.toContain("Firefox on Linux");
  });

  it("requires a signed-in user and the CSRF header", async () => {
    await request(app).get("/auth/sessions").expect(401);
    const alice = await signUp(app);
    const res = await alice.agent.delete("/auth/sessions");
    expect(res.status).toBe(403);
    await alice.agent.get("/auth/me").expect(200);
  });
});
