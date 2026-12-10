"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CHAT_STAGES, type ChatStage, type ConversationDetailDto, type DocumentDto, type MessageDto } from "@app/shared";
import { apiFetch, errorMessage } from "@/lib/api";
import { askStream } from "@/lib/sse";

const STAGE_TEXT: Record<ChatStage, string> = {
  rewriting: "Understanding the follow-up…",
  retrieving: "Searching your documents…",
  answering: "Writing an answer…",
  verifying: "Checking every quote against the source…",
};

interface Props {
  conversationId: string;
  documents: DocumentDto[];
  onOpenCitation: (citationId: string) => void;
  onChanged: () => void;
}

export function ChatPanel({ conversationId, documents, onOpenCitation, onChanged }: Props) {
  const [detail, setDetail] = useState<ConversationDetailDto | null>(null);
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState<{ question: string; stage: ChatStage | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const r = await apiFetch(`/conversations/${conversationId}`);
    if (r.ok) setDetail((await r.json()) as ConversationDetailDto);
    else setError(await errorMessage(r));
  }, [conversationId]);

  useEffect(() => {
    setDetail(null);
    setError(null);
    void load();
  }, [load]);

  // A document deletion can redact answers in this conversation: reload when the document set changes.
  const docKey = documents.map((d) => d.id).join(",");
  const lastDocKey = useRef(docKey);
  useEffect(() => {
    if (lastDocKey.current === docKey) return;
    lastDocKey.current = docKey;
    void load();
  }, [docKey, load]);

  // Braces matter: newer browsers return a Promise from scrollIntoView, and React
  // would call an arrow's return value as the effect's cleanup function.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [detail?.messages.length, pending?.stage]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (!q || pending) return;
    setPending({ question: q, stage: null });
    setQuestion("");
    setError(null);
    try {
      await askStream(conversationId, q, (ev) => {
        if (ev.type === "stage") setPending({ question: q, stage: ev.stage });
        else if (ev.type === "message") {
          setDetail((d) => (d ? { ...d, messages: [...d.messages, ev.userMessage, ev.assistantMessage] } : d));
        } else setError(ev.message);
      });
    } catch {
      setError("The connection was interrupted. Please try again.");
      void load();
    } finally {
      setPending(null);
      onChanged();
    }
  }

  async function setScope(ids: string[] | null) {
    const r = await apiFetch(`/conversations/${conversationId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ documentIds: ids && ids.length ? ids : null }),
    });
    if (r.ok) void load();
    else setError(await errorMessage(r));
  }

  if (!detail) return <div className="p-6 text-sm text-zinc-500">{error ?? "Loading…"}</div>;
  const scope = detail.conversation.documentIds;
  const ready = documents.filter((d) => d.current?.status === "ready");

  return (
    <section className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3">
        <h2 className="truncate font-medium" title={detail.conversation.title}>
          {detail.conversation.title}
        </h2>
        <details className="relative text-sm">
          <summary className="cursor-pointer select-none rounded-md border border-zinc-300 px-2 py-1 text-zinc-700 hover:bg-zinc-50">
            {scope ? `${scope.length} document${scope.length === 1 ? "" : "s"}` : "All documents"}
          </summary>
          <div className="absolute right-0 z-10 mt-1 w-72 rounded-md border border-zinc-200 bg-white p-3 shadow-lg">
            <p className="mb-2 text-xs text-zinc-500">Answer only from:</p>
            <label className="mb-1 flex items-center gap-2">
              <input type="checkbox" checked={!scope} onChange={() => void setScope(null)} /> All documents
            </label>
            {ready.map((d) => (
              <label key={d.id} className="flex items-center gap-2 truncate">
                <input
                  type="checkbox"
                  checked={Boolean(scope?.includes(d.id))}
                  onChange={(e) => {
                    const cur = scope ?? [];
                    void setScope(e.target.checked ? [...cur, d.id] : cur.filter((x) => x !== d.id));
                  }}
                />
                <span className="truncate">{d.name}</span>
              </label>
            ))}
          </div>
        </details>
      </div>

      <div className="flex-1 space-y-5 overflow-auto px-4 py-5">
        {detail.messages.length === 0 && !pending && (
          <p className="text-sm text-zinc-500">
            Ask a question about your documents. Every statement in the answer links to the exact passage it came from.
          </p>
        )}
        {detail.messages.map((m) => (
          <Message key={m.id} m={m} onOpenCitation={onOpenCitation} />
        ))}
        {pending && (
          <>
            <UserBubble text={pending.question} />
            <p className="flex items-center gap-2 text-sm text-zinc-500" aria-live="polite">
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-zinc-400" />
              {pending.stage ? STAGE_TEXT[pending.stage] : "Sending…"}
              {pending.stage && (
                <span className="text-xs text-zinc-400">
                  ({CHAT_STAGES.indexOf(pending.stage) + 1}/{CHAT_STAGES.length})
                </span>
              )}
            </p>
          </>
        )}
        <div ref={bottomRef} />
      </div>

      {error && <p className="border-t border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p>}
      <form onSubmit={send} className="flex gap-2 border-t border-zinc-200 p-3">
        <textarea
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
          rows={2}
          maxLength={2000}
          placeholder="Ask about your documents…"
          className="flex-1 resize-none rounded-md border border-zinc-300 px-3 py-2 text-sm focus:border-zinc-500 focus:outline-none"
          aria-label="Question"
        />
        <button
          type="submit"
          disabled={!question.trim() || Boolean(pending)}
          className="self-end rounded-md bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-40"
        >
          Ask
        </button>
      </form>
    </section>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-zinc-900 px-4 py-2 text-sm text-white">{text}</p>
    </div>
  );
}

/** Claims render as plain text (React escapes it): no HTML, no images, no clickable links from model output. */
function Message({ m, onOpenCitation }: { m: MessageDto; onOpenCitation: (id: string) => void }) {
  if (m.role === "user") return <UserBubble text={m.content} />;
  let n = 0;
  return (
    <div className="max-w-[90%] text-sm leading-relaxed">
      {m.claims.length > 0 ? (
        <ul className="space-y-2">
          {m.claims.map((c) => (
            <li key={c.id}>
              {c.text}{" "}
              {c.citations.map((cit) => {
                n++;
                const label = `${cit.docName} v${cit.versionNo}${cit.superseded ? " (since replaced)" : ""}${cit.page !== null ? `, p. ${cit.page}` : cit.section ? `, § ${cit.section}` : ""}`;
                return (
                  <button
                    key={cit.id}
                    onClick={() => onOpenCitation(cit.id)}
                    title={label}
                    aria-label={`Source ${n}: ${label}`}
                    className={`mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded px-1 align-text-top text-[11px] font-medium ${
                      cit.superseded ? "bg-zinc-100 text-zinc-500 line-through hover:bg-zinc-200" : "bg-amber-100 text-amber-900 hover:bg-amber-200"
                    }`}
                  >
                    {n}
                  </button>
                );
              })}
            </li>
          ))}
        </ul>
      ) : (
        <p className={m.status === "error" ? "text-red-700" : "text-zinc-600"}>{m.content}</p>
      )}
      {m.removedClaims > 0 && m.claims.length > 0 && (
        <p className="mt-2 text-xs text-zinc-500">
          {m.removedClaims} statement{m.removedClaims === 1 ? " was" : "s were"} removed because {m.removedClaims === 1 ? "its" : "their"} source
          document was deleted.
        </p>
      )}
      {m.droppedClaims > 0 && m.claims.length > 0 && (
        <p className="mt-2 text-xs text-zinc-500">
          {m.droppedClaims} statement{m.droppedClaims === 1 ? " was" : "s were"} removed because {m.droppedClaims === 1 ? "it" : "they"} couldn&apos;t be
          verified against your documents.
        </p>
      )}
    </div>
  );
}
