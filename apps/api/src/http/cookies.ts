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

export function sessionCookieOptions(config: Config): CookieOptions {
  return {
    httpOnly: true, // not readable by JS, so an XSS can't steal it
    sameSite: "lax", // not sent on cross-site POST/fetch, which is the CSRF baseline
    secure: config.COOKIE_SECURE,
    path: "/",
    maxAge: config.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}
