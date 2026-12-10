import { sql } from "kysely";
import { withUser } from "../db/client.js";
import { PermanentJobError } from "../jobs/queue.js";
import type { IngestProcessor } from "../jobs/runner.js";
import { toVectorLiteral, type Embedder } from "../embed/embedder.js";
import { chunkBlocks } from "./chunker.js";
import { KIND_BY_MIME } from "./parse.js";
import { parseInSandbox } from "./sandbox.js";
import { UnprocessableDocument } from "./types.js";

export interface ProcessorOptions {
  embedder: Embedder;
}

const INSERT_BATCH = 200;

/**
 * blob -> (sandboxed) parse -> chunks -> embeddings -> one transaction that
 * replaces the version's chunks and marks it ready. Idempotent: a retry
 * deletes whatever a previous attempt wrote for this version before inserting.
 * A version is never `ready` with missing embeddings.
 */
export function createIngestProcessor({ embedder }: ProcessorOptions): IngestProcessor {

  return async ({ job, db, blobs, config, progress }) => {
    const v = await withUser(db, job.user_id, (tx) =>
      tx
        .selectFrom("document_versions as v")
        .innerJoin("documents as d", "d.id", "v.document_id")
        .select(["v.blob_key", "v.mime", "v.version_no", "v.retired_at", "d.display_name"])
        .where("v.id", "=", job.version_id)
        .executeTakeFirst(),
    );
    // Deleted or replaced while queued: nothing to do.
    if (!v || v.retired_at || !v.blob_key) return;

    const kind = KIND_BY_MIME[v.mime];
    if (!kind) throw new PermanentJobError("This file type is not supported.");

    // Progress writes are not awaited inline (they'd stall the parser's callbacks),
    // but all of them must land before the final transaction, or a late write
    // would leave stale progress on a version that is already ready.
    const pending: Promise<unknown>[] = [];
    const report = (done: number, total: number, unit: string) => {
      pending.push(progress(done, total, unit).catch(() => {}));
    };

    let parsed;
    try {
      const data = await blobs.read(v.blob_key);
      let last = 0;
      parsed = await parseInSandbox(kind, data, {
        maxPages: config.MAX_PDF_PAGES,
        timeoutMs: config.PARSE_TIMEOUT_S * 1000,
        maxHeapMb: config.PARSE_MAX_HEAP_MB,
        threadJs: config.PARSE_THREAD_JS,
        onProgress: (done, total) => {
          // Fire-and-forget; also serves as the job heartbeat.
          if (done - last >= 10 || done === total) {
            last = done;
            report(done, total, "pages");
          }
        },
      });
    } catch (err) {
      if (err instanceof UnprocessableDocument) throw new PermanentJobError(err.message, err.status);
      throw err;
    }

    await embedder.ready();
    const countTokens = (t: string) => embedder.countTokens(t);
    const chunks = chunkBlocks(parsed.blocks, {
      title: v.display_name,
      versionNo: v.version_no,
      targetTokens: config.CHUNK_TARGET_TOKENS,
      overlapTokens: config.CHUNK_OVERLAP_TOKENS,
      countTokens,
    });
    if (chunks.length === 0) throw new PermanentJobError("No readable text was found in this document.", "unsupported");

    // Embedding happens outside the transaction: it is the slow part and holds no locks.
    const vectors = await embedder.embedDocuments(
      chunks.map((c) => c.embedText),
      (done, total) => report(done, total, "chunks"),
    );
    await Promise.all(pending);

    await withUser(db, job.user_id, async (tx) => {
      // Re-check under lock: a newer version may have retired this one while we parsed.
      const live = await tx
        .selectFrom("document_versions")
        .select("id")
        .where("id", "=", job.version_id)
        .where("retired_at", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!live) return;

      await tx.deleteFrom("chunks").where("version_id", "=", job.version_id).execute();
      for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
        await tx
          .insertInto("chunks")
          .values(
            chunks.slice(i, i + INSERT_BATCH).map((c, k) => ({
              user_id: job.user_id,
              version_id: job.version_id,
              ordinal: c.ordinal,
              kind: c.kind,
              heading_path: c.headingPath,
              page_start: c.pageStart,
              page_end: c.pageEnd,
              page_spans: c.pageSpans ? JSON.stringify(c.pageSpans) : null,
              content: c.content,
              embed_text: c.embedText,
              token_count: c.tokenCount,
              embedding: toVectorLiteral(vectors[i + k]!),
            })),
          )
          .execute();
      }
      await tx
        .updateTable("document_versions")
        .set({ status: "ready", status_detail: null, progress: null, page_count: parsed.pageCount, updated_at: sql<Date>`now()` })
        .where("id", "=", job.version_id)
        .execute();
    });
  };
}
