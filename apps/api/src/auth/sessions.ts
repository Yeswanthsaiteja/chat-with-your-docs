import { createHash, randomBytes } from "node:crypto";
import { sql } from "kysely";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";

export type SessionTtl = Pick<Config, "SESSION_TTL_DAYS" | "SESSION_SHORT_TTL_HOURS">;

/** 256-bit random token for the cookie. Only its sha256 is stored, so a DB leak can't be replayed as sessions. */
export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/** How long a session lives after its last use. */
export function sessionLifetimeMs(ttl: SessionTtl, remember: boolean): number {
  return remember ? ttl.SESSION_TTL_DAYS * 86_400_000 : ttl.SESSION_SHORT_TTL_HOURS * 3_600_000;
}

/** Inserts a session for the user whose RLS context `tx` carries. */
export async function createSession(
  tx: Tx,
  userId: string,
  ttl: SessionTtl,
  remember: boolean,
  device: string | null = null,
): Promise<string> {
  const token = newSessionToken();
  await tx
    .insertInto("sessions")
    .values({ user_id: userId, token_hash: hashToken(token), remember, device, expires_at: new Date(Date.now() + sessionLifetimeMs(ttl, remember)) })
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

/**
 * Sliding expiry: extend a session at most once a minute (short sessions) or an hour
 * (remembered ones), so active users stay signed in without a write per request.
 * Each session keeps the lifetime it was created with.
 */
export async function touchSession(tx: Tx, token: string, ttl: SessionTtl): Promise<void> {
  await tx
    .updateTable("sessions")
    .set({
      last_seen_at: sql`now()`,
      expires_at: sql`now() + CASE WHEN remember THEN ${ttl.SESSION_TTL_DAYS} * interval '1 day' ELSE ${ttl.SESSION_SHORT_TTL_HOURS} * interval '1 hour' END`,
    })
    .where("token_hash", "=", hashToken(token))
    .where(sql<boolean>`last_seen_at < now() - CASE WHEN remember THEN interval '1 hour' ELSE interval '1 minute' END`)
    .execute();
}

/** Signs the user out everywhere except, optionally, the session making the request. */
export async function revokeOtherSessions(tx: Tx, userId: string, keepToken: string | undefined): Promise<void> {
  let q = tx.deleteFrom("sessions").where("user_id", "=", userId);
  if (keepToken) q = q.where("token_hash", "!=", hashToken(keepToken));
  await q.execute();
}

export interface SessionRow {
  id: string;
  device: string | null;
  remember: boolean;
  created_at: Date;
  last_seen_at: Date;
  current: boolean;
}

/** The user's live sessions, newest activity first, flagging the one making the request. */
export async function listSessions(tx: Tx, userId: string, currentToken: string | undefined): Promise<SessionRow[]> {
  const current = currentToken ? hashToken(currentToken) : null;
  return tx
    .selectFrom("sessions")
    .select(["id", "device", "remember", "created_at", "last_seen_at"])
    .select(sql<boolean>`token_hash = ${current}`.as("current"))
    .where("user_id", "=", userId)
    .where("expires_at", ">", sql<Date>`now()`)
    .orderBy("last_seen_at", "desc")
    .orderBy("created_at", "desc")
    .execute()
    .then((rows) => rows.map((r) => ({ ...r, current: r.current === true })));
}
