import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { logger } from "../logger.js";
import {
  AnswerModelError,
  ModelAnswer,
  RewriteOutput,
  SupportVerdicts,
  type AnswerModel,
  type AnswerResult,
  type HistoryTurn,
  type PromptPassage,
  type SupportChecker,
  type SupportItem,
  type UsageSink,
} from "./model.js";
import {
  ANSWER_SYSTEM_PROMPT,
  REWRITE_SYSTEM_PROMPT,
  SUPPORT_SYSTEM_PROMPT,
  renderAnswerPrompt,
  renderRewritePrompt,
  renderSupportPrompt,
} from "./prompt.js";

/**
 * Claude via the official SDK. Structured outputs constrain the response to
 * ModelAnswer's JSON schema; no tools are offered and nothing can fetch URLs.
 * Server-side fallbacks ("default", routed by refusal category) re-run a
 * classifier-declined request on another model inside the same call.
 */
export class AnthropicAnswerModel implements AnswerModel {
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    private readonly model: string,
  ) {
    // 2 retries with backoff are built in; a 60 s cap keeps a stuck request from holding the SSE stream forever.
    this.client = new Anthropic({ apiKey, timeout: 60_000, maxRetries: 2 });
  }

  async rewrite(history: HistoryTurn[], question: string, usage?: UsageSink): Promise<string> {
    try {
      const res = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: 2000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "low", format: betaZodOutputFormat(RewriteOutput) },
        system: [{ type: "text", text: REWRITE_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: renderRewritePrompt(history, question) }],
      });
      usage?.(res.usage.input_tokens, res.usage.output_tokens);
      const q = res.stop_reason === "refusal" ? null : res.parsed_output?.standalone_query?.trim();
      // A failed rewrite isn't fatal: searching with the raw question is a safe fallback.
      return q && q.length <= 1000 ? q : question;
    } catch (err) {
      logger.warn({ error: (err as Error)?.name }, "query rewrite failed; using the original question");
      return question;
    }
  }

  async answer(question: string, passages: PromptPassage[], usage?: UsageSink): Promise<AnswerResult> {
    let res;
    try {
      res = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "medium", format: betaZodOutputFormat(ModelAnswer) },
        system: [{ type: "text", text: ANSWER_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: renderAnswerPrompt(question, passages) }],
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
        throw new AnswerModelError("not_configured", "The answer model rejected the configured API key.");
      }
      if (err instanceof Anthropic.APIError || err instanceof Anthropic.APIConnectionError) {
        logger.warn({ error: err.name, status: (err as { status?: number }).status }, "answer model call failed");
        throw new AnswerModelError("unavailable", "The answer model is temporarily unavailable.");
      }
      // Structured-output parse failures from the SDK land here too.
      logger.warn({ error: (err as Error)?.name }, "answer model returned unusable output");
      throw new AnswerModelError("bad_output", "The answer model returned an unusable response.");
    }

    usage?.(res.usage.input_tokens, res.usage.output_tokens);
    if (res.stop_reason === "refusal") {
      return { kind: "refused", category: res.stop_details?.category ?? null };
    }
    if (res.stop_reason === "max_tokens") {
      throw new AnswerModelError("bad_output", "The answer was too long and was cut off.");
    }
    const parsed = ModelAnswer.safeParse(res.parsed_output);
    if (!parsed.success) throw new AnswerModelError("bad_output", "The answer model returned an unusable response.");
    logger.info(
      {
        model: res.model,
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        cacheRead: res.usage.cache_read_input_tokens,
      },
      "answer model call",
    );
    return { kind: "answer", answer: parsed.data, servedBy: res.model };
  }
}

/**
 * The support check (D43) as one call per answer, covering every claim at once.
 * Same safety setup as answering: structured output, no tools, untrusted text
 * only inside delimited elements. Any failure throws, and the caller then shows
 * no claims rather than unchecked ones.
 */
export class AnthropicSupportChecker implements SupportChecker {
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    private readonly model: string,
    private readonly effort: "low" | "medium" | "high",
  ) {
    this.client = new Anthropic({ apiKey, timeout: 60_000, maxRetries: 2 });
  }

  async check(items: SupportItem[], passages: PromptPassage[], usage?: UsageSink): Promise<Set<string>> {
    let res;
    try {
      res = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: this.effort, format: betaZodOutputFormat(SupportVerdicts) },
        system: [{ type: "text", text: SUPPORT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: renderSupportPrompt(items, passages) }],
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
        throw new AnswerModelError("not_configured", "The answer model rejected the configured API key.");
      }
      if (err instanceof Anthropic.APIError || err instanceof Anthropic.APIConnectionError) {
        logger.warn({ error: err.name, status: (err as { status?: number }).status }, "support check call failed");
        throw new AnswerModelError("unavailable", "The support check is temporarily unavailable.");
      }
      logger.warn({ error: (err as Error)?.name }, "support check returned unusable output");
      throw new AnswerModelError("bad_output", "The support check returned an unusable response.");
    }

    usage?.(res.usage.input_tokens, res.usage.output_tokens);
    if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") {
      logger.warn({ stop: res.stop_reason, category: res.stop_details?.category ?? null }, "support check did not complete");
      throw new AnswerModelError("bad_output", "The support check did not complete.");
    }
    const parsed = SupportVerdicts.safeParse(res.parsed_output);
    if (!parsed.success) throw new AnswerModelError("bad_output", "The support check returned an unusable response.");
    logger.info({ model: res.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens }, "support check call");
    return supportedIds(parsed.data, items);
  }
}

/**
 * Claims with a "supported" verdict and no "not supported" one. Unknown ids are
 * ignored; a claim with no verdict at all is unsupported.
 */
export function supportedIds(out: SupportVerdicts, items: SupportItem[]): Set<string> {
  const known = new Set(items.map((i) => i.id));
  const yes = new Set<string>();
  const no = new Set<string>();
  for (const v of out.verdicts) {
    const id = v.claim_id.trim();
    if (known.has(id)) (v.supported ? yes : no).add(id);
  }
  return new Set([...yes].filter((id) => !no.has(id)));
}
