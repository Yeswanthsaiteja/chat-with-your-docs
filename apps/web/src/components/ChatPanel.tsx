"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CHAT_STAGES, type ChatStage, type ConversationDetailDto, type DocumentDto, type MessageDto } from "@app/shared";
import { apiFetch, errorMessage } from "@/lib/api";
import { askStream } from "@/lib/sse";
import { ScopePicker } from "./ScopePicker";
import { Spinner } from "./ui";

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
  /** The title as the conversation list knows it, so a rename shows here without a reload. */
  title?: string;
}

export function ChatPanel({ conversationId, documents, onOpenCitation, onChanged, title: listTitle }: Props) {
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
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    bottomRef.current?.scrollIntoView({ behavior: still ? "auto" : "smooth" });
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

  if (!detail)
    return (
      <div className="fade-in flex items-center gap-2 p-6 text-sm text-zinc-500" role="status">
        {!error && <Spinner className="text-zinc-400" />}
        {error ?? "Loading…"}
      </div>
    );
  const scope = detail.conversation.documentIds;
  const ready = documents.filter((d) => d.current?.status === "ready");
  const processing = documents.filter((d) => d.current?.status === "queued" || d.current?.status === "processing");

  return (
    <section className="flex h-full min-h-0 flex-col">
      <div className="glass aurora-line relative z-[5] flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3">
        <h2 className="truncate font-medium" title={listTitle ?? detail.conversation.title}>
          {listTitle ?? detail.conversation.title}
        </h2>
        <ScopePicker scope={scope} documents={documents} onChange={(ids) => void setScope(ids)} />
      </div>

      <div className="flex-1 space-y-5 overflow-auto px-4 py-6">
        {scope?.length === 0 && (
          <p className="enter rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            The documents this conversation was limited to have been deleted, so it can&apos;t find anything. Choose documents above, or
            switch to All documents.
          </p>
        )}
        {detail.messages.length === 0 && !pending && (
          <p className="enter mx-auto max-w-md pt-6 text-center text-sm text-zinc-500">
            {ready.length === 0
              ? processing.length > 0
                ? "Your documents are still being processed. You can ask once they show Ready."
                : "You don't have any ready documents yet. Upload one first."
              : "Ask a question about your documents. Every statement in the answer links to the exact passage it came from."}
          </p>
        )}
        {processing.length > 0 && ready.length > 0 && detail.messages.length === 0 && !pending && (
          <p className="enter text-center text-xs text-zinc-400">
            {processing.length} document{processing.length === 1 ? " is" : "s are"} still processing and won&apos;t be searched until ready.
          </p>
        )}
        {detail.messages.map((m) => (
          <Message key={m.id} m={m} onOpenCitation={onOpenCitation} />
        ))}
        {pending && (
          <>
            <UserBubble text={pending.question} />
            <div className="msg-in glow-border inline-flex flex-col gap-2 rounded-2xl border border-zinc-200 bg-white/80 px-4 py-3 shadow-lg">
              <p className="flex items-center gap-2.5 text-sm text-zinc-600" aria-live="polite">
                <span className="orb" aria-hidden />
                <span key={pending.stage ?? "sending"} className="fade-in">
                  {pending.stage ? STAGE_TEXT[pending.stage] : "Sending…"}
                </span>
                {pending.stage && (
                  <span className="text-xs text-zinc-400">
                    ({CHAT_STAGES.indexOf(pending.stage) + 1}/{CHAT_STAGES.length})
                  </span>
                )}
              </p>
              {/* The four stages as segments that fill in as the answer progresses. */}
              <div className="flex gap-1" aria-hidden>
                {CHAT_STAGES.map((s, i) => (
                  <span
                    key={s}
                    className={`h-1 w-8 rounded-full transition-colors duration-500 ${
                      pending.stage && i <= CHAT_STAGES.indexOf(pending.stage) ? "bg-zinc-900" : "bg-zinc-200"
                    }`}
                  />
                ))}
              </div>
            </div>
          </>
        )}
        <div ref={bottomRef} />
      </div>

      {error && (
        <p key={error} className="shake border-t border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
          {error}
        </p>
      )}
      <form onSubmit={send} className="glass flex gap-2 border-t border-zinc-200 p-3">
        <div className="glow-focus flex flex-1 rounded-xl">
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
          className="field flex-1 resize-none rounded-xl border border-zinc-300 px-3 py-2 text-sm focus:outline-none"
          aria-label="Question"
        />
        </div>
        <button
          type="submit"
          disabled={!question.trim() || Boolean(pending)}
          className="btn btn-primary self-end rounded-xl px-4 py-2 text-sm disabled:opacity-40"
        >
          {pending ? <Spinner /> : (
            <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3.5 10h12M11 5.5l4.5 4.5-4.5 4.5" />
            </svg>
          )}
          Ask
        </button>
      </form>
    </section>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="msg-in flex justify-end">
      <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-gradient-to-b from-zinc-800 to-zinc-900 px-4 py-2 text-sm text-white shadow-md">
        {text}
      </p>
    </div>
  );
}

/** Claims render as plain text (React escapes it): no HTML, no images, no clickable links from model output. */
function Message({ m, onOpenCitation }: { m: MessageDto; onOpenCitation: (id: string) => void }) {
  if (m.role === "user") return <UserBubble text={m.content} />;
  let n = 0;
  return (
    <div className="msg-in spotlight max-w-[90%] rounded-2xl rounded-bl-md border border-zinc-200 bg-white/80 px-4 py-3 text-sm leading-relaxed shadow-md backdrop-blur">
      {m.claims.length > 0 ? (
        <ul className="stagger space-y-2">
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
                    className={`mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-md px-1 align-text-top text-[11px] font-medium transition-all duration-150 chip-glow hover:-translate-y-0.5 active:scale-95 ${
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
