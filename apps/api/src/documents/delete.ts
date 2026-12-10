import { sql } from "kysely";
import type { Tx } from "../db/client.js";

/**
 * Hard deletes. Each runs inside the caller's withUser() transaction; files are
 * only queued here (blob_deletions outbox) and removed after commit, because
 * the filesystem can't roll back.
 */

async function queueBlobs(tx: Tx, keys: (string | null)[]): Promise<number> {
  const real = keys.filter((k): k is string => k !== null);
  if (real.length === 0) return 0;
  await tx
    .insertInto("blob_deletions")
    .values(real.map((blob_key) => ({ blob_key })))
    .onConflict((oc) => oc.column("blob_key").doNothing())
    .execute();
  return real.length;
}

export interface DocumentDeletion {
  versions: number;
  redactedClaims: number;
  redactedMessages: number;
}

/**
 * Deletes a document and everything derived from it:
 *  - every version's row, chunks (text + embeddings) and ingestion jobs (FK cascades);
 *  - every blob, via the outbox;
 *  - every past answer statement that cited it. A statement is removed whole,
 *    even if it also cited another document, because its wording may carry the
 *    deleted text. An answer left with no statements becomes `redacted`;
 *  - its id in conversation scopes.
 * Returns null if the document doesn't exist for this user.
 */
export async function deleteDocument(tx: Tx, userId: string, documentId: string): Promise<DocumentDeletion | null> {
  // Lock first: blocks a concurrent new version or an answer being saved with citations to it.
  const doc = await tx.selectFrom("documents").select("id").where("id", "=", documentId).where("user_id", "=", userId).forUpdate().executeTakeFirst();
  if (!doc) return null;

  const versions = await tx.selectFrom("document_versions").select(["id", "blob_key"]).where("document_id", "=", documentId).where("user_id", "=", userId).forUpdate().execute();
  await queueBlobs(tx, versions.map((v) => v.blob_key));

  const claims = await tx
    .selectFrom("claim_citations as c")
    .innerJoin("message_claims as m", (j) => j.onRef("m.id", "=", "c.claim_id").onRef("m.user_id", "=", "c.user_id"))
    .select(["m.id", "m.message_id"])
    .distinct()
    .where("c.document_id", "=", documentId)
    .where("c.user_id", "=", userId)
    .execute();

  let redactedMessages = 0;
  if (claims.length > 0) {
    await tx.deleteFrom("message_claims").where("user_id", "=", userId).where("id", "in", claims.map((c) => c.id)).execute();
    const removedPerMessage = new Map<string, number>();
    for (const c of claims) removedPerMessage.set(c.message_id, (removedPerMessage.get(c.message_id) ?? 0) + 1);
    for (const [messageId, removed] of removedPerMessage) {
      const left = await tx
        .selectFrom("message_claims")
        .select(({ fn }) => fn.countAll<string>().as("n"))
        .where("message_id", "=", messageId)
        .where("user_id", "=", userId)
        .executeTakeFirstOrThrow();
      const empty = Number(left.n) === 0;
      if (empty) redactedMessages++;
      await tx
        .updateTable("messages")
        .set({
          ...(empty ? { status: "redacted" as const } : {}),
          meta: sql`jsonb_set(meta, '{removed_claims}', to_jsonb(coalesce((meta->>'removed_claims')::int, 0) + ${removed}::int))`,
        })
        .where("id", "=", messageId)
        .where("user_id", "=", userId)
        .execute();
    }
  }

  await tx
    .updateTable("conversations")
    .set({ scope_document_ids: sql`array_remove(scope_document_ids, ${documentId}::uuid)` })
    .where("user_id", "=", userId)
    .where(sql<boolean>`${documentId}::uuid = any(scope_document_ids)`)
    .execute();

  // Cascades: versions -> chunks, ingestion_jobs, remaining claim_citations.
  await tx.deleteFrom("documents").where("id", "=", documentId).where("user_id", "=", userId).execute();
  return { versions: versions.length, redactedClaims: claims.length, redactedMessages };
}

/**
 * Deletes the account and everything it owns. The user row's FK cascades reach
 * every tenant table (sessions, documents -> versions -> chunks, conversations ->
 * messages -> claims -> citations, ingestion jobs); blobs go to the outbox first.
 */
export async function deleteAccount(tx: Tx, userId: string): Promise<{ blobs: number }> {
  await tx.selectFrom("users").select("id").where("id", "=", userId).forUpdate().executeTakeFirstOrThrow();
  const versions = await tx.selectFrom("document_versions").select("blob_key").where("user_id", "=", userId).forUpdate().execute();
  const blobs = await queueBlobs(tx, versions.map((v) => v.blob_key));
  await tx.deleteFrom("users").where("id", "=", userId).execute();
  return { blobs };
}
