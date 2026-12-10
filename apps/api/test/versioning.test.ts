import { access, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Express } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { createIngestProcessor } from "../src/ingest/processor.js";
import { runOneJob } from "../src/jobs/runner.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { ask, newConversation, ok, passageWith, ScriptedModel } from "./chat-helpers.js";
import { appDb, makeApp, ownerDb, signUp, tempBlobDir, testConfig, testEmbedder, upload, type TestUser } from "./helpers.js";

const V1 = "# Office Guide\n\n## Hours\n\nThe Lisbon office opens at 7:00 every weekday and the front desk closes at 16:00.\n";
const V2 = "# Office Guide\n\n## Hours\n\nThe Lisbon office opens at 9:30 every weekday and the front desk closes at 18:00.\n";

const exists = (p: string) => access(p).then(() => true, () => false);

describe("versioning", () => {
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
  const versionsOf = (documentId: string) =>
    owner.selectFrom("document_versions").select(["id", "version_no", "retired_at", "blob_key", "status"]).where("document_id", "=", documentId).orderBy("version_no").execute();
  const chunkCount = async (versionId: string) =>
    Number((await owner.selectFrom("chunks").select(({ fn }) => fn.countAll<string>().as("n")).where("version_id", "=", versionId).executeTakeFirstOrThrow()).n);

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    app = makeApp(db, { BLOB_DIR: blobDir }, { answerModel: model });
  });
  beforeEach(async () => {
    model.reset();
    user = await signUp(app); // a fresh user per test keeps name/hash checks independent
  });
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("asks before treating a same-name upload as a new version", async () => {
    const first = await upload(user, "Office Guide.md", V1);
    const res = await upload(user, "office guide.MD", V2);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("name_conflict");
    expect(res.body.error.details.document).toMatchObject({ id: first.body.document.id, versionCount: 1 });
    expect(await versionsOf(first.body.document.id)).toHaveLength(1);
  });

  it("a confirmed new version retires the old one: chunks, embeddings and file are gone, and only v2 is searchable", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    await drainJobs();
    const [v1] = await versionsOf(docId);
    expect(await chunkCount(v1!.id)).toBeGreaterThan(0);
    const v1File = path.join(blobDir, "objects", v1!.blob_key!);
    expect(await exists(v1File)).toBe(true);

    // A conversation that cited v1 before the change.
    const conv = await newConversation(user);
    model.script = (_q, ps) => ok({ status: "answered", claims: [{ text: "Opens at 7:00.", citations: [{ passage_id: passageWith(ps, "7:00"), quote: "The Lisbon office opens at 7:00 every weekday" }] }] });
    const before = await ask(user, conv, "When does the Lisbon office open?");
    const oldCitation = before.assistant!.claims[0]!.citations[0]!;
    expect(oldCitation).toMatchObject({ versionNo: 1, superseded: false });

    const res = await upload(user, "Office Guide.md", V2, { replaces: docId });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "new_version", retiredVersionNo: 1, document: { id: docId, versionCount: 2, current: { versionNo: 2, status: "queued" } } });

    // Retired in the same request: metadata only.
    const [r1, r2] = await versionsOf(docId);
    expect(r1).toMatchObject({ version_no: 1, blob_key: null });
    expect(r1!.retired_at).not.toBeNull();
    expect(r2).toMatchObject({ version_no: 2, retired_at: null });
    expect(await chunkCount(v1!.id)).toBe(0);
    expect(await exists(v1File)).toBe(false);
    expect(await owner.selectFrom("blob_deletions").selectAll().execute()).toHaveLength(0);

    // Even before v2 finishes ingesting, nothing from v1 can be retrieved.
    model.reset();
    const during = await ask(user, conv, "When does the Lisbon office open at 7:00?");
    expect(during.assistant!.status).toBe("not_found");
    expect(model.answerCalls).toHaveLength(0);

    await drainJobs();
    model.script = (_q, ps) => ok({ status: "answered", claims: [{ text: "Opens at 9:30.", citations: [{ passage_id: passageWith(ps, "9:30"), quote: "The Lisbon office opens at 9:30 every weekday" }] }] });
    const after = await ask(user, conv, "When does the Lisbon office open?");
    const seen = model.answerCalls.flatMap((c) => c.passages.map((p) => p.content)).join("\n");
    expect(seen).toContain("9:30");
    expect(seen).not.toContain("7:00");
    expect(after.assistant!.claims[0]!.citations[0]).toMatchObject({ versionNo: 2, superseded: false });

    // The old answer stays readable as history but is marked, and its passage is gone.
    const detail = await user.agent.get(`/conversations/${conv}`).expect(200);
    expect(detail.body.messages[1].claims[0].citations[0]).toMatchObject({ id: oldCitation.id, versionNo: 1, superseded: true });
    const cit = await user.agent.get(`/citations/${oldCitation.id}`).expect(200);
    expect(cit.body).toMatchObject({ citation: { superseded: true }, passage: null });
  });

  it("a version still waiting to be ingested is replaced cleanly (its job is cancelled)", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    const [v1] = await versionsOf(docId);
    await upload(user, "Office Guide.md", V2, { replaces: docId }).expect(202);
    expect(await owner.selectFrom("ingestion_jobs").select("id").where("version_id", "=", v1!.id).execute()).toHaveLength(0);
    await drainJobs();
    const [r1, r2] = await versionsOf(docId);
    expect(await chunkCount(r1!.id)).toBe(0);
    expect(r2!.status).toBe("ready");
  });

  it("keep both: the new file becomes a separate document with a distinct name", async () => {
    const first = await upload(user, "Office Guide.md", V1);
    const res = await upload(user, "Office Guide.md", V2, { keep_separate: "true" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "created", document: { name: "Office Guide (2).md" } });
    expect(res.body.document.id).not.toBe(first.body.document.id);
    const third = await upload(user, "office guide.md", "third copy, different bytes", { keep_separate: "true" });
    expect(third.body.document.name).toBe("office guide (3).md");
  });

  it("an exact duplicate is not re-ingested, even when offered as a new version", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    const res = await upload(user, "Office Guide v2.md", V1, { replaces: docId });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "duplicate", document: { id: docId } });
    expect(await versionsOf(docId)).toHaveLength(1);
    expect(await readdir(path.join(blobDir, "objects", user.id)).catch(() => [])).toHaveLength(1); // no orphaned upload
  });

  it("re-uploading an old version's bytes later is a real new version (it was purged)", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    await upload(user, "Office Guide.md", V2, { replaces: docId }).expect(202);
    const back = await upload(user, "Office Guide.md", V1, { replaces: docId });
    expect(back.body).toMatchObject({ status: "new_version", retiredVersionNo: 2, document: { current: { versionNo: 3 } } });
  });

  it("concurrent new versions never leave two live versions", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => upload(user, "Office Guide.md", `${V2}\nrevision ${i}`, { replaces: docId })));
    expect(results.map((r) => r.status).every((s) => s === 202)).toBe(true);
    const versions = await versionsOf(docId);
    expect(versions.map((v) => v.version_no)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(versions.filter((v) => v.retired_at === null)).toHaveLength(1);
    expect(versions.filter((v) => v.blob_key !== null)).toHaveLength(1);
    expect(await readdir(path.join(blobDir, "objects", user.id))).toHaveLength(1);
  });

  it("the same bytes uploaded as a new version twice at once are stored once", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    const results = await Promise.all([1, 2, 3].map(() => upload(user, "Office Guide.md", V2, { replaces: docId })));
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 202)) expect([200, 409]).toContain(r.status);
    const versions = await versionsOf(docId);
    expect(versions).toHaveLength(2);
    expect(versions.filter((v) => v.retired_at === null)).toHaveLength(1);
  });

  it("can't add a version to someone else's document (404, nothing stored)", async () => {
    const other = await signUp(app);
    const theirs = (await upload(other, "Office Guide.md", V1)).body.document.id as string;
    const res = await upload(user, "Office Guide.md", V2, { replaces: theirs });
    expect(res.status).toBe(404);
    expect(await versionsOf(theirs)).toHaveLength(1);
    expect(await readdir(path.join(blobDir, "objects", user.id)).catch(() => [])).toHaveLength(0);
    const missing = await upload(user, "Office Guide.md", V2, { replaces: "00000000-0000-4000-8000-000000000000" });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual(res.body);
  });

  it("validates the upload choice fields", async () => {
    const docId = (await upload(user, "Office Guide.md", V1)).body.document.id as string;
    await upload(user, "a.md", "x y z", { replaces: "not-a-uuid" }).expect(400);
    await upload(user, "a.md", "x y z", { replaces: docId, keep_separate: "true" }).expect(400);
    await upload(user, "a.md", "x y z", { keep_separate: "yes" }).expect(400);
    await upload(user, "a.md", "x y z", { surprise: "1" }).expect(400);
  });
});
