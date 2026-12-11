import { Router, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { sql } from "kysely";
import {
  AskRequest,
  CreateConversationRequest,
  UpdateConversationRequest,
  type ChatEvent,
  type CitationDetailDto,
  type ConversationDetailDto,
} from "@app/shared";
import { currentUserId, requireAuth } from "../auth/middleware.js";
import type { AnswerModel, SupportChecker } from "../chat/model.js";
import { askQuestion, ConversationNotFound } from "../chat/pipeline.js";
import { findConversation, loadMessages, toConversationDto } from "../chat/service.js";
import type { Config } from "../config.js";
import { withUser, type Db, type Tx } from "../db/client.js";
import type { Embedder } from "../embed/embedder.js";
import { HttpError, notFound } from "../http/errors.js";
import { idParam, parse } from "../http/validate.js";
import { logger } from "../logger.js";

/** Scope ids must all be the caller's documents. Foreign and nonexistent ids get the same answer. */
async function assertOwnDocuments(tx: Tx, userId: string, ids: string[] | null | undefined) {
  if (!ids) return;
  const unique = [...new Set(ids)];
  const { n } = await tx
    .selectFrom("documents")
    .select(sql<number>`count(*)::int`.as("n"))
    .where("user_id", "=", userId)
    .where("id", "in", unique)
    .executeTakeFirstOrThrow();
  if (n !== unique.length) throw new HttpError(400, "invalid_scope", "Some selected documents don't exist.");
}

function sse(res: Response) {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  return (e: ChatEvent) => {
    if (!res.writableEnded) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  };
}

export function conversationsRouter(
  db: Db,
  config: Config,
  embedder: Embedder,
  model: AnswerModel,
  supportChecker: SupportChecker | null = null,
): Router {
  const r = Router();
  r.use(requireAuth(db, config));

  const chatLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: config.RL_CHAT_PER_USER_MIN,
    keyGenerator: (req) => `user:${req.userId}`,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: { code: "rate_limited", message: "Too many questions. Please wait a moment." } });
    },
  });

  r.get("/", async (req, res) => {
    const userId = currentUserId(req);
    const rows = await withUser(db, userId, (tx) =>
      tx.selectFrom("conversations").selectAll().where("user_id", "=", userId).orderBy("updated_at", "desc").limit(200).execute(),
    );
    res.json({ conversations: rows.map(toConversationDto) });
  });

  r.post("/", async (req, res) => {
    const userId = currentUserId(req);
    const body = parse(CreateConversationRequest, req.body ?? {});
    const row = await withUser(db, userId, async (tx) => {
      await assertOwnDocuments(tx, userId, body.documentIds);
      return tx
        .insertInto("conversations")
        .values({ user_id: userId, title: body.title, scope_document_ids: body.documentIds ? [...new Set(body.documentIds)] : null })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    res.status(201).json({ conversation: toConversationDto(row) });
  });

  r.get("/:id", async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const out = await withUser(db, userId, async (tx): Promise<ConversationDetailDto | null> => {
      const conv = await findConversation(tx, userId, id);
      if (!conv) return null;
      return { conversation: toConversationDto(conv), messages: await loadMessages(tx, userId, id) };
    });
    if (!out) throw notFound();
    res.json(out);
  });

  r.patch("/:id", async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const body = parse(UpdateConversationRequest, req.body ?? {});
    const row = await withUser(db, userId, async (tx) => {
      await assertOwnDocuments(tx, userId, body.documentIds);
      return tx
        .updateTable("conversations")
        .set({
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.documentIds !== undefined ? { scope_document_ids: body.documentIds ? [...new Set(body.documentIds)] : null } : {}),
          updated_at: sql<Date>`now()`,
        })
        .where("id", "=", id)
        .where("user_id", "=", userId)
        .returningAll()
        .executeTakeFirst();
    });
    if (!row) throw notFound();
    res.json({ conversation: toConversationDto(row) });
  });

  /** Hard delete; messages, claims and citation snapshots cascade. */
  r.delete("/:id", async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const deleted = await withUser(db, userId, (tx) =>
      tx.deleteFrom("conversations").where("id", "=", id).where("user_id", "=", userId).executeTakeFirst(),
    );
    if (!deleted.numDeletedRows) throw notFound();
    res.status(204).end();
  });

  /**
   * Ask a question. Validation and the ownership check happen before the stream
   * opens (so they get normal status codes). Then: `stage` events, and finally
   * one `message` event with the saved, verified answer (or an `error` event).
   */
  r.post("/:id/messages", chatLimiter, async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const { question } = parse(AskRequest, req.body ?? {});
    const exists = await withUser(db, userId, (tx) => findConversation(tx, userId, id));
    if (!exists) throw notFound();

    const send = sse(res);
    try {
      const event = await askQuestion({ db, config, embedder, model, supportChecker }, userId, id, question, (stage) => send({ type: "stage", stage }));
      send(event);
    } catch (err) {
      if (err instanceof ConversationNotFound) {
        send({ type: "error", code: "not_found", message: "This conversation no longer exists." });
      } else {
        logger.error({ error: (err as Error)?.name }, "chat request failed");
        send({ type: "error", code: "internal", message: "Something went wrong while answering. Please try again." });
      }
    }
    res.end();
  });

  return r;
}

export function citationsRouter(db: Db, config: Config): Router {
  const r = Router();
  r.use(requireAuth(db, config));

  /** A citation snapshot plus the full passage it quotes (for the side panel). */
  r.get("/:id", async (req, res) => {
    const userId = currentUserId(req);
    const id = idParam(req.params.id);
    const row = await withUser(db, userId, (tx) =>
      tx
        .selectFrom("claim_citations as c")
        .innerJoin("document_versions as v", (j) => j.onRef("v.id", "=", "c.version_id").onRef("v.user_id", "=", "c.user_id"))
        .leftJoin("chunks as k", (j) => j.onRef("k.id", "=", "c.chunk_id").onRef("k.user_id", "=", "c.user_id"))
        .select(["c.id", "c.document_id", "c.doc_name", "c.version_no", "c.page", "c.section", "c.quote", "k.content", "v.retired_at"])
        .where("c.id", "=", id)
        .where("c.user_id", "=", userId)
        .executeTakeFirst(),
    );
    if (!row) throw notFound();
    const body: CitationDetailDto = {
      citation: { id: row.id, documentId: row.document_id, docName: row.doc_name, versionNo: row.version_no, page: row.page, section: row.section, quote: row.quote, superseded: row.retired_at !== null },
      passage: row.content ?? null,
    };
    res.json(body);
  });

  return r;
}
