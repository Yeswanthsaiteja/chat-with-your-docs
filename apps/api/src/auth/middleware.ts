import type { Request, RequestHandler } from "express";
import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import { readCookie, SESSION_COOKIE } from "../http/cookies.js";
import { unauthorized } from "../http/errors.js";
import { touchSession, userIdForToken } from "./sessions.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireAuth. The only source of identity for tenant queries. */
      userId?: string;
    }
  }
}

export function requireAuth(db: Db, config: Config): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = readCookie(req, SESSION_COOKIE);
      const userId = await userIdForToken(db, token);
      if (!userId || !token) return next(unauthorized());
      req.userId = userId;
      await withUser(db, userId, (tx) => touchSession(tx, token, config.SESSION_TTL_DAYS));
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** The authenticated user id. Throws if used on a route without requireAuth. */
export function currentUserId(req: Request): string {
  if (!req.userId) throw unauthorized();
  return req.userId;
}
