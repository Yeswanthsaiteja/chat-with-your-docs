import { rm } from "node:fs/promises";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client.js";
import { createIngestProcessor } from "../src/ingest/processor.js";
import { runOneJob } from "../src/jobs/runner.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { ask, newConversation, ok, passageWith, ScriptedModel } from "./chat-helpers.js";
import { appDb, makeApp, ownerDb, signUp, tempBlobDir, testConfig, testEmbedder, upload, XRW, type TestUser } from "./helpers.js";
import { HANDBOOK_MD } from "./retrieval-fixtures.js";

describe("conversations", () => {
  let db: Db;
  let owner: Db;
  let app: Express;
  let blobDir: string;
  let alice: TestUser;
  let bob: TestUser;
  let aliceDoc: string;
  let aliceConv: string;
  let aliceCitation: string;
  const model = new ScriptedModel();

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    app = makeApp(db, { BLOB_DIR: blobDir }, { answerModel: model });
    alice = await signUp(app);
    bob = await signUp(app);
    aliceDoc = (await upload(alice, "handbook.md", HANDBOOK_MD)).body.document.id;
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder: testEmbedder() }), workerId: "t" };
    while (await runOneJob(deps));
    aliceConv = await newConversation(alice, { title: "Benefits" });
    model.script = (_q, ps) =>
      ok({ status: "answered", claims: [{ text: "Dental starts after 90 days.", citations: [{ passage_id: passageWith(ps, "Dental cover"), quote: "Dental cover starts after 90 days of continuous employment." }] }] });
    const { assistant } = await ask(alice, aliceConv, "When does dental coverage begin?");
    aliceCitation = assistant!.claims[0]!.citations[0]!.id;
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("lists a new conversation first even when the app's clock is ahead of the database's", async () => {
    // Every conversation timestamp must come from one clock (Postgres): a skewed app clock once misordered the list.
    const older = await newConversation(alice, { title: "Older" });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60 * 1000 });
    try {
      await ask(alice, older, "When does dental coverage begin?");
    } finally {
      vi.useRealTimers();
    }
    const newer = await newConversation(alice, { title: "Newer" });
    const list = await alice.agent.get("/conversations").expect(200);
    expect(list.body.conversations[0]).toMatchObject({ id: newer });
    await alice.agent.delete(`/conversations/${older}`).set(...XRW).expect(204);
    await alice.agent.delete(`/conversations/${newer}`).set(...XRW).expect(204);
  });

  it("creates, lists, renames, rescopes and deletes", async () => {
    const id = await newConversation(alice);
    let list = await alice.agent.get("/conversations").expect(200);
    expect(list.body.conversations[0]).toMatchObject({ id, title: "New conversation", documentIds: null });

    const patched = await alice.agent.patch(`/conversations/${id}`).set(...XRW).send({ title: "Renamed", documentIds: [aliceDoc] }).expect(200);
    expect(patched.body.conversation).toMatchObject({ title: "Renamed", documentIds: [aliceDoc] });
    await alice.agent.patch(`/conversations/${id}`).set(...XRW).send({ documentIds: null }).expect(200);

    await alice.agent.delete(`/conversations/${id}`).set(...XRW).expect(204);
    await alice.agent.get(`/conversations/${id}`).expect(404);
    list = await alice.agent.get("/conversations").expect(200);
    expect(list.body.conversations.some((c: { id: string }) => c.id === id)).toBe(false);
  });

  it("deleting a conversation hard-deletes its messages, claims and citation snapshots", async () => {
    const id = await newConversation(alice);
    await ask(alice, id, "When does dental coverage begin?");
    const msgIds = (await owner.selectFrom("messages").select("id").where("conversation_id", "=", id).execute()).map((m) => m.id);
    expect(msgIds.length).toBe(2);
    await alice.agent.delete(`/conversations/${id}`).set(...XRW).expect(204);
    expect(await owner.selectFrom("messages").select("id").where("conversation_id", "=", id).execute()).toHaveLength(0);
    expect(await owner.selectFrom("message_claims").select("id").where("message_id", "in", msgIds).execute()).toHaveLength(0);
    expect(
      await owner.selectFrom("claim_citations as c").innerJoin("message_claims as m", "m.id", "c.claim_id").select("c.id").where("m.message_id", "in", msgIds).execute(),
    ).toHaveLength(0);
  });

  it("rejects scoping to documents that aren't yours, without revealing whether they exist", async () => {
    const bobs = await bob.agent.post("/conversations").set(...XRW).send({ documentIds: [aliceDoc] }).expect(400);
    const missing = await bob.agent.post("/conversations").set(...XRW).send({ documentIds: ["00000000-0000-4000-8000-000000000000"] }).expect(400);
    expect(bobs.body).toEqual(missing.body);
  });

  it("another user gets 404 for every conversation and citation route", async () => {
    await bob.agent.get(`/conversations/${aliceConv}`).expect(404);
    await bob.agent.patch(`/conversations/${aliceConv}`).set(...XRW).send({ title: "pwned" }).expect(404);
    await bob.agent.delete(`/conversations/${aliceConv}`).set(...XRW).expect(404);
    await bob.agent.post(`/conversations/${aliceConv}/messages`).set(...XRW).send({ question: "hi" }).expect(404);
    await bob.agent.get(`/citations/${aliceCitation}`).expect(404);
    expect((await bob.agent.get("/conversations").expect(200)).body.conversations).toEqual([]);
    // Alice's data is untouched.
    const mine = await alice.agent.get(`/conversations/${aliceConv}`).expect(200);
    expect(mine.body.conversation.title).toBe("Benefits");
    expect(mine.body.messages).toHaveLength(2);
  });

  it("invalid ids are 404 and unauthenticated requests are 401", async () => {
    await alice.agent.get("/conversations/not-a-uuid").expect(404);
    await alice.agent.get("/citations/123").expect(404);
    const anon = makeApp(db);
    const { default: request } = await import("supertest");
    await request(anon).get("/conversations").expect(401);
    await request(anon).post(`/conversations/${aliceConv}/messages`).set(...XRW).send({ question: "hi" }).expect(401);
  });

  it("Bob asking the identical question never sees Alice's passages", async () => {
    model.reset();
    const conv = await newConversation(bob);
    const { assistant } = await ask(bob, conv, "When does dental coverage begin?");
    expect(assistant!.status).toBe("not_found");
    expect(model.answerCalls).toHaveLength(0); // nothing retrieved, so the model is never called
  });
});
