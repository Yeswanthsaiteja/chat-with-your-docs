import { rm } from "node:fs/promises";
import type { Express } from "express";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withUser, type Db } from "../src/db/client.js";
import { claimNextJob, PermanentJobError } from "../src/jobs/queue.js";
import { drainBlobDeletions, notImplementedProcessor, runOneJob, type IngestProcessor } from "../src/jobs/runner.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { appDb, makeApp, ownerDb, signUp, tempBlobDir, testConfig, upload, type TestUser } from "./helpers.js";

describe("ingestion queue and worker runner", () => {
  let db: Db;
  let owner: Db;
  let app: Express;
  let blobDir: string;
  let blobs: LocalBlobStore;
  let user: TestUser;
  let n = 0;

  const cfg = () => testConfig({ BLOB_DIR: blobDir });
  const run = (processor: IngestProcessor, workerId = "w1") => runOneJob({ db, blobs, config: cfg(), processor, workerId });
  const versionOf = (versionId: string) => owner.selectFrom("document_versions").selectAll().where("id", "=", versionId).executeTakeFirstOrThrow();
  const jobOf = (versionId: string) => owner.selectFrom("ingestion_jobs").selectAll().where("version_id", "=", versionId).executeTakeFirstOrThrow();
  const uploadOne = async () => (await upload(user, `doc-${++n}.txt`, `content number ${n} ${Math.random()}`)).body.document.current.id as string;

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    blobs = new LocalBlobStore(blobDir);
    app = makeApp(db, { BLOB_DIR: blobDir });
    user = await signUp(app);
  });
  beforeEach(async () => {
    // The queue is global; start each test from an empty one.
    await owner.deleteFrom("ingestion_jobs").execute();
  });
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("returns false when there is nothing to do", async () => {
    expect(await run(async () => {})).toBe(false);
  });

  it("runs a job: version goes processing -> (processor) and the job is marked done", async () => {
    const versionId = await uploadOne();
    let seenStatus: string | undefined;
    const ok: IngestProcessor = async ({ job, db: d }) => {
      seenStatus = (await versionOf(job.version_id)).status;
      await withUser(d, job.user_id, (tx) => tx.updateTable("document_versions").set({ status: "ready" }).where("id", "=", job.version_id).execute());
    };
    expect(await run(ok)).toBe(true);
    expect(seenStatus).toBe("processing");
    expect((await versionOf(versionId)).status).toBe("ready");
    expect(await jobOf(versionId)).toMatchObject({ status: "done", attempts: 1, locked_by: null });
  });

  it("retries a transient failure with backoff, then marks the version failed after max attempts", async () => {
    const versionId = await uploadOne();
    const boom: IngestProcessor = async () => {
      throw new TypeError("parser exploded while reading SECRET-DOC-TEXT");
    };
    await run(boom);
    let job = await jobOf(versionId);
    expect(job).toMatchObject({ status: "queued", attempts: 1, last_error: "TypeError" });
    expect(job.last_error).not.toContain("SECRET");
    expect(job.run_after.getTime()).toBeGreaterThan(Date.now());
    expect((await versionOf(versionId)).status).toBe("queued");

    for (let i = 0; i < 2; i++) {
      await owner.updateTable("ingestion_jobs").set({ run_after: new Date(Date.now() - 1000) }).where("version_id", "=", versionId).execute();
      await run(boom);
    }
    job = await jobOf(versionId);
    expect(job).toMatchObject({ status: "failed", attempts: 3 });
    const v = await versionOf(versionId);
    expect(v.status).toBe("failed");
    expect(v.status_detail).toMatch(/Processing failed/);
    expect(v.status_detail).not.toContain("SECRET");
  });

  it("does not retry a permanent failure and shows its message to the user", async () => {
    const versionId = await uploadOne();
    await run(async () => {
      throw new PermanentJobError("This looks like a scanned PDF.", "unsupported");
    });
    expect(await jobOf(versionId)).toMatchObject({ status: "failed", attempts: 1 });
    expect(await versionOf(versionId)).toMatchObject({ status: "unsupported", status_detail: "This looks like a scanned PDF." });
  });

  it("two workers claiming at the same time never get the same job", async () => {
    await uploadOne();
    await uploadOne();
    const [a, b] = await Promise.all([claimNextJob(db, "wa"), claimNextJob(db, "wb")]);
    expect(a && b).toBeTruthy();
    expect(a!.id).not.toBe(b!.id);
    expect(await claimNextJob(db, "wc")).toBeNull();
  });

  it("reclaims a job whose worker died (stale lock) and runs it again", async () => {
    const versionId = await uploadOne();
    const claimed = await claimNextJob(db, "dead-worker");
    expect(claimed).not.toBeNull();
    await owner.updateTable("ingestion_jobs").set({ locked_at: new Date(Date.now() - 3600_000) }).where("id", "=", claimed!.id).execute();

    let ran = false;
    await run(async () => {
      ran = true;
    }, "w2");
    expect(ran).toBe(true);
    expect(await jobOf(versionId)).toMatchObject({ status: "done", attempts: 2 });
  });

  it("gives up on a stale job that is out of attempts and marks its version failed", async () => {
    const versionId = await uploadOne();
    const claimed = await claimNextJob(db, "dead-worker");
    await owner
      .updateTable("ingestion_jobs")
      .set({ locked_at: new Date(Date.now() - 3600_000), attempts: 3 })
      .where("id", "=", claimed!.id)
      .execute();
    await run(async () => {});
    expect(await jobOf(versionId)).toMatchObject({ status: "failed" });
    expect((await versionOf(versionId)).status).toBe("failed");
  });

  it("a processor runs under the job owner's RLS context and cannot see anyone else's rows", async () => {
    const other = await signUp(app);
    await upload(other, "theirs.txt", "someone else's document");
    await owner.deleteFrom("ingestion_jobs").execute();
    await uploadOne();

    let visibleOwners: string[] = [];
    await run(async ({ job, db: d }) => {
      visibleOwners = await withUser(d, job.user_id, async (tx) =>
        (await tx.selectFrom("documents").select("user_id").execute()).map((r) => r.user_id),
      );
    });
    expect(visibleOwners.length).toBeGreaterThan(0);
    expect(new Set(visibleOwners)).toEqual(new Set([user.id]));
  });

  it("reports progress on the version while processing", async () => {
    const versionId = await uploadOne();
    let mid: unknown;
    await run(async ({ progress, job }) => {
      await progress(40, 300);
      mid = (await versionOf(job.version_id)).progress;
    });
    expect(mid).toEqual({ done: 40, total: 300, unit: "pages" });
    const dto = (await user.agent.get("/documents")).body.documents.find((d: { current: { id: string } }) => d.current.id === versionId);
    expect(dto).toBeDefined();
  });

  it("the placeholder processor fails clearly instead of pretending the file is ready", async () => {
    const versionId = await uploadOne();
    await run(notImplementedProcessor);
    expect(await versionOf(versionId)).toMatchObject({ status: "failed", status_detail: "Document processing is not available yet." });
  });

  it("drains the blob deletion outbox idempotently", async () => {
    const versionId = await uploadOne();
    const key = (await versionOf(versionId)).blob_key!;
    expect(await blobs.exists(key)).toBe(true);
    await owner.insertInto("blob_deletions").values({ blob_key: key }).execute();
    await owner.insertInto("blob_deletions").values({ blob_key: `${user.id}/00000000-0000-0000-0000-000000000000` }).execute();
    expect(await drainBlobDeletions(db, blobs)).toBe(2);
    expect(await blobs.exists(key)).toBe(false);
    const { rows } = await sql<{ n: string }>`SELECT count(*)::text AS n FROM blob_deletions`.execute(owner);
    expect(rows[0]!.n).toBe("0");
  });
});
