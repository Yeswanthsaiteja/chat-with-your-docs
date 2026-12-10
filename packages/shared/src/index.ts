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

/** Deleting the account needs the password again, so a stolen or forgotten-open session can't do it alone. */
export const DeleteAccountRequest = z.object({ password: z.string().min(1).max(256) }).strict();
export type DeleteAccountRequest = z.infer<typeof DeleteAccountRequest>;

export const UserDto = z.object({ id: z.uuid(), email: z.string() });
export type UserDto = z.infer<typeof UserDto>;

export const AuthResponse = z.object({ user: UserDto });
export type AuthResponse = z.infer<typeof AuthResponse>;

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
