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

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;

// Bases that turn up in breach lists however they are decorated ("Password123!").
const COMMON_BASES = ["password", "passw0rd", "qwerty", "letmein", "welcome", "admin", "iloveyou", "123456", "abc123", "monkey", "dragon"];

/**
 * Sign-up password rules. The web app shows them as a live checklist and the
 * API enforces the same list, so the two can never disagree.
 * Unicode classes, so "É" counts as an uppercase letter and "7" in any script as a number.
 */
export const PASSWORD_RULES = [
  { id: "length", label: `At least ${PASSWORD_MIN} characters`, message: `Password must be at least ${PASSWORD_MIN} characters`, test: (p: string) => [...p].length >= PASSWORD_MIN },
  { id: "upper", label: "An uppercase letter (A–Z)", message: "Password needs an uppercase letter", test: (p: string) => /\p{Lu}/u.test(p) },
  { id: "lower", label: "A lowercase letter (a–z)", message: "Password needs a lowercase letter", test: (p: string) => /\p{Ll}/u.test(p) },
  { id: "number", label: "A number (0–9)", message: "Password needs a number", test: (p: string) => /\p{Nd}/u.test(p) },
  { id: "symbol", label: "A symbol, such as ! ? # @ or a space", message: "Password needs a symbol", test: (p: string) => /[^\p{L}\p{N}]/u.test(p) },
  {
    id: "common",
    label: "Not a common password like \"Password1!\"",
    message: "Password is too common; avoid words like \"password\" or \"qwerty\"",
    test: (p: string) => !COMMON_BASES.some((w) => p.toLowerCase().includes(w)),
  },
] as const;

export type PasswordRuleId = (typeof PASSWORD_RULES)[number]["id"];

/** The part of an email before "@", if it is long enough to be worth checking for. */
function emailName(email: string | undefined): string | null {
  const name = email?.trim().toLowerCase().split("@")[0] ?? "";
  return name.length >= 3 ? name : null;
}

/** True when the password contains the name part of the email ("jane" in "jane@x.com"). */
export function passwordContainsEmail(password: string, email: string | undefined): boolean {
  const name = emailName(email);
  return name !== null && password.toLowerCase().includes(name);
}

/** Messages for every rule the password breaks; empty when it is acceptable. */
export function passwordProblems(password: string, email?: string): string[] {
  // Checked first, so an oversized input is rejected before any regex runs over it.
  if (password.length > PASSWORD_MAX * 4 || [...password].length > PASSWORD_MAX) return [`Password must be at most ${PASSWORD_MAX} characters`];
  const out: string[] = PASSWORD_RULES.filter((r) => !r.test(password)).map((r) => r.message);
  if (passwordContainsEmail(password, email)) out.push("Password must not contain your email name");
  return out;
}

/** A new password: every rule above. The upper bound stops someone making the server hash megabytes. */
export const Password = z.string().superRefine((p, ctx) => {
  for (const message of passwordProblems(p)) ctx.addIssue({ code: "custom", message });
});

/** "Keep me signed in": a long-lived session; otherwise the session ends when the browser closes. */
const Remember = z.boolean().default(false);

export const SignupRequest = z
  .object({ email: Email, password: Password, remember: Remember })
  .strict()
  .superRefine((b, ctx) => {
    if (passwordContainsEmail(b.password, b.email)) {
      ctx.addIssue({ code: "custom", path: ["password"], message: "Password must not contain your email name" });
    }
  });
export type SignupRequest = z.infer<typeof SignupRequest>;

// Login doesn't enforce the sign-up rules: older accounts may predate them, and a
// password that breaks them is just a wrong password.
export const LoginRequest = z.object({ email: Email, password: z.string().min(1).max(PASSWORD_MAX), remember: Remember }).strict();
export type LoginRequest = z.infer<typeof LoginRequest>;

/** Changing the password needs the current one, so an open session alone can't take over the account. */
export const ChangePasswordRequest = z
  .object({ currentPassword: z.string().min(1).max(PASSWORD_MAX), newPassword: Password })
  .strict()
  .refine((b) => b.currentPassword !== b.newPassword, { path: ["newPassword"], message: "The new password must be different from the current one" });
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequest>;

/** Deleting the account needs the password again, so a stolen or forgotten-open session can't do it alone. */
export const DeleteAccountRequest = z.object({ password: z.string().min(1).max(256) }).strict();
export type DeleteAccountRequest = z.infer<typeof DeleteAccountRequest>;

export const UserDto = z.object({ id: z.uuid(), email: z.string() });
export type UserDto = z.infer<typeof UserDto>;

export const AuthResponse = z.object({ user: UserDto });
export type AuthResponse = z.infer<typeof AuthResponse>;

/** One signed-in browser, for Settings → Where you're signed in. */
export interface SessionDto {
  id: string;
  /** "Chrome on macOS", or null when the browser couldn't be recognised. */
  device: string | null;
  /** "Keep me signed in" was ticked. */
  remember: boolean;
  createdAt: string;
  /** Updated at most once a minute (or an hour for remembered sessions), so it's approximate. */
  lastSeenAt: string;
  /** The session making this request. */
  current: boolean;
}

