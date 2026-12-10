import type { z } from "zod";
import { HttpError } from "./errors.js";

/**
 * Parse untrusted input with a zod schema. On failure, return 400 with the
 * field paths and messages only. Input values are never echoed back
 * (they may be passwords).
 */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const fields = r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
  throw new HttpError(400, "invalid_request", fields[0]?.message ?? "Invalid request", { fields });
}
