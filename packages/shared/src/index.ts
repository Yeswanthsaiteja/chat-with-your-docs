import { z } from "zod";

/**
 * Contracts shared by the API and the web app. Every request body the API
 * accepts is parsed with one of these schemas.
 */

export const HealthResponse = z.object({
  status: z.literal("ok"),
  db: z.enum(["ok", "error"]),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

export const ApiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;

/** The fixed user-facing text for "nothing verifiable found". */
export const NOT_FOUND_ANSWER = "I couldn't find this in your documents.";