export interface SessionsResponse {
  sessions: SessionDto[];
}

// ------------------------------------------------------------------ documents

export const VERSION_STATUSES = ["queued", "processing", "ready", "failed", "unsupported"] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

export interface VersionDto {
  id: string;
  versionNo: number;
  filename: string;
  mime: string;
  sizeBytes: number;
  pageCount: number | null;
  status: VersionStatus;
  /** Human-readable reason for failed/unsupported; never document content. */
  statusDetail: string | null;
  progress: { done: number; total: number; unit: string } | null;
  createdAt: string;
  retiredAt: string | null;
}

export interface DocumentDto {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** The live version. Null only transiently. */
  current: VersionDto | null;
  versionCount: number;
}

export const PreflightRequest = z
  .object({
    filename: z.string().min(1).max(500),
    size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i, "sha256 must be 64 hex characters"),
  })
  .strict();
export type PreflightRequest = z.infer<typeof PreflightRequest>;

/**
 * What would happen if this file were uploaded:
 *  - duplicate:   these exact bytes are already a live version; nothing to do
 *  - new_version: a document with this name exists; the user must confirm "new version of X"
 *  - new:         a new document
 */
export type PreflightResponse =
  | { status: "duplicate"; document: DocumentDto }
  | { status: "new_version"; document: DocumentDto }
  | { status: "new" };

/**
 * Multipart fields sent alongside the file. With neither, a name clash is a 409
 * so the user decides; the UI then re-sends with one of them.
 *  - replaces:      upload as the next version of this document (retires the current one)
 *  - keep_separate: keep both; the new file gets a "name (2).ext" style name
 */
export const UploadFields = z
  .object({
    replaces: z.uuid().optional(),
    keep_separate: z.literal("true").optional(),
  })
  .strict()
  .refine((f) => !(f.replaces && f.keep_separate), { message: "Choose either replaces or keep_separate, not both" });
export type UploadFields = z.infer<typeof UploadFields>;

export type UploadResponse =
  | { status: "created"; document: DocumentDto }
  | { status: "new_version"; document: DocumentDto; retiredVersionNo: number }
  | { status: "duplicate"; document: DocumentDto };

// ------------------------------------------------------------------ chat

export const CreateConversationRequest = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    /** Restrict answers to these documents. Omitted or null = all of the user's documents. */
    documentIds: z.array(z.uuid()).min(1).max(100).nullable().optional(),
  })
  .strict();
export type CreateConversationRequest = z.infer<typeof CreateConversationRequest>;

export const UpdateConversationRequest = CreateConversationRequest;
export type UpdateConversationRequest = z.infer<typeof UpdateConversationRequest>;

export const AskRequest = z
  .object({
    question: z.string().trim().min(1, "Ask a question").max(2000),
  })
  .strict();
export type AskRequest = z.infer<typeof AskRequest>;

export interface ConversationDto {
  id: string;
  title: string;
  documentIds: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface CitationDto {
  id: string;
  documentId: string;
  docName: string;
  versionNo: number;
  page: number | null;
  section: string | null;
  quote: string;
  /** The cited version has since been replaced by a newer one (the quote is kept as history). */
  superseded: boolean;
}

export interface ClaimDto {
  id: string;
  text: string;
  citations: CitationDto[];
}

export const MESSAGE_STATUSES = ["answered", "not_found", "redacted", "error"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export interface MessageDto {
  id: string;
  role: "user" | "assistant";
  /** The user's question; for assistant messages, a fixed status text (claims carry the answer). */
  content: string;
  status: MessageStatus;
  claims: ClaimDto[];
  /** How many claims the model made that could not be verified and were removed. */
  droppedClaims: number;
  /** Statements removed later because a document they cited was deleted. */
  removedClaims: number;
  /** Machine-readable reason when status is "error". */
  errorCode: string | null;
  createdAt: string;
}

export interface ConversationDetailDto {
  conversation: ConversationDto;
  messages: MessageDto[];
}

/** The full passage behind a citation, for the side panel. `passage` is null if the chunk no longer exists. */
export interface CitationDetailDto {
  citation: CitationDto;
  passage: string | null;
}

/** Server-sent events on POST /conversations/:id/messages. */
export const CHAT_STAGES = ["rewriting", "retrieving", "answering", "verifying"] as const;
export type ChatStage = (typeof CHAT_STAGES)[number];
export type ChatEvent =
  | { type: "stage"; stage: ChatStage }
  | { type: "message"; userMessage: MessageDto; assistantMessage: MessageDto }
  | { type: "error"; code: string; message: string };

export const ANSWER_ERROR_TEXT = "Something went wrong while answering. Please try again.";
export const REFUSED_TEXT = "The model declined to answer this question.";
export const BUDGET_TEXT = "You've reached today's question limit. It resets at midnight UTC.";
export const NOT_CONFIGURED_TEXT = "Answering is unavailable: the server has no working Anthropic API key configured.";
export const REDACTED_TEXT = "This answer was removed because its source document was deleted.";
