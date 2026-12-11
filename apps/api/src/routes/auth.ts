import { randomUUID } from "node:crypto";
import { Router } from "express";
import { sql } from "kysely";
import { rateLimit } from "express-rate-limit";
import {
  ChangePasswordRequest,
  DeleteAccountRequest,
  LoginRequest,
  passwordContainsEmail,
  SignupRequest,
  type AuthResponse,
  type SessionsResponse,
} from "@app/shared";
import { requireAuth, currentUserId } from "../auth/middleware.js";
import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { deviceLabel } from "../auth/device.js";
import { createSession, hashToken, listSessions, revokeOtherSessions, userIdForToken } from "../auth/sessions.js";
import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import { deleteAccount } from "../documents/delete.js";
import { drainBlobDeletions } from "../jobs/runner.js";
import { logger } from "../logger.js";
import type { BlobStore } from "../storage/blobStore.js";
import { readCookie, SESSION_COOKIE, sessionCookieOptions } from "../http/cookies.js";
import { HttpError, notFound, unauthorized } from "../http/errors.js";
import { authLimiters } from "../http/rateLimit.js";
import { idParam, parse } from "../http/validate.js";

const INVALID_LOGIN = () => new HttpError(401, "invalid_credentials", "Invalid email or password");
const EMAIL_TAKEN = () => new HttpError(409, "email_taken", "An account with this email already exists");

export function authRouter(db: Db, config: Config, blobs: BlobStore): Router {
  const r = Router();
  const limits = authLimiters({
    loginPerIp: config.RL_LOGIN_PER_IP_15M,
    loginPerEmail: config.RL_LOGIN_PER_EMAIL_15M,
    signupPerIp: config.RL_SIGNUP_PER_IP_1H,
  });
  // Clearing must match the cookie's attributes except Max-Age.
  const { maxAge: _maxAge, ...clearOpts } = sessionCookieOptions(config);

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
        return createSession(tx, userId, config, body.remember, deviceLabel(req.get("user-agent")));
      });
    } catch (err) {
      // Lost a race with a concurrent signup for the same email.
      if ((err as { code?: string }).code === "23505") throw EMAIL_TAKEN();
      throw err;
    }

    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(config, body.remember));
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

    const token = await withUser(db, found.id, (tx) => createSession(tx, found.id, config, body.remember, deviceLabel(req.get("user-agent"))));
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(config, body.remember));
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
    res.clearCookie(SESSION_COOKIE, clearOpts);
    res.status(204).end();
  });

  // Password attempts on these routes are limited per account, like login.
  const perUserPasswordLimiter = () => rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    keyGenerator: (req) => `user:${req.userId}`,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: { code: "rate_limited", message: "Too many attempts. Please wait and try again." } });
    },
  });

  /**
   * Changes the password. Needs the current one, and signs out every other session,
   * so someone holding an old cookie or the old password is locked out.
   */
  r.post("/password", requireAuth(db, config), perUserPasswordLimiter(), async (req, res) => {
    const userId = currentUserId(req);
    const body = parse(ChangePasswordRequest, req.body);
    const user = await withUser(db, userId, (tx) =>
      tx.selectFrom("users").select(["email", "password_hash"]).where("id", "=", userId).executeTakeFirst(),
    );
    if (!user) throw unauthorized();
    if (!(await verifyPassword(user.password_hash, body.currentPassword))) {
      throw new HttpError(403, "wrong_password", "Your current password is incorrect");
    }
    if (passwordContainsEmail(body.newPassword, user.email)) {
      throw new HttpError(400, "invalid_request", "Password must not contain your email name", {
        fields: [{ path: "newPassword", message: "Password must not contain your email name" }],
      });
    }
    const hash = await hashPassword(body.newPassword);
    await withUser(db, userId, async (tx) => {
      await tx.updateTable("users").set({ password_hash: hash }).where("id", "=", userId).execute();
      await revokeOtherSessions(tx, userId, readCookie(req, SESSION_COOKIE));
    });
    logger.info("password changed");
    res.status(204).end();
  });

  /** Deletes the account and everything in it, then signs out. Irreversible. */
  r.delete("/account", requireAuth(db, config), perUserPasswordLimiter(), async (req, res) => {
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

  /** Every browser this account is signed in on. */
  r.get("/sessions", requireAuth(db, config), async (req, res) => {
    const userId = currentUserId(req);
    const rows = await withUser(db, userId, (tx) => listSessions(tx, userId, readCookie(req, SESSION_COOKIE)));
    const out: SessionsResponse = {
      sessions: rows.map((s) => ({
        id: s.id,
        device: s.device,
        remember: s.remember,
        createdAt: s.created_at.toISOString(),
        lastSeenAt: s.last_seen_at.toISOString(),
        current: s.current,
      })),
    };
    res.json(out);
  });

  /** Signs out every other browser; this one stays signed in. */
  r.delete("/sessions", requireAuth(db, config), async (req, res) => {
    const userId = currentUserId(req);
    await withUser(db, userId, (tx) => revokeOtherSessions(tx, userId, readCookie(req, SESSION_COOKIE)));
    logger.info("other sessions revoked");
    res.status(204).end();
  });

  /** Signs out one browser. Someone else's session id is a 404, like any other id. */
  r.delete("/sessions/:id", requireAuth(db, config), async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const token = readCookie(req, SESSION_COOKIE);
    const removed = await withUser(db, userId, (tx) =>
      tx.deleteFrom("sessions").where("id", "=", id).where("user_id", "=", userId).returning("token_hash").executeTakeFirst(),
    );
    if (!removed) throw notFound();
    // Ending your own session from the list is a sign-out.
    if (token && removed.token_hash.equals(hashToken(token))) res.clearCookie(SESSION_COOKIE, clearOpts);
    res.status(204).end();
  });

  return r;
}
