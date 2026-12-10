import { rm } from "node:fs/promises";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { createIngestProcessor } from "../src/ingest/processor.js";
import { drainBlobDeletions, runOneJob } from "../src/jobs/runner.js";
import { captureLogs } from "../src/logger.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { ask, newConversation, ok, passageWith, ScriptedModel } from "./chat-helpers.js";
import { makePdf } from "./fixtures.js";
import { appDb, makeApp, PASSWORD, signUp, tempBlobDir, testConfig, testEmbedder, upload, XRW } from "./helpers.js";

/**
 * Runs the whole product with logging at its most verbose level and checks that no
 * line carries document text, filenames, quotes, questions, passwords or session tokens.
 */
describe("logs never contain content or secrets", () => {
  const SENTINEL = "QUOKKA-SENTINEL-5150";
  const QUESTION_SENTINEL = "WOMBAT-QUESTION-8080";
  let db: Db;
  let app: Express;
  let blobDir: string;
  let capture: ReturnType<typeof captureLogs>;
  let secrets: string[] = [];

  beforeAll(async () => {
    db = appDb();
    blobDir = await tempBlobDir();
  });
  afterAll(async () => {
    capture?.stop();
    await db.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("a full run: signup, upload, ingest, chat, new version, failures, deletes", async () => {
    capture = captureLogs();
    const model = new ScriptedModel();
    app = makeApp(db, { BLOB_DIR: blobDir }, { answerModel: model });
    const blobs = new LocalBlobStore(blobDir);
    const deps = { db, blobs, config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder: testEmbedder() }), workerId: "t" };

    const user = await signUp(app);
    secrets = [PASSWORD, user.cookie.replace(/^sid=/, "")];
    const doc = `# Field Manual ${SENTINEL}\n\n## Safety\n\nThe ${SENTINEL} valve must be closed before maintenance on pump station four.\n`;
    const id = (await upload(user, `${SENTINEL}.md`, doc)).body.document.id as string;
    await upload(user, `broken-${SENTINEL}.pdf`, makePdf([""]).subarray(0, 60)).expect((r) => expect([202, 415]).toContain(r.status));
    while (await runOneJob(deps));

    const conv = await newConversation(user);
    model.script = (_q, ps) =>
      ok({ status: "answered", claims: [{ text: `Close the ${SENTINEL} valve first.`, citations: [{ passage_id: passageWith(ps, "valve"), quote: `The ${SENTINEL} valve must be closed before maintenance` }] }] });
    const a = await ask(user, conv, `Which valve (${QUESTION_SENTINEL}) must be closed before maintenance on pump station four?`);
    expect(a.assistant!.status).toBe("answered");
    model.script = () => {
      throw new Error(`model blew up with ${SENTINEL}`); // even an error message carrying content must not be logged
    };
    const failed = await ask(user, conv, `Again (${QUESTION_SENTINEL}): which valve must be closed before maintenance on pump station four?`);
    expect(failed.assistant!).toMatchObject({ status: "error", errorCode: "internal" });

    await upload(user, `${SENTINEL}.md`, `${doc}\nRevised ${SENTINEL}.\n`, { replaces: id }).expect(202);
    while (await runOneJob(deps));
    await drainBlobDeletions(db, blobs);
    await user.agent.post("/auth/login").set(...XRW).send({ email: user.email, password: `${SENTINEL}-wrong` }).expect(401);
    await user.agent.delete(`/documents/${id}`).set(...XRW).expect(204);
    await user.agent.delete(`/conversations/${conv}`).set(...XRW).expect(204);
    await user.agent.delete("/auth/account").set(...XRW).send({ password: PASSWORD }).expect(204);
    capture.stop();

    const all = capture.lines.join("");
    // The run really was logged, including the failure paths.
    const msgs = capture.lines.map((l) => (JSON.parse(l) as { msg: string }).msg);
    for (const m of ["ingestion done", "ingestion failed", "answer verified", "chat pipeline error", "document deleted", "account deleted"]) {
      expect(msgs, m).toContain(m);
    }
    for (const s of [SENTINEL, QUESTION_SENTINEL, ...secrets, "valve", "pump station", user.email]) {
      expect(all.includes(s), `logs contain ${JSON.stringify(s.slice(0, 12))}…`).toBe(false);
    }
  }, 120_000);
});
