import { sql } from "kysely";
import type { ChatEvent, ChatStage, MessageDto } from "@app/shared";
import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import type { Embedder } from "../embed/embedder.js";
import { logger } from "../logger.js";
import { retrieve, type RetrievedChunk } from "../retrieval/search.js";
import { AnswerModelError, type AnswerModel, type PromptPassage, type SupportChecker, type UsageSink } from "./model.js";
import { findConversation, loadMessages, recentHistory, saveAssistantMessage, type AssistantRecord } from "./service.js";
import { recordUsage, tokensUsedToday } from "./usage.js";
import { verifyAnswer, type VerifiedClaim } from "./verify.js";

export interface ChatDeps {
  db: Db;
  config: Config;
  embedder: Embedder;
  model: AnswerModel;
  /** The quote-supports-claim pass (D43). Null when SUPPORT_CHECK=off or no model is configured. */
  supportChecker?: SupportChecker | null;
}

const DEFAULT_TITLE = "New conversation";

export class ConversationNotFound extends Error {}

function pageLabel(c: RetrievedChunk): string | null {
  if (c.pageStart === null) return null;
  return c.pageEnd !== null && c.pageEnd !== c.pageStart ? `${c.pageStart}-${c.pageEnd}` : String(c.pageStart);
}

/**
 * One question, end to end:
 * save question -> [rewrite] -> retrieve (+ gate) -> answer -> verify quotes -> [check support] -> save answer.
 * Emits progress stages; never emits unverified model text. Logs ids, counts and
 * timings only (no question, passage or answer text).
 */
