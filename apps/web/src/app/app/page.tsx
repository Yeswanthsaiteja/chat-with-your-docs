"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { ConversationDto, DocumentDto, UserDto } from "@app/shared";
import { ChatPanel } from "@/components/ChatPanel";
import { CitationPanel } from "@/components/CitationPanel";
import { ConversationList } from "@/components/ConversationList";
import { DeleteAccountDialog } from "@/components/DeleteAccountDialog";
import { DocumentsPanel } from "@/components/DocumentsPanel";
import { apiFetch, postJson } from "@/lib/api";

/** Signed-in shell: conversations + documents on the left, chat in the middle, sources on the right. */
export default function AppPage() {
  const router = useRouter();
  const [user, setUser] = useState<UserDto | null>(null);
  const [conversations, setConversations] = useState<ConversationDto[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<DocumentDto[]>([]);
  const [citationId, setCitationId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    apiFetch("/auth/me")
      .then(async (r) => {
        if (r.status === 401) return router.replace("/login");
        if (r.ok) setUser(((await r.json()) as { user: UserDto }).user);
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  const loadConversations = useCallback(async () => {
    const r = await apiFetch("/conversations");
    if (!r.ok) return;
    const list = ((await r.json()) as { conversations: ConversationDto[] }).conversations;
    setConversations(list);
    setActiveId((cur) => (cur && list.some((c) => c.id === cur) ? cur : (list[0]?.id ?? null)));
  }, []);

  useEffect(() => {
    if (user) void loadConversations();
  }, [user, loadConversations]);

  async function newConversation() {
    const r = await postJson("/conversations", {});
    if (!r.ok) return;
    const { conversation } = (await r.json()) as { conversation: ConversationDto };
    setConversations((cs) => [conversation, ...cs]);
    setActiveId(conversation.id);
    setCitationId(null);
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

  async function logout() {
    await apiFetch("/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
  }

  if (!user) return <main className="p-8 text-sm text-zinc-500">Loading…</main>;

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center justify-between border-b border-zinc-200 px-4 py-3">
        <h1 className="text-lg font-semibold">DocChat</h1>
        <div className="flex items-center gap-3 text-sm">
          <span className="text-zinc-600">{user.email}</span>
          <button onClick={logout} className="rounded-md border border-zinc-300 px-3 py-1 hover:bg-zinc-50">
            Sign out
          </button>
          <button onClick={() => setDeleting(true)} className="text-xs text-zinc-400 hover:text-red-600 hover:underline">
            Delete account
          </button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <nav className="w-80 shrink-0 space-y-6 overflow-auto border-r border-zinc-200 bg-zinc-50 p-4">
          <ConversationList
            conversations={conversations}
            activeId={activeId}
            onSelect={(id) => {
              setActiveId(id);
              setCitationId(null);
            }}
            onNew={newConversation}
            onDelete={deleteConversation}
          />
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
            />
          ) : (
            <div className="flex h-full items-center justify-center">
              <button onClick={newConversation} className="rounded-md bg-zinc-900 px-4 py-2 text-sm text-white">
                Start a conversation
              </button>
            </div>
          )}
        </main>
        {deleting && <DeleteAccountDialog email={user.email} onClose={() => setDeleting(false)} onDeleted={() => router.replace("/signup")} />}
        {citationId && (
          <div className="w-[28rem] shrink-0">
            <CitationPanel citationId={citationId} onClose={() => setCitationId(null)} />
          </div>
        )}
      </div>
    </div>
  );
}
