import { sql } from "kysely";
import type { Tx } from "../db/client.js";
import { enqueueIngestion } from "../jobs/queue.js";
import { extensionOf, normalizeName } from "../uploads/names.js";
import { findByNormalizedName, findLiveByHash } from "./service.js";

export interface NewVersionInput {
  versionId: string;
  displayName: string;
  mime: string;
  sizeBytes: number;
  sha256: Buffer;
  blobKey: string;
  maxAttempts: number;
}

export type AddVersionResult =
  | { kind: "added"; retiredVersionNo: number | null }
  | { kind: "duplicate"; documentId: string }
  | { kind: "not_found" };

/**
 * Adds the next version of a document and retires the current one, all in the
 * caller's transaction, so there is never a moment with two live versions or
 * with an old version's text still searchable:
 *
 *  1. lock the document row (serialises concurrent uploads of new versions);
 *  2. re-check for a duplicate under that lock (the client's preflight is advisory);
 *  3. retire the live version: set retired_at, null its blob_key, queue the
 *     blob in the deletion outbox, delete its chunks (and with them the
 *     embeddings), and drop any ingestion job that hasn't started yet;
 *  4. insert the new version as queued, enqueue its ingestion.
 *
 * A job already running for the old version finishes harmlessly: the
 * processor re-checks retired_at under a lock before writing chunks.
 */
export async function addVersion(tx: Tx, userId: string, documentId: string, input: NewVersionInput): Promise<AddVersionResult> {
  const doc = await tx
    .selectFrom("documents")
    .select("id")
    .where("id", "=", documentId)
    .where("user_id", "=", userId)
    .forUpdate()
    .executeTakeFirst();
  if (!doc) return { kind: "not_found" };

  const dupId = await findLiveByHash(tx, userId, input.sha256);
  if (dupId) return { kind: "duplicate", documentId: dupId };

  const live = await tx
    .selectFrom("document_versions")
    .select(["id", "version_no", "blob_key"])
    .where("document_id", "=", documentId)
    .where("user_id", "=", userId)
    .where("retired_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  const max = await tx
    .selectFrom("document_versions")
    .select(({ fn }) => fn.max("version_no").as("n"))
    .where("document_id", "=", documentId)
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();

  if (live) {
    await tx
      .updateTable("document_versions")
      .set({ retired_at: sql<Date>`now()`, blob_key: null, progress: null, updated_at: sql<Date>`now()` })
      .where("id", "=", live.id)
      .where("user_id", "=", userId)
      .execute();
    if (live.blob_key) {
      await tx.insertInto("blob_deletions").values({ blob_key: live.blob_key }).onConflict((oc) => oc.column("blob_key").doNothing()).execute();
    }
    await tx.deleteFrom("chunks").where("version_id", "=", live.id).where("user_id", "=", userId).execute();
    await tx.deleteFrom("ingestion_jobs").where("version_id", "=", live.id).where("user_id", "=", userId).where("status", "=", "queued").execute();
  }

  await tx
    .insertInto("document_versions")
    .values({
      id: input.versionId,
      user_id: userId,
      document_id: documentId,
      version_no: (max.n ?? 0) + 1,
      original_filename: input.displayName,
      mime: input.mime,
      size_bytes: input.sizeBytes,
      sha256: input.sha256,
      blob_key: input.blobKey,
    })
    .execute();
  await enqueueIngestion(tx, userId, input.versionId, input.maxAttempts);
  await tx.updateTable("documents").set({ updated_at: sql<Date>`now()` }).where("id", "=", documentId).where("user_id", "=", userId).execute();
  return { kind: "added", retiredVersionNo: live?.version_no ?? null };
}

/** "Report.pdf" -> "Report (2).pdf", the first such name the user doesn't already have. */
export async function freeSeparateName(tx: Tx, userId: string, displayName: string): Promise<string | null> {
  const ext = extensionOf(displayName);
  const stem = ext ? displayName.slice(0, -(ext.length + 1)) : displayName;
  for (let n = 2; n <= 100; n++) {
    const candidate = `${stem.slice(0, 180)} (${n})${ext ? `.${ext}` : ""}`;
    if (!(await findByNormalizedName(tx, userId, normalizeName(candidate)))) return candidate;
  }
  return null;
}
