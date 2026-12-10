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

// ------------------------------------------------------------------ auth

/** Emails are trimmed and lower-cased before validation so "A@x.com " and "a@x.com" are one account. */
export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ message: "Enter a valid email address" }));

/**
 * Length is the only composition rule (NIST 800-63B). The upper bound stops
 * someone from making the server hash megabytes of "password".
 */
export const Password = z
  .string()
  .min(10, { message: "Password must be at least 10 characters" })
  .max(256, { message: "Password must be at most 256 characters" });

export const SignupRequest = z.object({ email: Email, password: Password }).strict();
export type SignupRequest = z.infer<typeof SignupRequest>;

// Login doesn't enforce the signup length rule: a wrong-length password is just a wrong password.
export const LoginRequest = z.object({ email: Email, password: z.string().min(1).max(256) }).strict();
export type LoginRequest = z.infer<typeof LoginRequest>;

export const UserDto = z.object({ id: z.uuid(), email: z.string() });
export type UserDto = z.infer<typeof UserDto>;

export const AuthResponse = z.object({ user: UserDto });
export type AuthResponse = z.infer<typeof AuthResponse>;
