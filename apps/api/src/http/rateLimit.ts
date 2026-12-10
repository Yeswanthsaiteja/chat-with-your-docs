import type { Request } from "express";
import { rateLimit, type Options } from "express-rate-limit";

const MIN = 60 * 1000;

function limiter(opts: Partial<Options>) {
  return rateLimit({
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: { code: "rate_limited", message: "Too many attempts. Please wait and try again." } });
    },
    ...opts,
  });
}

/** Normalised email from a (not yet validated) body, for per-account limits. */
function emailKey(req: Request): string {
  const raw = (req.body as { email?: unknown } | undefined)?.email;
  return typeof raw === "string" ? `email:${raw.trim().toLowerCase().slice(0, 254)}` : "email:(none)";
}

export function authLimiters(cfg: { loginPerIp: number; loginPerEmail: number; signupPerIp: number }) {
  return {
    loginPerIp: limiter({ windowMs: 15 * MIN, limit: cfg.loginPerIp }),
    // Slows password guessing against one account even from many IPs.
    loginPerEmail: limiter({ windowMs: 15 * MIN, limit: cfg.loginPerEmail, keyGenerator: emailKey }),
    signupPerIp: limiter({ windowMs: 60 * MIN, limit: cfg.signupPerIp }),
  };
}
