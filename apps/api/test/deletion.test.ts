import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Express } from "express";
import { sql } from "kysely";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REDACTED_TEXT } from "@app/shared";
import type { Db } from "../src/db/client.js";
import { TENANT_TABLES } from "../src/db/schema.js";
import { createIngestProcessor } from "../src/ingest/processor.js";
import { runOneJob } from "../src/jobs/runner.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { ask, newConversation, ok, passageWith, ScriptedModel } from "./chat-helpers.js";
import { appDb, makeApp, ownerDb, PASSWORD, signUp, tempBlobDir, testConfig, testEmbedder, upload, XRW, type TestUser } from "./helpers.js";

// Each document carries a unique marker so we can search the whole database for leftovers.
const ALPHA_V1 = "# Alpha Policy\n\n## Parking\n\nVisitors park in lot ZEPHYRQ on level two and must register at the north gate.\n";
const ALPHA_V2 = "# Alpha Policy\n\n## Parking\n\nVisitors park in lot ZEPHYRQ on level three and must register at the south gate.\n";
const BETA = "# Beta Handbook\n\n## Lunch\n\nThe canteen KESTRELW serves lunch from 12:00 until 14:30 on weekdays.\n";

describe("deletion", () => {
  let db: Db;
  let owner: Db;
  let app: Express;
  let blobDir: string;
  let user: TestUser;
  const model = new ScriptedModel();

  const drainJobs = async () => {
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder: testEmbedder() }), workerId: "t" };
    while (await runOneJob(deps));
  };
  const filesOf = async (userId: string) => readdir(path.join(blobDir, "objects", userId)).catch(() => [] as string[]);

  /**
   * The user's rows whose text mentions `marker`, across every text column that can hold document content.
   * (Scoped to the user under test: other tests' users upload the same fixtures.)
   */
  const rowsMentioning = async (marker: string, userId = user.id) => {
    const like = `%${marker}%`;
    const { rows } = await sql<{ t: string; n: string }>`
      select 'chunks' t, count(*) n from chunks where user_id = ${userId} and (content like ${like} or embed_text like ${like})
      union all select 'claim_citations', count(*) from claim_citations where user_id = ${userId} and quote like ${like}
      union all select 'message_claims', count(*) from message_claims where user_id = ${userId} and text like ${like}
      union all select 'documents', count(*) from documents where user_id = ${userId} and display_name like ${like}
      union all select 'versions', count(*) from document_versions where user_id = ${userId} and original_filename like ${like}
    `.execute(owner);
    return rows.filter((r) => Number(r.n) > 0).map((r) => r.t);
  };

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    app = makeApp(db, { BLOB_DIR: blobDir }, { answerModel: model });
  });
  beforeEach(async () => {
    model.reset();
    user = await signUp(app);
  });
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  async function setup() {
    const alpha = (await upload(user, "alpha.md", ALPHA_V1)).body.document.id as string;
    await drainJobs();
    await upload(user, "alpha.md", ALPHA_V2, { replaces: alpha }).expect(202); // a retired version exists too
    const beta = (await upload(user, "beta.md", BETA)).body.document.id as string;
    await drainJobs();
    return { alpha, beta };
  }

  it("deleting a document erases it everywhere and redacts answers that quoted it", async () => {
    const { alpha, beta } = await setup();

    // One answer mixes both documents; another relies on alpha only.
    const mixed = await newConversation(user);
    model.script = (_q, ps) =>
      ok({
        status: "answered",
        claims: [
          { text: "Visitors park on level three.", citations: [{ passage_id: passageWith(ps, "ZEPHYRQ"), quote: "Visitors park in lot ZEPHYRQ on level three" }] },
          { text: "Lunch is served from 12:00.", citations: [{ passage_id: passageWith(ps, "KESTRELW"), quote: "serves lunch from 12:00 until 14:30" }] },
          {
            text: "Both facilities are signposted.",
            citations: [
              { passage_id: passageWith(ps, "KESTRELW"), quote: "The canteen KESTRELW serves lunch" },
              { passage_id: passageWith(ps, "ZEPHYRQ"), quote: "must register at the south gate" },
            ],
          },
        ],
      });
    const m1 = await ask(user, mixed, "Where do visitors park in lot ZEPHYRQ and when is lunch at canteen KESTRELW?");
    expect(m1.assistant!.claims).toHaveLength(3);
    const alphaOnly = await newConversation(user, { documentIds: [alpha] });
    model.script = (_q, ps) => ok({ status: "answered", claims: [{ text: "Register at the south gate.", citations: [{ passage_id: passageWith(ps, "ZEPHYRQ"), quote: "must register at the south gate" }] }] });
    const m2 = await ask(user, alphaOnly, "Where do visitors to lot ZEPHYRQ register?");
    const alphaCitation = m2.assistant!.claims[0]!.citations[0]!.id;
    const bothScoped = await newConversation(user, { documentIds: [alpha, beta] });
    expect(await filesOf(user.id)).toHaveLength(2);

    await user.agent.delete(`/documents/${alpha}`).set(...XRW).expect(204);

    // Nothing of alpha remains in any table or on disk.
    expect(await rowsMentioning("ZEPHYRQ")).toEqual([]);
    expect(await rowsMentioning("alpha.md")).toEqual([]);
    expect(await owner.selectFrom("documents").select("id").where("id", "=", alpha).execute()).toHaveLength(0);
    expect(await owner.selectFrom("document_versions").select("id").where("document_id", "=", alpha).execute()).toHaveLength(0);
    expect(await owner.selectFrom("claim_citations").select("id").where("document_id", "=", alpha).execute()).toHaveLength(0);
    expect(await owner.selectFrom("ingestion_jobs").select("id").where("user_id", "=", user.id).where("status", "!=", "done").execute()).toHaveLength(0);
    expect(await owner.selectFrom("blob_deletions").selectAll().execute()).toHaveLength(0);
    expect(await filesOf(user.id)).toHaveLength(1); // beta's file only
    expect(await rowsMentioning("KESTRELW")).not.toEqual([]); // beta untouched

    // The mixed answer keeps only the statement that relied on beta alone.
    const mixedNow = (await user.agent.get(`/conversations/${mixed}`).expect(200)).body.messages[1];
    expect(mixedNow).toMatchObject({ status: "answered", removedClaims: 2 });
    expect(mixedNow.claims.map((c: { text: string }) => c.text)).toEqual(["Lunch is served from 12:00."]);
    // The alpha-only answer is fully redacted; the user's own question stays.
    const alphaNow = (await user.agent.get(`/conversations/${alphaOnly}`).expect(200)).body;
    expect(alphaNow.messages[0].content).toBe("Where do visitors to lot ZEPHYRQ register?");
    expect(alphaNow.messages[1]).toMatchObject({ status: "redacted", content: REDACTED_TEXT, claims: [], removedClaims: 1 });
    await user.agent.get(`/citations/${alphaCitation}`).expect(404);

    // Scopes drop the id; a conversation scoped only to alpha now searches nothing.
    expect(alphaNow.conversation.documentIds).toEqual([]);
    expect((await user.agent.get(`/conversations/${bothScoped}`).expect(200)).body.conversation.documentIds).toEqual([beta]);

    // It can't be found, cited or opened any more.
    await user.agent.get(`/documents/${alpha}`).expect(404);
    await user.agent.delete(`/documents/${alpha}`).set(...XRW).expect(404);
    model.reset();
    const again = await ask(user, await newConversation(user), "Where do visitors park in lot ZEPHYRQ?");
    expect(model.answerCalls.flatMap((c) => c.passages).some((p) => p.content.includes("ZEPHYRQ"))).toBe(false);
    expect(again.assistant!.claims).toEqual([]);
  });

  it("an answer being written while its document is deleted can't cite it", async () => {
    const { alpha } = await setup();
    model.script = async (_q, ps) => {
      await user.agent.delete(`/documents/${alpha}`).set(...XRW).expect(204);
      return ok({ status: "answered", claims: [{ text: "Level three.", citations: [{ passage_id: passageWith(ps, "ZEPHYRQ"), quote: "Visitors park in lot ZEPHYRQ on level three" }] }] });
    };
    const { assistant } = await ask(user, await newConversation(user), "Where do visitors park in lot ZEPHYRQ?");
    expect(assistant).toMatchObject({ status: "not_found", claims: [] });
    expect(await rowsMentioning("ZEPHYRQ")).toEqual([]);
  });

  it("deleting a document that is still queued for ingestion leaves nothing behind", async () => {
    const id = (await upload(user, "alpha.md", ALPHA_V1)).body.document.id as string;
    await user.agent.delete(`/documents/${id}`).set(...XRW).expect(204);
    await drainJobs();
    expect(await owner.selectFrom("ingestion_jobs").select("id").where("user_id", "=", user.id).execute()).toHaveLength(0);
    expect(await rowsMentioning("ZEPHYRQ")).toEqual([]);
    expect(await filesOf(user.id)).toHaveLength(0);
  });

  it("another user's document: 404 for delete, and it survives", async () => {
    const other = await signUp(app);
    const theirs = (await upload(other, "alpha.md", ALPHA_V1)).body.document.id as string;
    const res = await user.agent.delete(`/documents/${theirs}`).set(...XRW);
    expect(res.status).toBe(404);
    const missing = await user.agent.delete("/documents/00000000-0000-4000-8000-000000000000").set(...XRW);
    expect(missing.body).toEqual(res.body);
    await user.agent.delete("/documents/not-a-uuid").set(...XRW).expect(404);
    await other.agent.get(`/documents/${theirs}`).expect(200);
    await request(app).delete(`/documents/${theirs}`).set(...XRW).expect(401);
  });

  describe("account", () => {
    it("needs the right password and changes nothing otherwise", async () => {
      await setup();
      await user.agent.delete("/auth/account").set(...XRW).send({ password: "wrong password here" }).expect(403);
      await user.agent.delete("/auth/account").set(...XRW).send({}).expect(400);
      await user.agent.get("/documents").expect(200);
      expect(await filesOf(user.id)).toHaveLength(2);
    });

    it("deletes every row and file the user owns, signs out, and frees the email", async () => {
      const { alpha } = await setup();
      const conv = await newConversation(user);
      model.script = (_q, ps) => ok({ status: "answered", claims: [{ text: "Level three.", citations: [{ passage_id: passageWith(ps, "ZEPHYRQ"), quote: "Visitors park in lot ZEPHYRQ on level three" }] }] });
      await ask(user, conv, "Where do visitors park in lot ZEPHYRQ?");
      const bystander = await signUp(app);
      await upload(bystander, "beta.md", BETA).expect(202);

      const res = await user.agent.delete("/auth/account").set(...XRW).send({ password: PASSWORD }).expect(204);
      expect(String(res.headers["set-cookie"])).toMatch(/sid=;/);

      for (const t of TENANT_TABLES) {
        const col = t === "users" ? "id" : "user_id";
        const { rows } = await sql<{ n: string }>`select count(*) n from ${sql.table(t)} where ${sql.ref(col)} = ${user.id}`.execute(owner);
        expect(Number(rows[0]!.n), t).toBe(0);
      }
      expect(await owner.selectFrom("ingestion_jobs").select("id").where("user_id", "=", user.id).execute()).toHaveLength(0);
      expect(await owner.selectFrom("blob_deletions").selectAll().execute()).toHaveLength(0);
      expect(await filesOf(user.id)).toHaveLength(0);
      await expect(readdir(path.join(blobDir, "objects", user.id))).rejects.toMatchObject({ code: "ENOENT" }); // not even an empty folder named after them
      expect(await rowsMentioning("ZEPHYRQ")).toEqual([]);

      // The old session is dead, even replayed from another client; the email is free again.
      await request(app).get("/auth/me").set("Cookie", user.cookie).expect(401);
      await user.agent.get(`/documents/${alpha}`).expect(401);
      await request(app).post("/auth/login").set(...XRW).send({ email: user.email, password: PASSWORD }).expect(401);
      await request(app).post("/auth/signup").set(...XRW).send({ email: user.email, password: PASSWORD }).expect(201);

      // Other users are untouched.
      expect((await bystander.agent.get("/documents").expect(200)).body.documents).toHaveLength(1);
      expect(await filesOf(bystander.id)).toHaveLength(1);
    });

    it("requires a signed-in session", async () => {
      await request(app).delete("/auth/account").set(...XRW).send({ password: PASSWORD }).expect(401);
    });
  });
});
