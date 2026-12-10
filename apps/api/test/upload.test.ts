import { createHash } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { makeDocx, makePdf, makeZip } from "./fixtures.js";
import { appDb, makeApp, ownerDb, signUp, tempBlobDir, upload, XRW, type TestUser } from "./helpers.js";

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  await walk(dir);
  return out;
}

describe("uploads", () => {
  let db: Db;
  let owner: Db;
  let app: Express;
  let blobDir: string;
  let alice: TestUser;
  let bob: TestUser;

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    app = makeApp(db, { BLOB_DIR: blobDir });
    alice = await signUp(app);
    bob = await signUp(app);
  });
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  describe("accepted files", () => {
    it("stores a text file, creates document + v1 (queued) + a job, and keeps the exact bytes under a generated key", async () => {
      const content = "Refund policy\n\nRefunds are issued within 30 days.";
      const res = await upload(alice, "Policy.txt", content);
      expect(res.status).toBe(202);
      expect(res.body.status).toBe("created");
      const doc = res.body.document;
      expect(doc.name).toBe("Policy.txt");
      expect(doc.current).toMatchObject({ versionNo: 1, status: "queued", mime: "text/plain", sizeBytes: Buffer.byteLength(content) });

      const v = await owner.selectFrom("document_versions").selectAll().where("id", "=", doc.current.id).executeTakeFirstOrThrow();
      expect(v.user_id).toBe(alice.id);
      expect(v.blob_key).toBe(`${alice.id}/${v.id}`);
      expect(v.sha256.equals(createHash("sha256").update(content).digest())).toBe(true);
      expect((await readFile(path.join(blobDir, "objects", v.blob_key!))).toString()).toBe(content);

      const jobs = await owner.selectFrom("ingestion_jobs").selectAll().where("version_id", "=", v.id).execute();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ status: "queued", user_id: alice.id });
    });

    it.each([
      ["report.pdf", () => makePdf(["Quarterly report"]), "application/pdf"],
      ["memo.docx", () => makeDocx(["Hello from Word"]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["notes.md", () => Buffer.from("# Notes\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"), "text/markdown"],
    ])("accepts %s", async (name, make, mime) => {
      const res = await upload(alice, name, make());
      expect(res.status).toBe(202);
      expect(res.body.document.current.mime).toBe(mime);
    });

    it("uses only the last path segment of the filename and never uses it as a storage path", async () => {
      const res = await upload(alice, "../../etc/passwd.txt", "harmless text");
      expect(res.status).toBe(202);
      expect(res.body.document.name).toBe("passwd.txt");
      const files = await filesUnder(blobDir);
      expect(files.every((f) => /^(objects\/[0-9a-f-]{36}\/[0-9a-f-]{36}|tmp\/.*)$/.test(f))).toBe(true);
    });
  });

  describe("rejected files (validated by content, not just extension)", () => {
    it.each([
      ["fake.pdf", Buffer.from("just text pretending to be a pdf"), "unsupported_file"],
      ["program.pdf", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200, 1)]), "unsupported_file"],
      ["binary.txt", Buffer.from([0x48, 0x69, 0x00, 0x01, 0x02]), "unsupported_file"],
      ["latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6f, 0x6b]), "unsupported_file"],
      ["pdf-as-text.txt", makePdf(["x"]), "unsupported_file"],
      ["page.html", Buffer.from("<html><body>hi</body></html>"), "unsupported_file"],
      ["noext", Buffer.from("text"), "invalid_filename"],
      ["plain.docx", makeZip([{ name: "hello.txt", data: Buffer.from("not word") }]), "unsupported_file"],
      ["broken.docx", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100, 7)]), "unsupported_file"],
    ])("rejects %s", async (name, data, code) => {
      const res = await upload(alice, name, data);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(res.body.error.code).toBe(code);
    });

    it("rejects an empty file", async () => {
      const res = await upload(alice, "empty.txt", Buffer.alloc(0));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("empty_file");
    });

    it("rejects a zip bomb (.docx with a huge, highly compressed entry) without inflating it", async () => {
      const bomb = makeZip([
        { name: "[Content_Types].xml", data: Buffer.from("<Types/>") },
        { name: "word/document.xml", data: Buffer.alloc(30 * 1024 * 1024, 0x20) }, // 30 MB of spaces -> ~30 KB
      ]);
      expect(bomb.length).toBeLessThan(200 * 1024);
      const res = await upload(alice, "bomb.docx", bomb);
      expect(res.status).toBe(415);
      expect(res.body.error.message).toMatch(/unsafe size/);
    });

    it("rejects files over the size limit with 413 and leaves no temp or stored file behind", async () => {
      const smallDir = await tempBlobDir();
      const small = makeApp(db, { BLOB_DIR: smallDir, MAX_UPLOAD_MB: 1 });
      const u = await signUp(small);
      const res = await upload(u, "big.txt", Buffer.alloc(2 * 1024 * 1024, 0x61));
      expect(res.status).toBe(413);
      expect(await filesUnder(smallDir)).toEqual([]);
      const rows = await owner.selectFrom("documents").select("id").where("user_id", "=", u.id).execute();
      expect(rows).toHaveLength(0);
      await rm(smallDir, { recursive: true, force: true });
    });

    it("leaves no temp file behind after a rejected upload", async () => {
      await upload(alice, "fake2.pdf", "not a pdf");
      const tmp = await readdir(path.join(blobDir, "tmp")).catch(() => []);
      expect(tmp).toEqual([]);
    });

    it("requires a file, authentication and the CSRF header", async () => {
      const noFile = await alice.agent.post("/documents").set(...XRW).field("x", "y");
      expect(noFile.status).toBe(400);
      const anon = await request(app).post("/documents").set(...XRW).attach("file", Buffer.from("hi"), "a.txt");
      expect(anon.status).toBe(401);
      const noHeader = await alice.agent.post("/documents").attach("file", Buffer.from("hi"), "a.txt");
      expect(noHeader.status).toBe(403);
    });
  });

  describe("duplicates and names", () => {
    it("does not re-ingest an exact duplicate (same bytes, any name)", async () => {
      const content = "Exact duplicate content 42";
      const first = await upload(alice, "dup-a.txt", content);
      const second = await upload(alice, "dup-b.txt", content);
      expect(second.status).toBe(200);
      expect(second.body.status).toBe("duplicate");
      expect(second.body.document.id).toBe(first.body.document.id);
      const sha = createHash("sha256").update(content).digest();
      const versions = await owner.selectFrom("document_versions").select("id").where("sha256", "=", sha).execute();
      expect(versions).toHaveLength(1);
      const jobs = await owner.selectFrom("ingestion_jobs").select("id").where("version_id", "=", versions[0]!.id).execute();
      expect(jobs).toHaveLength(1);
    });

    it("refuses a different file with the same name (case/space-insensitive) until versioning is confirmed", async () => {
      await upload(alice, "Contract Final.txt", "version one");
      const res = await upload(alice, "contract  final.TXT", "version two");
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("name_conflict");
    });

    it("preflight reports new / new_version / duplicate", async () => {
      const content = "preflight content";
      const sha = createHash("sha256").update(content).digest("hex");
      const pre1 = await alice.agent.post("/documents/preflight").set(...XRW).send({ filename: "pre.txt", size: 17, sha256: sha });
      expect(pre1.body).toEqual({ status: "new" });
      await upload(alice, "pre.txt", content);
      const pre2 = await alice.agent.post("/documents/preflight").set(...XRW).send({ filename: "PRE.txt", size: 5, sha256: "0".repeat(64) });
      expect(pre2.body.status).toBe("new_version");
      const pre3 = await alice.agent.post("/documents/preflight").set(...XRW).send({ filename: "other.txt", size: 17, sha256: sha });
      expect(pre3.body.status).toBe("duplicate");
      const tooBig = await alice.agent.post("/documents/preflight").set(...XRW).send({ filename: "x.pdf", size: 10_000 * 1024 * 1024, sha256: sha });
      expect(tooBig.status).toBe(413);
    });
  });

  describe("tenant isolation", () => {
    it("bob cannot list, read, or detect alice's documents, even by guessed id or identical content", async () => {
      const secret = "Alice's confidential salary table";
      const a = await upload(alice, "salaries.txt", secret);
      const aliceDocId = a.body.document.id;

      const list = await bob.agent.get("/documents");
      expect(list.status).toBe(200);
      expect(list.body.documents.map((d: { id: string }) => d.id)).not.toContain(aliceDocId);

      expect((await bob.agent.get(`/documents/${aliceDocId}`)).status).toBe(404);
      expect((await bob.agent.get("/documents/not-a-uuid")).status).toBe(404);
      expect((await bob.agent.get("/documents/00000000-0000-0000-0000-000000000000")).status).toBe(404);

      // Same bytes and same name for bob: a brand-new document, not a "duplicate" of alice's.
      const sha = createHash("sha256").update(secret).digest("hex");
      const pre = await bob.agent.post("/documents/preflight").set(...XRW).send({ filename: "salaries.txt", size: secret.length, sha256: sha });
      expect(pre.body).toEqual({ status: "new" });
      const b = await upload(bob, "salaries.txt", secret);
      expect(b.status).toBe(202);
      expect(b.body.document.id).not.toBe(aliceDocId);

      // Alice's own view is unchanged.
      const mine = await alice.agent.get(`/documents/${aliceDocId}`);
      expect(mine.status).toBe(200);
      expect(mine.body.document.name).toBe("salaries.txt");
    });

    it("documents list only ever contains the caller's documents", async () => {
      const res = await bob.agent.get("/documents");
      const ids = res.body.documents.map((d: { id: string }) => d.id);
      const owners = await owner.selectFrom("documents").select("user_id").where("id", "in", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]).execute();
      expect(owners.every((o) => o.user_id === bob.id)).toBe(true);
    });
  });
});
