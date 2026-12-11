import type { CookieOptions, Request } from "express";
import type { Config } from "../config.js";

export const SESSION_COOKIE = "sid";

/** Minimal Cookie header parser (avoids a dependency for one cookie). */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Without "remember", the cookie has no Max-Age, so the browser drops it when it
 * closes; the server-side session also expires after SESSION_SHORT_TTL_HOURS idle.
 */
export function sessionCookieOptions(config: Config, remember = true): CookieOptions {
  const base: CookieOptions = {
    httpOnly: true, // not readable by JS, so an XSS can't steal it
    sameSite: "lax", // not sent on cross-site POST/fetch, which is the CSRF baseline
    secure: config.COOKIE_SECURE,
    path: "/",
  };
  return remember ? { ...base, maxAge: config.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000 } : base;
}
