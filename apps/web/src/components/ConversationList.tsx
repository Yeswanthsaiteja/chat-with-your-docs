"use client";

import type { ConversationDto } from "@app/shared";

interface Props {
  conversations: ConversationDto[];
  loading?: boolean;
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
}

export function ConversationList({ conversations, loading, activeId, onSelect, onNew, onDelete }: Props) {
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Conversations</h2>
        <button onClick={onNew} className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-50">
          New
        </button>
      </div>
      {loading ? (
        <p className="text-xs text-zinc-500">Loading…</p>
      ) : conversations.length === 0 ? (
        <p className="text-xs text-zinc-500">No conversations yet.</p>
      ) : (
        <ul className="space-y-0.5">
          {conversations.map((c) => (
            <li key={c.id} className="group flex items-center">
              <button
                onClick={() => onSelect(c.id)}
                className={`flex-1 truncate rounded px-2 py-1 text-left text-sm ${c.id === activeId ? "bg-zinc-200 font-medium" : "hover:bg-zinc-100"}`}
                title={c.title}
              >
                {c.title}
              </button>
              <button
                onClick={() => {
                  if (confirm(`Delete "${c.title}"? This permanently removes its messages.`)) onDelete(c.id);
                }}
                className="ml-1 rounded px-1 text-xs text-zinc-400 hover:bg-zinc-100 hover:text-red-600 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100"
                aria-label={`Delete conversation ${c.title}`}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
