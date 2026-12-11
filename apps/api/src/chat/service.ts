import { sql } from "kysely";
import type { Selectable } from "kysely";
import {
  ANSWER_ERROR_TEXT,
  BUDGET_TEXT,
  NOT_CONFIGURED_TEXT,
  NOT_FOUND_ANSWER,
  REDACTED_TEXT,
  REFUSED_TEXT,
  type CitationDto,
  type ClaimDto,
  type ConversationDto,
  type MessageDto,
} from "@app/shared";
import type { Tx } from "../db/client.js";
import type { ConversationsTable, MessagesTable } from "../db/schema.js";
import type { HistoryTurn } from "./model.js";
import type { VerifiedClaim } from "./verify.js";

export function toConversationDto(c: Selectable<ConversationsTable>): ConversationDto {
  return {
    id: c.id,
    title: c.title,
    documentIds: c.scope_document_ids,
    createdAt: c.created_at.toISOString(),
    updatedAt: c.updated_at.toISOString(),
  };
}

export function findConversation(tx: Tx, userId: string, id: string) {
  return tx.selectFrom("conversations").selectAll().where("id", "=", id).where("user_id", "=", userId).executeTakeFirst();
}

/** Text shown for an assistant message without claims. Fixed strings only: never model output. */
function assistantText(status: MessageDto["status"], errorCode: string | null): string {
  if (status === "not_found") return NOT_FOUND_ANSWER;
  if (status === "redacted") return REDACTED_TEXT;
  if (status === "error") {
    if (errorCode === "refused") return REFUSED_TEXT;
    if (errorCode === "not_configured") return NOT_CONFIGURED_TEXT;
    if (errorCode === "budget") return BUDGET_TEXT;
    return ANSWER_ERROR_TEXT;
  }
  return "";
}

/** Messages with their claims and citations, in order. `ids` limits to specific messages. */
export async function loadMessages(tx: Tx, userId: string, conversationId: string, ids?: string[]): Promise<MessageDto[]> {
  if (ids && ids.length === 0) return []; // `IN ()` is a SQL syntax error
  let q = tx
    .selectFrom("messages")
    .selectAll()
    .where("conversation_id", "=", conversationId)
    .where("user_id", "=", userId)
    .orderBy("created_at")
    .orderBy("role", "desc"); // user before assistant at equal timestamps
  if (ids) q = q.where("id", "in", ids);
  const messages = await q.execute();
  if (messages.length === 0) return [];

  const claims = await tx
    .selectFrom("message_claims")
    .selectAll()
    .where("user_id", "=", userId)
    .where(
      "message_id",
      "in",
      messages.map((m) => m.id),
    )
    .orderBy("ordinal")
    .execute();
  const citations = claims.length
    ? await tx
        .selectFrom("claim_citations as c")
        .innerJoin("document_versions as v", (j) => j.onRef("v.id", "=", "c.version_id").onRef("v.user_id", "=", "c.user_id"))
        .selectAll("c")
        .select("v.retired_at")
        .where("c.user_id", "=", userId)
        .where(
          "c.claim_id",
          "in",
          claims.map((c) => c.id),
        )
        .orderBy("c.created_at")
        .orderBy("c.id")
        .execute()
    : [];

  const citationsByClaim = new Map<string, CitationDto[]>();
  for (const c of citations) {
    const list = citationsByClaim.get(c.claim_id) ?? [];
    list.push({ id: c.id, documentId: c.document_id, docName: c.doc_name, versionNo: c.version_no, page: c.page, section: c.section, quote: c.quote, superseded: c.retired_at !== null });
    citationsByClaim.set(c.claim_id, list);
  }
  const claimsByMessage = new Map<string, ClaimDto[]>();
  for (const c of claims) {
    const list = claimsByMessage.get(c.message_id) ?? [];
    list.push({ id: c.id, text: c.text, citations: citationsByClaim.get(c.id) ?? [] });
    claimsByMessage.set(c.message_id, list);
  }

  return messages.map((m) => toMessageDto(m, claimsByMessage.get(m.id) ?? []));
}

