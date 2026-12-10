import { rm } from "node:fs/promises";
import type { Express } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withUser, type Db } from "../src/db/client.js";
import { pageForOffset, type PageSpan } from "../src/ingest/chunker.js";
import { createIngestProcessor } from "../src/ingest/processor.js";
import { runOneJob } from "../src/jobs/runner.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { makeDocx, makeLayoutPdf, makeReportPdf } from "./fixtures.js";
import { appDb, makeApp, ownerDb, signUp, tempBlobDir, testConfig, testEmbedder, upload, type TestUser } from "./helpers.js";

/** End-to-end ingestion: HTTP upload -> queue -> sandboxed parse -> chunks in Postgres. */
describe("ingestion pipeline", () => {
  let db: Db;
  let owner: Db;
  let app: Express;
  let blobDir: string;
  let user: TestUser;
  const processor = createIngestProcessor({ embedder: testEmbedder() });

  const runJob = () =>
    runOneJob({ db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor, workerId: "test" });
  const version = (id: string) => owner.selectFrom("document_versions").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  const chunksOf = (id: string) => owner.selectFrom("chunks").selectAll().where("version_id", "=", id).orderBy("ordinal").execute();

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    app = makeApp(db, { BLOB_DIR: blobDir });
    user = await signUp(app);
  });
  beforeEach(async () => {
    await owner.deleteFrom("ingestion_jobs").execute();
  });
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("ingests a PDF report into page- and heading-aware chunks, with tables as markdown", async () => {
    const res = await upload(user, "Annual Report.pdf", makeReportPdf());
    const vid = res.body.document.current.id as string;
    expect(await runJob()).toBe(true);

    const v = await version(vid);
    expect(v).toMatchObject({ status: "ready", page_count: 3, status_detail: null, progress: null });

    const chunks = await chunksOf(vid);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.every((c) => c.user_id === user.id && c.embed_text.startsWith("Document: Annual Report.pdf (v1)"))).toBe(true);
    // Every chunk is embedded (384-d) and within the model's 512-token window.
    expect(chunks.every((c) => c.embedding !== null && JSON.parse(c.embedding).length === 384)).toBe(true);
    expect(chunks.every((c) => c.token_count > 0 && c.token_count <= 512)).toBe(true);

    const revenue = chunks.find((c) => c.kind === "table" && c.content.includes("North America"))!;
    expect(revenue.content).toContain("| Region | Q1 | Q2 | Q3 |");
    expect(revenue.content).toContain("| Europe | 830,100 | 845,000 | 910,700 |");
    expect(revenue.heading_path).toBe("1. Financial Summary");
    expect(revenue.page_start).toBe(1);

    const markets = chunks.find((c) => c.content.includes("Middle East"))!;
    expect(markets.page_start).toBe(1);
    expect(markets.page_end).toBe(2);
    expect(pageForOffset(markets.page_spans as PageSpan[], markets.content.indexOf("Middle East"))).toBe(2);

    // Visible through the API too.
    const list = await user.agent.get("/documents");
    const dto = list.body.documents.find((d: { current: { id: string } }) => d.current.id === vid);
    expect(dto.current).toMatchObject({ status: "ready", pageCount: 3 });
  });

  it("ingests a DOCX with its heading structure and table", async () => {
    const res = await upload(
      user,
      "Handbook.docx",
      makeDocx([{ heading: "Leave", level: 1 }, "Leave accrues monthly.", { table: [["Grade", "Days"], ["Junior", "20"]] }]),
    );
    const vid = res.body.document.current.id as string;
    await runJob();
    expect((await version(vid)).status).toBe("ready");
    const chunks = await chunksOf(vid);
    expect(chunks.map((c) => [c.kind, c.heading_path, c.content, c.page_start])).toEqual([
      ["text", "Leave", "Leave accrues monthly.", null],
      ["table", "Leave", "| Grade | Days |\n| --- | --- |\n| Junior | 20 |", null],
    ]);
  });

  it("marks a scanned PDF unsupported with a clear message and stores no chunks", async () => {
    const res = await upload(user, "scan.pdf", makeLayoutPdf([[], []]));
    const vid = res.body.document.current.id as string;
    await runJob();
    const v = await version(vid);
    expect(v.status).toBe("unsupported");
    expect(v.status_detail).toMatch(/scanned or image-only PDF/);
    expect(await chunksOf(vid)).toHaveLength(0);
    const job = await owner.selectFrom("ingestion_jobs").selectAll().where("version_id", "=", vid).executeTakeFirstOrThrow();
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("is idempotent: re-running a job replaces the version's chunks instead of duplicating them", async () => {
    const res = await upload(user, "notes.md", "# Notes\n\nFirst point.\n\n## More\n\nSecond point.");
    const vid = res.body.document.current.id as string;
    await runJob();
    const first = (await chunksOf(vid)).map((c) => c.content);
    await owner.updateTable("ingestion_jobs").set({ status: "queued", run_after: new Date(0) }).where("version_id", "=", vid).execute();
    await runJob();
    const second = (await chunksOf(vid)).map((c) => c.content);
    expect(second).toEqual(first);
    expect(second).toEqual(["First point.", "Second point."]);
  });

  it("writes nothing for a version that was retired while it waited in the queue", async () => {
    const res = await upload(user, "old.txt", "This version gets replaced before it is processed.");
    const vid = res.body.document.current.id as string;
    await owner.updateTable("document_versions").set({ retired_at: new Date() }).where("id", "=", vid).execute();
    await runJob();
    expect(await chunksOf(vid)).toHaveLength(0);
    expect((await version(vid)).status).not.toBe("ready");
  });

  it("chunks are invisible to other users", async () => {
    const other = await signUp(app);
    const seen = await withUser(db, other.id, (tx) => tx.selectFrom("chunks").select("id").execute());
    expect(seen).toHaveLength(0);
  });
});
