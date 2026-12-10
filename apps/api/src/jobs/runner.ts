import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import { logger } from "../logger.js";
import type { BlobStore } from "../storage/blobStore.js";
import {
  claimNextJob,
  heartbeat,
  markJobDone,
  markJobFailed,
  PermanentJobError,
  reclaimStaleJobs,
  type ClaimedJob,
} from "./queue.js";

/** Everything a processor needs. `db` is the app_user handle: tenant work must go through withUser(job.user_id). */
export interface JobContext {
  job: ClaimedJob;
  db: Db;
  blobs: BlobStore;
  config: Config;
  /** Call periodically during long work; also records user-visible progress. */
  progress(done: number, total: number, unit?: string): Promise<void>;
}

/**
 * Turns a version's blob into chunks. Must be idempotent (a retried job may
 * run it again) and must finish by marking the version 'ready' in the same
 * transaction that writes its chunks.
 */
export type IngestProcessor = (ctx: JobContext) => Promise<void>;

export interface RunnerDeps {
  db: Db;
  blobs: BlobStore;
  config: Config;
  processor: IngestProcessor;
  workerId: string;
}

async function setVersionStatus(
  db: Db,
  job: Pick<ClaimedJob, "user_id" | "version_id">,
  status: "processing" | "failed" | "unsupported",
  detail: string | null,
): Promise<void> {
  await withUser(db, job.user_id, (tx) =>
    tx
      .updateTable("document_versions")
      .set({ status, status_detail: detail, updated_at: new Date(), ...(status === "processing" ? {} : { progress: null }) })
      .where("id", "=", job.version_id)
      .where("user_id", "=", job.user_id)
      .execute(),
  );
}

/**
 * Claims and runs at most one job. Returns true if a job was processed (so the
 * loop can immediately look for another), false if the queue was empty.
 */
export async function runOneJob(deps: RunnerDeps): Promise<boolean> {
  const { db, config } = deps;

  const stale = await reclaimStaleJobs(db, config.JOB_LOCK_TIMEOUT_S);
  for (const dead of stale.dead) {
    await setVersionStatus(db, dead, "failed", "Processing did not finish. Please try uploading again.");
  }

  const job = await claimNextJob(db, deps.workerId);
  if (!job) return false;
  const log = logger.child({ jobId: job.id, versionId: job.version_id, attempt: job.attempts });
  const started = Date.now();

  try {
    await setVersionStatus(db, job, "processing", null);
    await deps.processor({
      job,
      db,
      blobs: deps.blobs,
      config,
      progress: async (done, total, unit = "pages") => {
        await heartbeat(db, job.id);
        await withUser(db, job.user_id, (tx) =>
          tx
            .updateTable("document_versions")
            .set({ progress: JSON.stringify({ done, total, unit }), updated_at: new Date() })
            .where("id", "=", job.version_id)
            .execute(),
        );
      },
    });
    await markJobDone(db, job.id);
    log.info({ ms: Date.now() - started }, "ingestion done");
  } catch (err) {
    const outcome = await markJobFailed(db, job, err);
    // Log the error class only; parser messages can contain document text.
    log.warn({ outcome, error: (err as Error)?.name, ms: Date.now() - started }, "ingestion failed");
    if (outcome === "dead") {
      if (err instanceof PermanentJobError) {
        await setVersionStatus(db, job, err.versionStatus, err.message);
      } else {
        await setVersionStatus(db, job, "failed", "Processing failed. Please try uploading the file again.");
      }
    } else {
      // Show "queued" again while it waits for its retry.
      await withUser(db, job.user_id, (tx) =>
        tx.updateTable("document_versions").set({ status: "queued", updated_at: new Date() }).where("id", "=", job.version_id).execute(),
      );
    }
  }
  return true;
}

/** Deletes files queued in the blob_deletions outbox. Idempotent. */
export async function drainBlobDeletions(db: Db, blobs: BlobStore, batch = 50): Promise<number> {
  const rows = await db.selectFrom("blob_deletions").select(["id", "blob_key"]).orderBy("id").limit(batch).execute();
  for (const row of rows) {
    await blobs.delete(row.blob_key);
    await db.deleteFrom("blob_deletions").where("id", "=", row.id).execute();
  }
  return rows.length;
}

/** Placeholder until parsing lands in milestone (d): fail clearly instead of pretending the file is ready. */
export const notImplementedProcessor: IngestProcessor = async ({ job, blobs, db }) => {
  const v = await withUser(db, job.user_id, (tx) =>
    tx.selectFrom("document_versions").select("blob_key").where("id", "=", job.version_id).executeTakeFirst(),
  );
  if (!v?.blob_key || !(await blobs.exists(v.blob_key))) throw new Error("BlobMissing");
  throw new PermanentJobError("Document processing is not available yet.");
};
