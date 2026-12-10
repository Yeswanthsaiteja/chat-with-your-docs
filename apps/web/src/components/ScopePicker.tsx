"use client";

import { useEffect, useRef, useState } from "react";
import type { DocumentDto } from "@app/shared";

interface Props {
  scope: string[] | null;
  documents: DocumentDto[];
  onChange: (ids: string[] | null) => void;
}

/** "Answer only from…": all documents, or a chosen subset. Closes on outside click and Escape. */
export function ScopePicker({ scope, documents, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const names = scope?.map((id) => documents.find((d) => d.id === id)?.name).filter(Boolean) ?? [];
  const label = !scope ? "All documents" : scope.length === 0 ? "No documents" : names.length === 1 ? names[0]! : `${scope.length} documents`;

  return (
    <div ref={ref} className="relative text-sm">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="true"
        className={`max-w-[12rem] truncate rounded-md border px-2 py-1 hover:bg-zinc-50 ${scope?.length === 0 ? "border-amber-400 text-amber-800" : "border-zinc-300 text-zinc-700"}`}
        aria-label={`Answer from: ${label}`}
        title="Which documents answers may use"
      >
        {label} ▾
      </button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 max-h-80 w-72 overflow-auto rounded-md border border-zinc-200 bg-white p-3 shadow-lg">
          <p className="mb-2 text-xs text-zinc-500">Answer only from:</p>
          <label className="mb-1 flex items-center gap-2">
            <input type="checkbox" checked={!scope} onChange={() => onChange(null)} /> All documents
          </label>
          {documents.length === 0 && <p className="text-xs text-zinc-500">You have no documents yet.</p>}
          {documents.map((d) => {
            const ready = d.current?.status === "ready";
            return (
              <label key={d.id} className={`flex items-center gap-2 ${ready ? "" : "text-zinc-400"}`} title={ready ? d.name : "Not ready yet"}>
                <input
                  type="checkbox"
                  checked={Boolean(scope?.includes(d.id))}
                  disabled={!ready && !scope?.includes(d.id)}
                  onChange={(e) => {
                    const cur = scope ?? [];
                    const next = e.target.checked ? [...cur, d.id] : cur.filter((x) => x !== d.id);
                    onChange(next.length ? next : null);
                  }}
                />
                <span className="truncate">{d.name}</span>
                {!ready && <span className="ml-auto shrink-0 text-xs">{d.current?.status ?? ""}</span>}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
