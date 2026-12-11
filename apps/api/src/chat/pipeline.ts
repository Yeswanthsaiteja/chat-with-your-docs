import { sql } from "kysely";
import type { ChatEvent, ChatStage, MessageDto } from "@app/shared";
import type { Config } from "../config.js";
import { withUser, type Db } from "../db/client.js";
import type { Embedder } from "../embed/embedder.js";
import { logger } from "../logger.js";
import { retrieve, type RetrievedChunk } from "../retrieval/search.js";
import { AnswerModelError, type AnswerModel, type PromptPassage, type UsageSink } from "./model.js";
import { findConversation, loadMessages, recentHistory, saveAssistantMessage, type AssistantRecord } from "./service.js";
import { recordUsage, tokensUsedToday } from "./usage.js";
import { verifyAnswer } from "./verify.js";

export interface ChatDeps {
  db: Db;
  config: Config;
  embedder: Embedder;
  model: AnswerModel;
}

const DEFAULT_TITLE = "New conversation";

export class ConversationNotFound extends Error {}

function pageLabel(c: RetrievedChunk): string | null {
  if (c.pageStart === null) return null;
  return c.pageEnd !== null && c.pageEnd !== c.pageStart ? `${c.pageStart}-${c.pageEnd}` : String(c.pageStart);
}

/**
 * One question, end to end:
 * save question -> [rewrite] -> retrieve (+ gate) -> answer -> verify -> save answer.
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
        record = {
          status: v.status,
          claims: v.claims,
          meta: { dropped_claims: v.dropped, gate: retrieval.gate.reason, served_by: result.servedBy },
        };
        logger.info(
          { conversationId, passages: passages.size, claims: v.claims.length, dropped: v.dropped, rejectedCitations: v.rejectedCitations, gate: retrieval.gate.reason },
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

function titleFrom(question: string): string {
  const t = question.replace(/\s+/g, " ").trim();
  return t.length <= 80 ? t : `${t.slice(0, 77).trimEnd()}…`;
}
