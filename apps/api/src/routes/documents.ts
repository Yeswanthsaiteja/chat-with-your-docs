import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { Router, type Request } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { PreflightRequest, type PreflightResponse, type UploadResponse } from "@app/shared";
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
import { parse } from "../http/validate.js";
import { enqueueIngestion } from "../jobs/queue.js";
import { blobKey, type BlobStore } from "../storage/blobStore.js";
import { cleanDisplayName, extensionOf, normalizeName } from "../uploads/names.js";
import { receiveUpload } from "../uploads/receive.js";
import { ALLOWED_EXTENSIONS, detectKind, MIME } from "../uploads/sniff.js";

const Id = z.uuid();

/** Invalid ids are indistinguishable from someone else's ids: both are 404. */
function idParam(req: Request): string {
  const r = Id.safeParse(req.params.id);
  if (!r.success) throw notFound();
  return r.data;
}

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
    const id = idParam(req);
    const out = await withUser(db, userId, async (tx) => {
      const document = await getDocumentDto(tx, userId, id);
      if (!document) return null;
      return { document, versions: await listVersions(tx, userId, id) };
    });
    if (!out) throw notFound();
    res.json(out);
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
      const displayName = cleanDisplayName(upload.filename);
      if (!displayName || !extensionOf(displayName)) throw new HttpError(400, "invalid_filename", "The file needs a name with an extension");
      const kind = await detectKind(displayName, upload.head, upload.tmpPath, upload.size);
      const normalized = normalizeName(displayName);

      // Checks that need no lock. Races are caught by unique indexes below.
      const pre = await withUser(db, userId, async (tx) => {
        const dupId = await findLiveByHash(tx, userId, upload.sha256);
        if (dupId) return { kind: "duplicate" as const, document: (await getDocumentDto(tx, userId, dupId))! };
        const sameName = await findByNormalizedName(tx, userId, normalized);
        if (sameName) return { kind: "conflict" as const, document: (await getDocumentDto(tx, userId, sameName))! };
        if ((await countDocuments(tx, userId)) >= config.MAX_DOCS_PER_USER) return { kind: "quota" as const };
        return { kind: "ok" as const };
      });
      if (pre.kind === "duplicate") {
        const out: UploadResponse = { status: "duplicate", document: pre.document };
        res.status(200).json(out);
        return;
      }
      if (pre.kind === "conflict") {
        // Confirming "this is a new version of X" arrives with versioning (milestone g).
        throw new HttpError(409, "name_conflict", `You already have a document named "${pre.document.name}"`, { document: pre.document });
      }
      if (pre.kind === "quota") throw new HttpError(403, "quota", `You can store up to ${config.MAX_DOCS_PER_USER} documents`);

      // Put the blob in place BEFORE the rows exist, so a worker can never claim a job whose file is missing.
      const versionId = randomUUID();
      const key = blobKey(userId, versionId);
      await blobs.putFile(key, upload.tmpPath);
      stored = key;

      const documentId = await withUser(db, userId, async (tx) => {
        const doc = await tx
          .insertInto("documents")
          .values({ user_id: userId, display_name: displayName, normalized_name: normalized })
          .returning("id")
          .executeTakeFirstOrThrow();
        await tx
          .insertInto("document_versions")
          .values({
            id: versionId,
            user_id: userId,
            document_id: doc.id,
            version_no: 1,
            original_filename: displayName,
            mime: MIME[kind],
            size_bytes: upload.size,
            sha256: upload.sha256,
            blob_key: key,
          })
          .execute();
        await enqueueIngestion(tx, userId, versionId, config.JOB_MAX_ATTEMPTS);
        return doc.id;
      });
      stored = null; // committed: the blob now belongs to the version row

      const document = await withUser(db, userId, (tx) => getDocumentDto(tx, userId, documentId));
      const out: UploadResponse = { status: "created", document: document! };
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
