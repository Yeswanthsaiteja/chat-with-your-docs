import type { RequestHandler } from "express";
import { HttpError } from "./errors.js";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence in depth, on top of SameSite=Lax cookies:
 *  1. State-changing requests must carry `X-Requested-With`. A cross-origin page
 *     can only add a custom header after a CORS preflight, which our CORS policy
 *     refuses for any origin other than WEB_ORIGIN.
 *  2. If the browser sends an Origin header, it must be exactly WEB_ORIGIN.
 */
export function csrfGuard(webOrigin: string): RequestHandler {
  return (req, _res, next) => {
    if (SAFE.has(req.method)) return next();
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== webOrigin) {
      return next(new HttpError(403, "bad_origin", "Cross-origin request refused"));
    }
    if (!req.headers["x-requested-with"]) {
      return next(new HttpError(403, "csrf", "Missing X-Requested-With header"));
    }
    next();
  };
}