export async function askQuestion(
  deps: ChatDeps,
  userId: string,
  conversationId: string,
  question: string,
  onStage: (stage: ChatStage) => void,
): Promise<Extract<ChatEvent, { type: "message" }>> {
  const t0 = Date.now();
  const { db, config, embedder, model } = deps;

  const { userMessageId, scope, history, overBudget } = await withUser(db, userId, async (tx) => {
    const conv = await findConversation(tx, userId, conversationId);
    if (!conv) throw new ConversationNotFound();
    const history = await recentHistory(tx, userId, conversationId);
    const m = await tx
      .insertInto("messages")
      .values({ user_id: userId, conversation_id: conversationId, role: "user", content: question })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tx
      .updateTable("conversations")
      .set({ updated_at: sql<Date>`now()`, ...(conv.title === DEFAULT_TITLE && history.length === 0 ? { title: titleFrom(question) } : {}) })
      .where("id", "=", conversationId)
      .execute();
    const overBudget = config.LLM_DAILY_TOKEN_BUDGET > 0 && (await tokensUsedToday(tx, userId)) >= config.LLM_DAILY_TOKEN_BUDGET;
    return { userMessageId: m.id, scope: conv.scope_document_ids, history, overBudget };
  });

  const spent = { input: 0, output: 0 };
  const usage: UsageSink = (i, o) => {
    spent.input += i;
    spent.output += o;
  };

  let record: AssistantRecord;
  try {
    if (overBudget) throw new AnswerModelError("budget", "Daily question budget reached.");
    let query = question;
    if (history.length > 0) {
      onStage("rewriting");
      query = await model.rewrite(history, question, usage);
    }

    onStage("retrieving");
    const retrieval = await withUser(db, userId, (tx) =>
      retrieve(tx, userId, query, embedder, {
        candidates: config.RETRIEVAL_CANDIDATES,
        topK: config.RETRIEVAL_TOP_K,
        rrfK: config.RRF_K,
        minCosine: config.RETRIEVAL_MIN_COSINE,
        documentIds: scope ?? undefined,
      }),
    );

    if (!retrieval.gate.passed) {
      // Nothing relevant enough: answer "not found" without calling the model.
      record = { status: "not_found", claims: [], meta: { gate: null } };
    } else {
      const passages = new Map<string, RetrievedChunk>();
      const promptPassages: PromptPassage[] = retrieval.chunks.map((c, i) => {
        const id = `P${i + 1}`;
        passages.set(id, c);
        return { id, docName: c.docName, versionNo: c.versionNo, page: pageLabel(c), section: c.headingPath, content: c.content };
      });

      onStage("answering");
      // With history, the standalone rewrite carries the context a follow-up ("and Q3?") needs.
      const result = await model.answer(history.length > 0 ? query : question, promptPassages, usage);

      if (result.kind === "refused") {
        record = { status: "error", claims: [], meta: { error_code: "refused" } };
        logger.info({ conversationId, category: result.category }, "answer refused");
      } else {
        onStage("verifying");
        const v = verifyAnswer(result.answer, passages);
        let claims = v.claims;
        let unsupported: number | undefined;
        if (deps.supportChecker && claims.length > 0) {
          // Throws on failure: no claims are shown unless they were checked.
          claims = await checkSupport(deps.supportChecker, claims, promptPassages, passages, usage);
          unsupported = v.claims.length - claims.length;
        }
        record = {
          status: claims.length > 0 ? "answered" : "not_found",
          claims,
          meta: {
            dropped_claims: v.dropped + (unsupported ?? 0),
            ...(unsupported !== undefined ? { unsupported_claims: unsupported } : {}),
            gate: retrieval.gate.reason,
            served_by: result.servedBy,
          },
        };
        logger.info(
          {
            conversationId,
            passages: passages.size,
            claims: claims.length,
            dropped: v.dropped,
            unsupported: unsupported ?? null,
            rejectedCitations: v.rejectedCitations,
            gate: retrieval.gate.reason,
          },
          "answer verified",
        );
      }
    }
  } catch (err) {
    if (!(err instanceof AnswerModelError)) logger.error({ conversationId, error: (err as Error)?.name }, "chat pipeline error");
    record = { status: "error", claims: [], meta: { error_code: err instanceof AnswerModelError ? err.code : "internal" } };
  }

  const messages: MessageDto[] = await withUser(db, userId, async (tx) => {
    await recordUsage(tx, userId, spent.input, spent.output);
    const assistantId = await saveAssistantMessage(tx, userId, conversationId, record);
    return loadMessages(tx, userId, conversationId, [userMessageId, assistantId]);
  });
  logger.info({ conversationId, status: record.status, ms: Date.now() - t0 }, "question answered");

  const userMessage = messages.find((m) => m.role === "user")!;
  const assistantMessage = messages.find((m) => m.role === "assistant")!;
  return { type: "message", userMessage, assistantMessage };
}

/**
 * Keeps the claims whose verified quotes support them. The checker sees each
 * claim with the exact chunk text its quotes matched, plus only the passages
 * those quotes come from (for headers, units and references).
 */
async function checkSupport(
  checker: SupportChecker,
  claims: VerifiedClaim[],
  promptPassages: PromptPassage[],
  passages: Map<string, RetrievedChunk>,
  usage: UsageSink,
): Promise<VerifiedClaim[]> {
  const aliasOf = new Map([...passages].map(([alias, chunk]) => [chunk.id, alias]));
  const items = claims.map((c, i) => ({
    id: `C${i + 1}`,
    claim: c.text,
    citations: c.citations.map((x) => ({ passageId: aliasOf.get(x.chunk.id)!, quote: x.quote })),
  }));
  const cited = new Set(items.flatMap((i) => i.citations.map((c) => c.passageId)));
  const supported = await checker.check(
    items,
    promptPassages.filter((p) => cited.has(p.id)),
    usage,
  );
  return claims.filter((_, i) => supported.has(`C${i + 1}`));
}

function titleFrom(question: string): string {
  const t = question.replace(/\s+/g, " ").trim();
  return t.length <= 80 ? t : `${t.slice(0, 77).trimEnd()}…`;
}
