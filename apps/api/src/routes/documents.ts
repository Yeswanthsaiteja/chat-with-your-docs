import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { PreflightRequest, UploadFields, type PreflightResponse, type UploadResponse } from "@app/shared";
import { currentUserId, requireAuth } from "../auth/middleware.js";
import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import {
  countDocuments,
  findByNormalizedName,
  findLiveByHash,
  getDocumentDto,
  listDocumentDtos,
  listVersions,
} from "../documents/service.js";
import { HttpError, notFound } from "../http/errors.js";
import { idParam, parse } from "../http/validate.js";
import { deleteDocument } from "../documents/delete.js";
import { addVersion, freeSeparateName } from "../documents/versions.js";
import { drainBlobDeletions } from "../jobs/runner.js";
import { logger } from "../logger.js";
import { blobKey, type BlobStore } from "../storage/blobStore.js";
import { cleanDisplayName, extensionOf, normalizeName } from "../uploads/names.js";
import { receiveUpload } from "../uploads/receive.js";
import { ALLOWED_EXTENSIONS, detectKind, MIME } from "../uploads/sniff.js";

export function documentsRouter(db: Db, config: Config, blobs: BlobStore): Router {
  const r = Router();
  const maxBytes = config.MAX_UPLOAD_MB * 1024 * 1024;

  r.use(requireAuth(db, config));

  const uploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: config.RL_UPLOAD_PER_USER_1H,
    keyGenerator: (req) => `user:${req.userId}`,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: { code: "rate_limited", message: "Too many uploads. Please wait and try again." } });
    },
  });

  r.get("/", async (req, res) => {
    const userId = currentUserId(req);
    const documents = await withUser(db, userId, (tx) => listDocumentDtos(tx, userId));
    res.json({ documents });
  });

  r.get("/:id", async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const out = await withUser(db, userId, async (tx) => {
      const document = await getDocumentDto(tx, userId, id);
      if (!document) return null;
      return { document, versions: await listVersions(tx, userId, id) };
    });
    if (!out) throw notFound();
    res.json(out);
  });

  /** Hard delete: rows, chunks, embeddings, files, and past answer statements that cited it. */
  r.delete("/:id", async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const out = await withUser(db, userId, (tx) => deleteDocument(tx, userId, id));
    if (!out) throw notFound();
    await drainBlobDeletions(db, blobs).catch((err: unknown) => logger.warn({ err: (err as Error).name }, "blob deletion deferred to worker"));
    logger.info({ versions: out.versions, redactedClaims: out.redactedClaims, redactedMessages: out.redactedMessages }, "document deleted");
    res.status(204).end();
  });

  /** Lets the UI ask "new document, new version, or duplicate?" before sending the bytes. */
  r.post("/preflight", async (req, res) => {
    const userId = currentUserId(req);
    const body = parse(PreflightRequest, req.body);
    if (body.size > maxBytes) throw new HttpError(413, "file_too_large", `File is larger than the ${config.MAX_UPLOAD_MB} MB limit`);
    const name = cleanDisplayName(body.filename);
    if (!ALLOWED_EXTENSIONS.includes(`.${extensionOf(name)}`)) {
      throw new HttpError(415, "unsupported_file", `Unsupported file type. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`);
    }
    const out = await withUser(db, userId, async (tx): Promise<PreflightResponse> => {
      const dupId = await findLiveByHash(tx, userId, Buffer.from(body.sha256, "hex"));
      if (dupId) return { status: "duplicate", document: (await getDocumentDto(tx, userId, dupId))! };
      const sameName = await findByNormalizedName(tx, userId, normalizeName(name));
      if (sameName) return { status: "new_version", document: (await getDocumentDto(tx, userId, sameName))! };
      return { status: "new" };
    });
    res.json(out);
  });

  r.post("/", uploadLimiter, async (req, res) => {
    const userId = currentUserId(req);
    const upload = await receiveUpload(req, { tmpDir: blobs.tmpDir(), maxBytes });
    let stored: string | null = null;
    try {
      const fields = parse(UploadFields, upload.fields);
      let displayName = cleanDisplayName(upload.filename);
      if (!displayName || !extensionOf(displayName)) throw new HttpError(400, "invalid_filename", "The file needs a name with an extension");
      const kind = await detectKind(displayName, upload.head, upload.tmpPath, upload.size);

      // Checks that need no lock. Races are caught by locks and unique indexes below.
      const pre = await withUser(db, userId, async (tx) => {
        const dupId = await findLiveByHash(tx, userId, upload.sha256);
        if (dupId) return { kind: "duplicate" as const, document: (await getDocumentDto(tx, userId, dupId))! };
        if (fields.replaces) {
          return (await getDocumentDto(tx, userId, fields.replaces)) ? { kind: "ok" as const } : { kind: "missing" as const };
        }
        const sameName = await findByNormalizedName(tx, userId, normalizeName(displayName));
        if (sameName && !fields.keep_separate) return { kind: "conflict" as const, document: (await getDocumentDto(tx, userId, sameName))! };
        if ((await countDocuments(tx, userId)) >= config.MAX_DOCS_PER_USER) return { kind: "quota" as const };
        return { kind: "ok" as const };
      });
      if (pre.kind === "duplicate") {
        const out: UploadResponse = { status: "duplicate", document: pre.document };
        res.status(200).json(out);
        return;
      }
      if (pre.kind === "missing") throw notFound();
      if (pre.kind === "conflict") {
        // The UI asks "new version of X, or keep both?" and re-sends with `replaces` or `keep_separate`.
        throw new HttpError(409, "name_conflict", `You already have a document named "${pre.document.name}"`, { document: pre.document });
      }
      if (pre.kind === "quota") throw new HttpError(403, "quota", `You can store up to ${config.MAX_DOCS_PER_USER} documents`);

      // Put the blob in place BEFORE the rows exist, so a worker can never claim a job whose file is missing.
      const versionId = randomUUID();
      const key = blobKey(userId, versionId);
      await blobs.putFile(key, upload.tmpPath);
      stored = key;
      const version = {
        versionId,
        mime: MIME[kind],
        sizeBytes: upload.size,
        sha256: upload.sha256,
        blobKey: key,
        maxAttempts: config.JOB_MAX_ATTEMPTS,
      };

      const result = await withUser(db, userId, async (tx) => {
        if (fields.replaces) {
          const added = await addVersion(tx, userId, fields.replaces, { ...version, displayName });
          if (added.kind !== "added") return added;
          return { kind: "added" as const, documentId: fields.replaces, retiredVersionNo: added.retiredVersionNo };
        }
        if (fields.keep_separate && (await findByNormalizedName(tx, userId, normalizeName(displayName)))) {
          const free = await freeSeparateName(tx, userId, displayName);
          if (!free) throw new HttpError(409, "name_conflict", "Too many documents with this name. Rename the file and try again.");
          displayName = free;
        }
        const doc = await tx
          .insertInto("documents")
          .values({ user_id: userId, display_name: displayName, normalized_name: normalizeName(displayName) })
          .returning("id")
          .executeTakeFirstOrThrow();
        const added = await addVersion(tx, userId, doc.id, { ...version, displayName });
        if (added.kind === "duplicate") throw Object.assign(new Error("duplicate"), { code: "23505" }); // rolls back the new document row
        return { kind: "added" as const, documentId: doc.id, retiredVersionNo: null };
      });

      if (result.kind === "not_found") throw notFound();
      if (result.kind === "duplicate") {
        const document = await withUser(db, userId, (tx) => getDocumentDto(tx, userId, result.documentId));
        res.status(200).json({ status: "duplicate", document: document! } satisfies UploadResponse);
        return;
      }
      stored = null; // committed: the blob now belongs to the version row

      // Remove the old version's file now rather than waiting for the worker. Best effort: the outbox row stays until it succeeds.
      if (result.retiredVersionNo !== null) {
        await drainBlobDeletions(db, blobs).catch((err: unknown) => logger.warn({ err: (err as Error).name }, "blob deletion deferred to worker"));
      }

      const document = (await withUser(db, userId, (tx) => getDocumentDto(tx, userId, result.documentId)))!;
      const out: UploadResponse =
        result.retiredVersionNo === null
          ? { status: "created", document }
          : { status: "new_version", document, retiredVersionNo: result.retiredVersionNo };
      res.status(202).json(out);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        // Lost a race with a concurrent upload of the same bytes or name.
        throw new HttpError(409, "conflict", "This file was uploaded at the same time by another request. Refresh and try again.");
      }
      throw err;
    } finally {
      await rm(upload.tmpPath, { force: true });
      if (stored) await blobs.delete(stored);
    }
  });

  return r;
}
