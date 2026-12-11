import { z } from "zod";

/**
 * What the model must return. Validated twice: by the API's structured-output
 * constraint and by zod on our side. Field limits keep a misbehaving model
 * from producing unbounded output we'd then try to verify.
 */
export const ModelAnswer = z.object({
  status: z.enum(["answered", "not_found"]),
  claims: z
    .array(
      z.object({
        text: z.string(),
        citations: z.array(
          z.object({
            passage_id: z.string(),
            quote: z.string(),
          }),
        ),
      }),
    ),
});
export type ModelAnswer = z.infer<typeof ModelAnswer>;

export const RewriteOutput = z.object({ standalone_query: z.string() });

/** One retrieved chunk as the model sees it. `id` is a per-request alias (P1, P2, ...), never a database id. */
export interface PromptPassage {
  id: string;
  docName: string;
  versionNo: number;
  page: string | null;
  section: string | null;
  content: string;
}

export interface HistoryTurn {
  role: "user" | "assistant";
  text: string;
}

export type AnswerResult =
  | { kind: "answer"; answer: ModelAnswer; servedBy: string }
  | { kind: "refused"; category: string | null };

/** Receives token counts for every model call, including failed and refused ones (they cost money too). */
export type UsageSink = (inputTokens: number, outputTokens: number) => void;

/** The LLM, behind an interface so tests can script it (including malicious output). */
export interface AnswerModel {
  /** Turns a follow-up ("and in Q3?") into a self-contained search query. */
  rewrite(history: HistoryTurn[], question: string, usage?: UsageSink): Promise<string>;
  answer(question: string, passages: PromptPassage[], usage?: UsageSink): Promise<AnswerResult>;
}

/**
 * Second pass over an already quote-verified answer: does each quote actually
 * say what its claim says? (The quote check only proves the quote exists.)
 */
export const SupportVerdicts = z.object({
  verdicts: z.array(
    z.object({
      claim_id: z.string(),
      supported: z.boolean(),
    }),
  ),
});
export type SupportVerdicts = z.infer<typeof SupportVerdicts>;

/** One claim to check, with its verified quotes. `id` (C1, C2, ...) and passage ids are per-request aliases. */
export interface SupportItem {
  id: string;
  claim: string;
  citations: { passageId: string; quote: string }[];
}

export interface SupportChecker {
  /**
   * Returns the ids of the claims whose quotes support them. A claim missing
   * from the result counts as unsupported. Throws AnswerModelError when the
   * check can't be done, so the caller can refuse to show unchecked claims.
   */
  check(items: SupportItem[], passages: PromptPassage[], usage?: UsageSink): Promise<Set<string>>;
}

/** Thrown for transient/unavailable model problems. The message is ours; never model or document text. */
export class AnswerModelError extends Error {
  constructor(
    readonly code: "not_configured" | "unavailable" | "bad_output" | "budget",
    message: string,
  ) {
    super(message);
    this.name = "AnswerModelError";
  }
}

/** Used when no API key is configured: chat reports a clear error instead of crashing. */
export const unconfiguredModel: AnswerModel = {
  rewrite: async (_h, q) => q,
  answer: async () => {
    throw new AnswerModelError("not_configured", "The answer model is not configured (ANTHROPIC_API_KEY is missing).");
  },
};
