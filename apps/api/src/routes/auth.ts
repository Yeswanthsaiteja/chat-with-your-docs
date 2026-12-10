import { randomUUID } from "node:crypto";
import { Router } from "express";
import { sql } from "kysely";
import { rateLimit } from "express-rate-limit";
import { DeleteAccountRequest, LoginRequest, SignupRequest, type AuthResponse } from "@app/shared";
import { requireAuth, currentUserId } from "../auth/middleware.js";
import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { createSession, hashToken, userIdForToken } from "../auth/sessions.js";
import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import { deleteAccount } from "../documents/delete.js";
import { drainBlobDeletions } from "../jobs/runner.js";
import { logger } from "../logger.js";
import type { BlobStore } from "../storage/blobStore.js";
import { readCookie, SESSION_COOKIE, sessionCookieOptions } from "../http/cookies.js";
import { HttpError, unauthorized } from "../http/errors.js";
import { authLimiters } from "../http/rateLimit.js";
import { parse } from "../http/validate.js";

const INVALID_LOGIN = () => new HttpError(401, "invalid_credentials", "Invalid email or password");
const EMAIL_TAKEN = () => new HttpError(409, "email_taken", "An account with this email already exists");

export function authRouter(db: Db, config: Config, blobs: BlobStore): Router {
  const r = Router();
  const limits = authLimiters({
    loginPerIp: config.RL_LOGIN_PER_IP_15M,
    loginPerEmail: config.RL_LOGIN_PER_EMAIL_15M,
    signupPerIp: config.RL_SIGNUP_PER_IP_1H,
  });
  const cookieOpts = sessionCookieOptions(config);

  r.post("/signup", limits.signupPerIp, async (req, res) => {
    const body = parse(SignupRequest, req.body);

    const { rows } = await sql<{ exists: boolean }>`SELECT auth_email_exists(${body.email}) AS exists`.execute(db);
    if (rows[0]?.exists) throw EMAIL_TAKEN();

    const passwordHash = await hashPassword(body.password);
    const userId = randomUUID();
    let token: string;
    try {
      token = await withUser(db, userId, async (tx) => {
        await tx.insertInto("users").values({ id: userId, email: body.email, password_hash: passwordHash }).execute();
        return createSession(tx, userId, config.SESSION_TTL_DAYS);
      });
    } catch (err) {
      // Lost a race with a concurrent signup for the same email.
      if ((err as { code?: string }).code === "23505") throw EMAIL_TAKEN();
      throw err;
    }

    res.cookie(SESSION_COOKIE, token, cookieOpts);
    const out: AuthResponse = { user: { id: userId, email: body.email } };
    res.status(201).json(out);
  });

  r.post("/login", limits.loginPerIp, limits.loginPerEmail, async (req, res) => {
    const body = parse(LoginRequest, req.body);

    const { rows } = await sql<{ id: string; password_hash: string }>`
      SELECT id, password_hash FROM auth_find_user_by_email(${body.email})`.execute(db);
    const found = rows[0];
    // verifyPassword spends the same argon2 time whether or not the account exists.
    const ok = await verifyPassword(found?.password_hash, body.password);
    if (!found || !ok) throw INVALID_LOGIN();

    const token = await withUser(db, found.id, (tx) => createSession(tx, found.id, config.SESSION_TTL_DAYS));
    res.cookie(SESSION_COOKIE, token, cookieOpts);
    const out: AuthResponse = { user: { id: found.id, email: body.email } };
    res.json(out);
  });

  r.post("/logout", async (req, res) => {
    const token = readCookie(req, SESSION_COOKIE);
    const userId = await userIdForToken(db, token);
    if (userId && token) {
      // Server-side revocation: the old cookie value is useless even if it was copied.
      await withUser(db, userId, (tx) => tx.deleteFrom("sessions").where("token_hash", "=", hashToken(token)).execute());
    }
    const { maxAge: _maxAge, ...clearOpts } = cookieOpts;
    res.clearCookie(SESSION_COOKIE, clearOpts);
    res.status(204).end();
  });

  // Password attempts on this route are limited per account, like login.
  const deleteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    keyGenerator: (req) => `user:${req.userId}`,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: { code: "rate_limited", message: "Too many attempts. Please wait and try again." } });
    },
  });

  /** Deletes the account and everything in it, then signs out. Irreversible. */
  r.delete("/account", requireAuth(db, config), deleteLimiter, async (req, res) => {
    const userId = currentUserId(req);
    const body = parse(DeleteAccountRequest, req.body);
    const hash = await withUser(db, userId, (tx) => tx.selectFrom("users").select("password_hash").where("id", "=", userId).executeTakeFirst());
    if (!(await verifyPassword(hash?.password_hash, body.password))) {
      throw new HttpError(403, "wrong_password", "That password is incorrect");
    }
    const out = await withUser(db, userId, (tx) => deleteAccount(tx, userId));
    await drainBlobDeletions(db, blobs, 1000)
      .then(() => blobs.removeOwner(userId))
      .catch((err: unknown) => logger.warn({ err: (err as Error).name }, "blob deletion deferred to worker"));
    logger.info({ blobs: out.blobs }, "account deleted");
    const { maxAge: _maxAge, ...clearOpts } = cookieOpts;
    res.clearCookie(SESSION_COOKIE, clearOpts);
    res.status(204).end();
  });

  r.get("/me", requireAuth(db, config), async (req, res) => {
    const userId = currentUserId(req);
    const user = await withUser(db, userId, (tx) =>
      tx.selectFrom("users").select(["id", "email"]).where("id", "=", userId).executeTakeFirst(),
    );
    if (!user) throw unauthorized();
    const out: AuthResponse = { user };
    res.json(out);
  });

  return r;
}
