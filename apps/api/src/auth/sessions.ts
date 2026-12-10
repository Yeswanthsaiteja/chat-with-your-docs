import { createHash, randomBytes } from "node:crypto";
import { sql } from "kysely";
import type { Db, Tx } from "../db/client.js";

/** 256-bit random token for the cookie. Only its sha256 is stored, so a DB leak can't be replayed as sessions. */
export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/** Inserts a session for the user whose RLS context `tx` carries. */
export async function createSession(tx: Tx, userId: string, ttlDays: number): Promise<string> {
  const token = newSessionToken();
  await tx
    .insertInto("sessions")
    .values({ user_id: userId, token_hash: hashToken(token), expires_at: new Date(Date.now() + ttlDays * 86_400_000) })
    .execute();
  // Opportunistic cleanup of this user's expired sessions.
  await tx.deleteFrom("sessions").where("user_id", "=", userId).where("expires_at", "<", new Date()).execute();
  return token;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Resolves a cookie token to a user id. This happens before we know the user,
 * so it goes through the SECURITY DEFINER function, which returns only the id.
 */
export async function userIdForToken(db: Db, token: string | undefined): Promise<string | null> {
  if (!token || !TOKEN_RE.test(token)) return null;
  const { rows } = await sql<{ user_id: string | null }>`SELECT auth_user_for_session(${hashToken(token)}) AS user_id`.execute(db);
  return rows[0]?.user_id ?? null;
}

/** Sliding expiry: extend a session at most once an hour, so active users stay signed in. */
export async function touchSession(tx: Tx, token: string, ttlDays: number): Promise<void> {
  await tx
    .updateTable("sessions")
    .set({ last_seen_at: new Date(), expires_at: new Date(Date.now() + ttlDays * 86_400_000) })
    .where("token_hash", "=", hashToken(token))
    .where("last_seen_at", "<", new Date(Date.now() - 3_600_000))
    .execute();
}