function toMessageDto(m: Selectable<MessagesTable>, claims: ClaimDto[]): MessageDto {
  const meta = m.meta as { dropped_claims?: number; removed_claims?: number; error_code?: string };
  const errorCode = typeof meta.error_code === "string" ? meta.error_code : null;
  return {
    id: m.id,
    role: m.role,
    content: m.role === "user" ? m.content : assistantText(m.status, errorCode),
    status: m.status,
    claims,
    droppedClaims: typeof meta.dropped_claims === "number" ? meta.dropped_claims : 0,
    removedClaims: typeof meta.removed_claims === "number" ? meta.removed_claims : 0,
    errorCode,
    createdAt: m.created_at.toISOString(),
  };
}

/** The last few turns as plain text, for query rewriting. Assistant turns are their verified claims only. */
export async function recentHistory(tx: Tx, userId: string, conversationId: string, turns = 6): Promise<HistoryTurn[]> {
  const latest = await tx
    .selectFrom("messages")
    .select("id")
    .where("conversation_id", "=", conversationId)
    .where("user_id", "=", userId)
    .orderBy("created_at", "desc")
    .orderBy("role", "asc")
    .limit(turns)
    .execute();
  const msgs = await loadMessages(
    tx,
    userId,
    conversationId,
    latest.map((m) => m.id),
  );
  return msgs
    .filter((m) => m.status !== "error" && m.status !== "redacted")
    .map((m) => ({
      role: m.role,
      text: m.role === "user" ? m.content : m.claims.length ? m.claims.map((c) => c.text).join(" ") : m.content,
    }));
}

export interface AssistantRecord {
  status: "answered" | "not_found" | "error";
  claims: VerifiedClaim[];
  meta: { dropped_claims?: number; unsupported_claims?: number; error_code?: string; gate?: string | null; served_by?: string };
}

/**
 * Saves the assistant message with claim and citation snapshots in one
 * transaction. Citations whose version was retired or deleted while the model
 * was answering are dropped here (under lock), so an answer can never cite a
 * version that is no longer current.
 */
export async function saveAssistantMessage(tx: Tx, userId: string, conversationId: string, rec: AssistantRecord): Promise<string> {
  const versionIds = [...new Set(rec.claims.flatMap((c) => c.citations.map((x) => x.chunk.versionId)))];
  const live = new Set(
    versionIds.length
      ? (
          await tx
            .selectFrom("document_versions")
            .select("id")
            .where("user_id", "=", userId)
            .where("id", "in", versionIds)
            .where("retired_at", "is", null)
            .forShare()
            .execute()
        ).map((v) => v.id)
      : [],
  );
  let dropped = rec.meta.dropped_claims ?? 0;
  const claims = rec.claims
    .map((c) => ({ ...c, citations: c.citations.filter((x) => live.has(x.chunk.versionId)) }))
    .filter((c) => {
      if (c.citations.length > 0) return true;
      dropped++;
      return false;
    });
  const status = rec.status === "answered" && claims.length === 0 ? "not_found" : rec.status;

  const msg = await tx
    .insertInto("messages")
    .values({
      user_id: userId,
      conversation_id: conversationId,
      role: "assistant",
      status,
      meta: { ...rec.meta, dropped_claims: dropped },
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  for (const [ordinal, claim] of claims.entries()) {
    const row = await tx
      .insertInto("message_claims")
      .values({ user_id: userId, message_id: msg.id, ordinal, text: claim.text })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tx
      .insertInto("claim_citations")
      .values(
        claim.citations.map((c) => ({
          user_id: userId,
          claim_id: row.id,
          document_id: c.chunk.documentId,
          version_id: c.chunk.versionId,
          chunk_id: c.chunk.id,
          doc_name: c.chunk.docName,
          version_no: c.chunk.versionNo,
          page: c.page,
          section: c.chunk.headingPath,
          quote: c.quote,
        })),
      )
      .execute();
  }
  await tx.updateTable("conversations").set({ updated_at: sql<Date>`now()` }).where("id", "=", conversationId).where("user_id", "=", userId).execute();
  return msg.id;
}
