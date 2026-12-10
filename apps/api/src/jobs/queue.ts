import { sql } from "kysely";
import type { Db, Tx } from "../db/client.js";

/**
 * DB-backed ingestion queue.
 *
 * `ingestion_jobs` has no RLS: a worker must claim the next job before it knows
 * whose it is. The table holds only ids, status and error *classes*, never
 * content. All actual processing runs inside withUser(job.user_id).
 */

export interface ClaimedJob {
  id: string;
  user_id: string;
  version_id: string;
  attempts: number;
  max_attempts: number;
}

/** A failure that retrying cannot fix (unsupported/scanned/corrupt file). Its message is shown to the user. */
export class PermanentJobError extends Error {
  constructor(
    message: string,
    /** Version status to record: 'unsupported' for things like scanned PDFs, else 'failed'. */
    readonly versionStatus: "failed" | "unsupported" = "failed",
  ) {
    super(message);
    this.name = "PermanentJobError";
  }
}

export async function enqueueIngestion(tx: Tx, userId: string, versionId: string, maxAttempts: number): Promise<void> {
  await tx.insertInto("ingestion_jobs").values({ user_id: userId, version_id: versionId, max_attempts: maxAttempts }).execute();
}

/**
 * Atomically claims the oldest runnable job. `FOR UPDATE SKIP LOCKED` lets many
 * workers poll concurrently without ever claiming the same job twice.
 */
export async function claimNextJob(db: Db, workerId: string): Promise<ClaimedJob | null> {
  const { rows } = await sql<ClaimedJob>`
    UPDATE ingestion_jobs j
       SET status = 'running', locked_by = ${workerId}, locked_at = now(),
           attempts = j.attempts + 1, updated_at = now()
     WHERE j.id = (
           SELECT id FROM ingestion_jobs
            WHERE status = 'queued' AND run_after <= now()
            ORDER BY run_after, created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1)
    RETURNING j.id, j.user_id, j.version_id, j.attempts, j.max_attempts`.execute(db);
  return rows[0] ?? null;
}

/** Keeps a long-running job's lock fresh so it isn't reclaimed as stale. */
export async function heartbeat(db: Db, jobId: string): Promise<void> {
  await db.updateTable("ingestion_jobs").set({ locked_at: new Date(), updated_at: new Date() }).where("id", "=", jobId).execute();
}

export async function markJobDone(db: Db, jobId: string): Promise<void> {
  await db
    .updateTable("ingestion_jobs")
    .set({ status: "done", locked_by: null, locked_at: null, last_error: null, updated_at: new Date() })
    .where("id", "=", jobId)
    .execute();
}

/** Quadratic backoff: 10s, 40s, 90s, ... */
export function backoffSeconds(attempts: number): number {
  return 10 * attempts * attempts;
}

/**
 * Records a failure. Returns 'retry' if the job was re-queued, 'dead' if it has
 * used its attempts (or the error is permanent).
 */
export async function markJobFailed(db: Db, job: ClaimedJob, err: unknown): Promise<"retry" | "dead"> {
  const permanent = err instanceof PermanentJobError;
  const dead = permanent || job.attempts >= job.max_attempts;
  // Error *class* only: messages from parsers could quote document text.
  const lastError = permanent ? `PermanentJobError: ${(err as Error).message}` : (err as Error)?.name ?? "Error";
  await db
    .updateTable("ingestion_jobs")
    .set({
      status: dead ? "failed" : "queued",
      locked_by: null,
      locked_at: null,
      last_error: lastError.slice(0, 300),
      run_after: dead ? new Date() : new Date(Date.now() + backoffSeconds(job.attempts) * 1000),
      updated_at: new Date(),
    })
    .where("id", "=", job.id)
    .execute();
  return dead ? "dead" : "retry";
}

/**
 * Jobs whose worker died mid-run (lock older than the timeout) go back to the
 * queue, or to failed if they are out of attempts. Returns the job ids that
 * were given up on so the caller can mark their versions failed.
 */
export async function reclaimStaleJobs(db: Db, lockTimeoutSeconds: number): Promise<{ requeued: number; dead: ClaimedJob[] }> {
  const { rows } = await sql<ClaimedJob & { dead: boolean }>`
    UPDATE ingestion_jobs
       SET status = CASE WHEN attempts >= max_attempts THEN 'failed'::job_status ELSE 'queued'::job_status END,
           locked_by = NULL, locked_at = NULL, last_error = 'StaleLock', updated_at = now()
     WHERE status = 'running' AND locked_at < now() - make_interval(secs => ${lockTimeoutSeconds})
    RETURNING id, user_id, version_id, attempts, max_attempts, (attempts >= max_attempts) AS dead`.execute(db);
  return { requeued: rows.filter((r) => !r.dead).length, dead: rows.filter((r) => r.dead) };
}
