"use client";

import { useState } from "react";
import type { ConversationDto } from "@app/shared";
import { SkeletonRows } from "./ui";

const TITLE_MAX = 200; // UpdateConversationRequest.title

interface Props {
  conversations: ConversationDto[];
  loading?: boolean;
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  /** Resolves to an error message, or null when the rename was saved. */
  onRename: (id: string, title: string) => Promise<string | null>;
}

export function ConversationList({ conversations, loading, activeId, onSelect, onNew, onDelete, onRename }: Props) {
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);

  async function save() {
    if (!editing || saving) return;
    const title = editing.title.trim();
    const original = conversations.find((c) => c.id === editing.id)?.title;
    // An empty or unchanged title just cancels: there is nothing to save.
    if (!title || title === original) return setEditing(null);
    setSaving(true);
    const problem = await onRename(editing.id, title);
    setSaving(false);
    if (problem) return setError({ id: editing.id, text: problem });
    setError(null);
    setEditing(null);
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Conversations</h2>
        <button onClick={onNew} className="btn btn-ghost px-2.5 py-1 text-xs">
          New
        </button>
      </div>
      {loading ? (
        <SkeletonRows label="Loading conversations…" />
      ) : conversations.length === 0 ? (
        <p className="fade-in text-xs text-zinc-500">No conversations yet.</p>
      ) : (
        <ul className="stagger space-y-0.5">
          {conversations.map((c) =>
            editing?.id === c.id ? (
              <li key={c.id}>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void save();
                  }}
                >
                  <input
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                    value={editing.title}
                    maxLength={TITLE_MAX}
                    disabled={saving}
                    onChange={(e) => setEditing({ id: c.id, title: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setEditing(null);
                        setError(null);
                      }
                    }}
                    onBlur={() => void save()}
                    aria-label="Conversation name"
                    aria-describedby={error?.id === c.id ? `rename-error-${c.id}` : undefined}
                    className="field w-full rounded-md border border-zinc-400 px-2 py-1 text-sm outline-none"
                  />
                </form>
                {error?.id === c.id && (
                  <p id={`rename-error-${c.id}`} role="alert" className="shake px-2 pt-0.5 text-xs text-red-700">
                    {error.text}
                  </p>
                )}
              </li>
            ) : (
              <li key={c.id} className="group flex items-center">
                <button
                  onClick={() => onSelect(c.id)}
                  onDoubleClick={() => setEditing({ id: c.id, title: c.title })}
                  className={`flex-1 truncate rounded-md px-2 py-1.5 text-left text-sm transition-all duration-200 ${c.id === activeId ? "bg-white font-medium shadow-md ring-1 ring-zinc-200 border-l-2 border-amber-400" : "hover:translate-x-0.5 hover:bg-zinc-100 active:scale-[0.99]"}`}
                  title={c.title}
                >
                  {c.title}
                </button>
                <button
                  onClick={() => {
                    setError(null);
                    setEditing({ id: c.id, title: c.title });
                  }}
                  className="ml-1 rounded px-1 text-xs text-zinc-400 transition-all duration-150 hover:bg-zinc-100 hover:text-zinc-900 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100"
                  aria-label={`Rename conversation ${c.title}`}
                  title="Rename"
                >
                  ✎
                </button>
                <button
                  onClick={() => {
                    if (confirm(`Delete "${c.title}"? This permanently removes its messages.`)) onDelete(c.id);
                  }}
                  className="rounded px-1 text-xs text-zinc-400 transition-all duration-150 hover:bg-zinc-100 hover:text-red-600 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100"
                  aria-label={`Delete conversation ${c.title}`}
                  title="Delete"
                >
                  ✕
                </button>
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  );
}
