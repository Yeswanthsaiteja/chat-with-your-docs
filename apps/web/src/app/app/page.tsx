"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { ConversationDto, DocumentDto, UserDto } from "@app/shared";
import { ChatPanel } from "@/components/ChatPanel";
import { CitationPanel } from "@/components/CitationPanel";
import { ConversationList } from "@/components/ConversationList";
import { DocumentsPanel } from "@/components/DocumentsPanel";
import { BrandMark, LoadingScreen } from "@/components/ui";
import { apiFetch, errorMessage, postJson } from "@/lib/api";

/**
 * Signed-in shell: conversations + documents on the left, chat in the middle,
 * sources on the right. Below the lg breakpoint the left column is a drawer and
 * the source panel overlays the chat.
 */
export default function AppPage() {
  const router = useRouter();
  const [user, setUser] = useState<UserDto | null>(null);
  const [conversations, setConversations] = useState<ConversationDto[] | null>(null);
  const [convError, setConvError] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<DocumentDto[]>([]);
  const [citationId, setCitationId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    document.title = "DocChat";
    apiFetch("/auth/me")
      .then(async (r) => {
        if (r.ok) setUser(((await r.json()) as { user: UserDto }).user);
        else router.replace("/login");
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  const loadConversations = useCallback(async () => {
    try {
      const r = await apiFetch("/conversations");
      if (!r.ok) throw new Error(String(r.status));
      const list = ((await r.json()) as { conversations: ConversationDto[] }).conversations;
      setConvError(false);
      setConversations(list);
      setActiveId((cur) => (cur && list.some((c) => c.id === cur) ? cur : (list[0]?.id ?? null)));
    } catch {
      setConvError(true);
    }
  }, []);

  useEffect(() => {
    if (user) void loadConversations();
  }, [user, loadConversations]);

  async function newConversation() {
    const r = await postJson("/conversations", {});
    if (!r.ok) return setConvError(true);
    const { conversation } = (await r.json()) as { conversation: ConversationDto };
    setConversations((cs) => [conversation, ...(cs ?? [])]);
    setActiveId(conversation.id);
    setCitationId(null);
    setDrawer(false);
  }

  async function deleteConversation(id: string) {
    const r = await apiFetch(`/conversations/${id}`, { method: "DELETE" });
    if (r.ok || r.status === 404) {
      if (id === activeId) {
        setActiveId(null);
        setCitationId(null);
      }
      void loadConversations();
    }
  }

  async function renameConversation(id: string, title: string): Promise<string | null> {
    try {
      const r = await apiFetch(`/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (r.status === 404) {
        void loadConversations();
        return "This conversation no longer exists.";
      }
      if (!r.ok) return await errorMessage(r);
      const { conversation } = (await r.json()) as { conversation: ConversationDto };
      // The API bumps updated_at, so the renamed conversation moves to the top, as the server would order it.
      setConversations((cs) => [conversation, ...(cs ?? []).filter((c) => c.id !== id)]);
      return null;
    } catch {
      return "Couldn't reach the server. The name wasn't changed.";
    }
  }

  async function logout() {
    await apiFetch("/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  if (!user) return <LoadingScreen />;

  return (
    <div className="flex h-dvh flex-col">
      <header className="glass aurora-line relative z-10 flex items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2.5 sm:px-4">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setDrawer((d) => !d)}
            className="btn btn-ghost px-2 py-1 text-sm lg:hidden"
            aria-expanded={drawer}
            aria-controls="sidebar"
          >
            ☰ <span className="sr-only">Documents and conversations</span>
          </button>
          <BrandMark size="sm" />
          <h1 className="text-lg font-semibold">DocChat</h1>
        </div>
        <div className="flex min-w-0 items-center gap-3 text-sm">
          <span className="hidden truncate text-zinc-600 sm:inline">{user.email}</span>
          <Link href="/settings" className="rounded-md px-1.5 py-1 text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900">
            Settings
          </Link>
          <button onClick={logout} className="btn btn-ghost px-3 py-1">
            Sign out
          </button>
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1">
        {drawer && <div className="fade-in fixed inset-0 z-20 bg-black/25 backdrop-blur-[2px] lg:hidden" onClick={() => setDrawer(false)} aria-hidden />}
        <nav
          id="sidebar"
          aria-label="Documents and conversations"
          className={`${drawer ? "translate-x-0" : "-translate-x-full"} absolute inset-y-0 left-0 z-30 w-80 max-w-[85vw] space-y-6 overflow-auto border-r border-zinc-200 bg-zinc-50 p-4 shadow-2xl transition-transform ease-drawer lg:static lg:translate-x-0 lg:bg-zinc-50/70 lg:shadow-none`}
        >
          {convError && conversations === null ? (
            <p className="text-sm text-red-700">
              Couldn&apos;t load conversations.{" "}
              <button onClick={() => void loadConversations()} className="link">
                Retry
              </button>
            </p>
          ) : (
            <ConversationList
              conversations={conversations ?? []}
              loading={conversations === null}
              activeId={activeId}
              onSelect={(id) => {
                setActiveId(id);
                setCitationId(null);
                setDrawer(false);
              }}
              onNew={newConversation}
              onDelete={deleteConversation}
              onRename={renameConversation}
            />
          )}
          <DocumentsPanel onDocuments={setDocuments} />
        </nav>
        <main className="min-w-0 flex-1">
          {activeId ? (
            <ChatPanel
              key={activeId}
              conversationId={activeId}
              documents={documents}
              onOpenCitation={setCitationId}
              onChanged={loadConversations}
              title={conversations?.find((c) => c.id === activeId)?.title}
            />
          ) : (
            <div className="stagger flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <span className="float relative mb-4 grid h-16 w-16 place-items-center rounded-2xl border border-zinc-200 bg-white text-zinc-600 shadow-lg" aria-hidden>
                <span className="orbit">
                  <span />
                  <span />
                </span>
                <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
                  <path d="M8.5 11h7M8.5 14h4" />
                </svg>
              </span>
              <p className="text-3xl font-semibold tracking-tight">
                Ask your documents <span className="text-gradient">anything</span>
              </p>
              <p className="max-w-sm text-sm text-zinc-600">
                {documents.length === 0
                  ? "Upload a PDF, Word, text or Markdown file, then ask questions about it. Every answer cites the exact passage it came from."
                  : "Ask questions about your documents. Every answer cites the exact passage it came from."}
              </p>
              {documents.length === 0 && (
                <button onClick={() => setDrawer(true)} className="link text-sm lg:hidden">
                  Upload a document
                </button>
              )}
              <button onClick={newConversation} className="btn btn-primary mt-2 px-5 py-2.5 text-sm">
                Start a conversation
              </button>
            </div>
          )}
        </main>
        {citationId && (
          <div className="slide-in-right absolute inset-0 z-10 bg-white sm:left-auto sm:w-[28rem] sm:shadow-2xl xl:static xl:shadow-none">
            <CitationPanel citationId={citationId} onClose={() => setCitationId(null)} />
          </div>
        )}
      </div>
    </div>
  );
}
